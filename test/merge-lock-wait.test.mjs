import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { CONFIG, git, writeReview } from "./helpers.mjs";
import { setup } from "./merge-shared.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForFile(file, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(file)) {
    assert.ok(Date.now() < deadline, `等待文件超时: ${file}`);
    await sleep(20);
  }
}

/** 起一个子进程并收集输出，用于并发场景。 */
function run(args, { cwd, env }) {
  const child = spawn(args[0], args.slice(1), { cwd, env });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const done = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr })));
  return { child, done };
}

/** 在另一个进程里直接写合并锁并持有一段时间，模拟另一个正在进行的合并。 */
function holdLock(script, env) {
  return run([process.execPath, "--input-type=module", "-e", script], { cwd: process.cwd(), env });
}

function setupProject(mergeExtra, verifyExtra) {
  return setup({
    project: {
      ".harness/config.json": { ...CONFIG, merge: { ...CONFIG.merge, ...mergeExtra } },
      ...(verifyExtra ? { ".harness/verify.json": verifyExtra } : {}),
    },
  });
}

describe("合并锁等待", () => {
  test("另一个合并短时间持锁时等待它结束，再按原流程继续合并", async () => {
    const repo = setupProject({ lockWaitSeconds: 5 });
    const head = repo.branch("task/a", { "src/a.js": "a\n" });
    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    writeReview(repo, head, "approve");

    const lock = join(repo.env.HARNESS_DATA_DIR, "merge.lock");
    const ready = join(dirname(repo.root), "holder-ready");
    const holder = holdLock(
      `
      const { mkdirSync, rmSync, writeFileSync } = await import("node:fs");
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      mkdirSync(process.env.LOCK_DIR, { recursive: true });
      writeFileSync(process.env.LOCK_FILE, process.pid + "\\n");
      writeFileSync(process.env.LOCK_READY, "");
      await wait(600);
      rmSync(process.env.LOCK_FILE, { force: true });
      await wait(1000);
      `,
      { ...process.env, ...repo.env, LOCK_DIR: repo.env.HARNESS_DATA_DIR, LOCK_FILE: lock, LOCK_READY: ready },
    );
    try {
      await waitForFile(ready);
      const merged = repo.cli("merge", "--branch", "task/a");
      assert.equal(merged.status, 0, merged.stderr);
      assert.match(merged.stderr, /另一个合并正在进行/);
      assert.match(merged.stderr, /最多再等/);
    } finally {
      holder.child.kill();
      await holder.done;
    }
  });

  test("等待上限到了仍被占用时拒绝，不再无限等下去", async () => {
    const repo = setupProject({ lockWaitSeconds: 1 });
    const head = repo.branch("task/a", { "src/a.js": "a\n" });
    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    writeReview(repo, head, "approve");

    const lock = join(repo.env.HARNESS_DATA_DIR, "merge.lock");
    const ready = join(dirname(repo.root), "holder-ready");
    const holder = holdLock(
      `
      const { mkdirSync, writeFileSync } = await import("node:fs");
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      mkdirSync(process.env.LOCK_DIR, { recursive: true });
      writeFileSync(process.env.LOCK_FILE, process.pid + "\\n");
      writeFileSync(process.env.LOCK_READY, "");
      await wait(8000);
      `,
      { ...process.env, ...repo.env, LOCK_DIR: repo.env.HARNESS_DATA_DIR, LOCK_FILE: lock, LOCK_READY: ready },
    );
    try {
      await waitForFile(ready);
      const before = git(repo.root, "rev-parse", "main");
      const started = Date.now();
      const merged = repo.cli("merge", "--branch", "task/a");
      const elapsed = Date.now() - started;
      assert.notEqual(merged.status, 0);
      assert.match(merged.stderr, /merge_locked/);
      assert.match(merged.stderr, /已等待 1 秒/);
      assert.ok(elapsed >= 900, `应至少等待约 1 秒，实际 ${elapsed}ms`);
      assert.ok(elapsed < 6000, `不应等到持锁进程自己结束，实际 ${elapsed}ms`);
      assert.equal(git(repo.root, "rev-parse", "main"), before);
    } finally {
      holder.child.kill();
      await holder.done;
    }
  });

  test("核对期间主分支前进时按新基线重放一次，而不是直接退回给人", async () => {
    const verifyJson = {
      version: 1,
      docOnly: { match: [], exclude: [] },
      checks: [],
      fullSuiteTriggers: { paths: [] },
    };
    const repo = setupProject({}, verifyJson);
    const base = dirname(repo.root);
    const started = join(base, "check-started");
    const go = join(base, "check-go");
    const check = `touch ${JSON.stringify(started)}; while [ ! -f ${JSON.stringify(go)} ]; do sleep 0.05; done`;
    writeFileSync(
      join(repo.root, ".harness/verify.json"),
      `${JSON.stringify({ ...verifyJson, checks: [{ id: "unit", tier: "gate", when: ["src/**"], cmd: ["sh", "-c", check] }] }, null, 2)}\n`,
    );
    // 检查配置在主分支上，先提交再建分支。
    git(repo.root, "checkout", "-q", "main");
    const bypass = { ...repo.env, HARNESS_MAIN_BYPASS: "1" };
    git(repo.root, "add", "-A", bypass);
    git(repo.root, "commit", "-q", "--no-verify", "-m", "chore(harness): 阻塞检查\n\n- 核对期间由测试推进主分支\n- 树保持不变", bypass);
    const branchHead = repo.branch("task/a", { "src/a.js": "a\n" });
    writeReview(repo, branchHead, "approve");

    const c0 = git(repo.root, "rev-parse", "main");
    const c1 = git(repo.root, "commit-tree", `${c0}^{tree}`, "-p", c0, "-m", "chore(main): 并发推进\n\n- 测试用提交\n- 树保持不变");

    const merge = run([join(repo.root, ".harness/bin/harness"), "merge", "--branch", "task/a"], {
      cwd: repo.root,
      env: { ...process.env, ...repo.env },
    });
    try {
      await waitForFile(started);
      git(repo.root, "update-ref", "refs/heads/main", c1, c0, bypass);
      git(repo.root, "read-tree", "-m", "-u", c0, c1, bypass);
      writeFileSync(go, "");
      const result = await merge.done;
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stderr, /主分支在核对期间前进/);
      assert.match(result.stderr, /重新核对/);
      const parents = git(repo.root, "rev-list", "--parents", "-n", "1", "main").split(" ");
      assert.ok(parents.includes(c1), `合并提交应基于新主分支 ${c1.slice(0, 10)}: ${parents.join(" ")}`);
      assert.ok(parents.includes(branchHead), `合并提交应包含任务分支 ${branchHead.slice(0, 10)}`);
    } finally {
      writeFileSync(go, "");
      merge.child.kill();
      await merge.done;
    }
  });
});
