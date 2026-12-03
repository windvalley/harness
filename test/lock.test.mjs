import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { acquireLock } from "../src/merge/merge.mjs";

const MERGE_MODULE = fileURLToPath(new URL("../src/merge/merge.mjs", import.meta.url));

let dir;
let previous;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-lock-"));
  previous = process.env.HARNESS_DATA_DIR;
  process.env.HARNESS_DATA_DIR = dir;
});
afterEach(() => {
  if (previous === undefined) delete process.env.HARNESS_DATA_DIR;
  else process.env.HARNESS_DATA_DIR = previous;
  rmSync(dir, { recursive: true, force: true });
});

const lockFile = () => join(dir, "merge.lock");
const refusedWith = (code) => (error) => error.code === code;

/** 已经退出的进程号：用来表示崩溃的持有者。 */
async function deadPid() {
  const child = spawn(process.execPath, ["-e", ""]);
  await new Promise((resolve) => child.on("exit", resolve));
  return child.pid;
}

describe("合并锁", () => {
  test("持有期间别的获取者被拒绝，释放后可以再取", () => {
    const release = acquireLock(dir);
    assert.throws(() => acquireLock(dir), refusedWith("merge_locked"));
    release();
    assert.equal(existsSync(lockFile()), false);
    acquireLock(dir)();
  });

  test("持有者进程已不存在时接管失效的锁", async () => {
    writeFileSync(lockFile(), `${await deadPid()}\n`);
    const release = acquireLock(dir);
    assert.match(readFileSync(lockFile(), "utf8"), new RegExp(`^${process.pid}\\n`));
    release();
  });

  test("刚创建、还读不出进程号的锁按持有中处理，不清理", () => {
    writeFileSync(lockFile(), "");
    assert.throws(() => acquireLock(dir), refusedWith("merge_locked"));
    assert.equal(readFileSync(lockFile(), "utf8"), "", "空锁文件原样保留，不被当作失效锁删掉");
  });

  test("读不出进程号的锁超过宽限时间后才算失效", () => {
    writeFileSync(lockFile(), "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockFile(), old, old);
    acquireLock(dir)();
  });

  test("释放只删自己的锁：锁已被别人接管时保持原样", () => {
    const release = acquireLock(dir);
    writeFileSync(lockFile(), `${process.pid}\nsomeone-else\n`);
    release();
    assert.equal(readFileSync(lockFile(), "utf8"), `${process.pid}\nsomeone-else\n`);
  });

  test("遗留的接管守卫超时后会被清掉，不会卡住获取", async () => {
    writeFileSync(lockFile(), `${await deadPid()}\n`);
    const guard = `${lockFile()}.takeover`;
    writeFileSync(guard, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(guard, old, old);
    acquireLock(dir)();
    assert.equal(existsSync(guard), false);
  });

  test("多个进程同时抢失效的锁，同一时刻只有一个拿到", async () => {
    writeFileSync(lockFile(), `${await deadPid()}\n`);
    // 子进程各自就绪后再统一放行；拿到锁的进程等其余进程都有结论后才释放。
    // CI 上 Node 冷启动差异可达数百毫秒，若按固定时刻对齐并固定持有时间，
    // 启动慢的进程会在别人释放之后才到，合法地拿到锁，测出来的是调度差异而不是互斥。
    const barrier = join(dir, "go");
    const script = `
      const { existsSync, readdirSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const { acquireLock } = await import(${JSON.stringify(MERGE_MODULE)});
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const reportFile = join(process.env.LOCK_RESULTS, "result-" + process.env.LOCK_INDEX);
      const results = () => readdirSync(process.env.LOCK_RESULTS).filter((name) => name.startsWith("result-"));
      writeFileSync(process.env.LOCK_READY, "");
      while (!existsSync(process.env.LOCK_BARRIER)) await wait(5);
      try {
        const release = acquireLock(process.env.HARNESS_DATA_DIR);
        writeFileSync(reportFile, "got");
        const deadline = Date.now() + 5000;
        while (results().length < 8 && Date.now() < deadline) await wait(5);
        release();
      } catch (error) {
        writeFileSync(reportFile, "refused " + error.code);
      }
    `;
    const resultsDir = join(dir, "results");
    mkdirSync(resultsDir);
    const runs = Array.from({ length: 8 }, (_, index) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
          env: { ...process.env, HARNESS_DATA_DIR: dir, LOCK_RESULTS: resultsDir, LOCK_READY: join(dir, `ready-${index}`), LOCK_INDEX: String(index), LOCK_BARRIER: barrier },
        });
        child.on("exit", resolve);
      }),
    );
    const deadline = Date.now() + 10_000;
    while (!Array.from({ length: 8 }, (_, index) => existsSync(join(dir, `ready-${index}`))).every(Boolean)) {
      assert.ok(Date.now() < deadline, "子进程未能全部就绪");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    writeFileSync(barrier, "");
    await Promise.all(runs);
    const outcomes = readdirSync(resultsDir).sort().map((name) => readFileSync(join(resultsDir, name), "utf8"));
    const got = outcomes.filter((line) => line.startsWith("got"));
    assert.equal(got.length, 1, `只能有一个进程拿到锁: ${outcomes.join(" | ")}`);
    assert.ok(outcomes.filter((line) => !line.startsWith("got")).every((line) => line === "refused merge_locked"), outcomes.join(" | "));
  });
});
