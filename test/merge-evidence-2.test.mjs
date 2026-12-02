import { describe, test } from "node:test";
import { evidenceOf, setup, verifyWith } from "./merge-shared.mjs";
import { commit, git, write, writeReview } from "./helpers.mjs";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { environmentDigests } from "../src/verify/environment.mjs";
describe("验证与证据", () => {
  test("环境指纹：工具链版本与依赖安装状态任何一项变化都会改变", () => {
    const root = mkdtempSync(join(tmpdir(), "harness-env-"));
    try {
      write(root, "node_modules/.package-lock.json", "v1\n");
      write(root, "node_modules/a/index.js", "1\n");
      write(root, "node_modules/.cache/x", "noise\n");
      const digest = (items) => environmentDigests({ items, mainRoot: root, cwd: root }).get("c");
      const item = { id: "c", tool: "node", requires: ["node_modules"] };
      const base = digest([item]);
      assert.equal(digest([item]), base, "同一状态指纹稳定");
      write(root, "node_modules/.cache/x", "more noise\n");
      assert.equal(digest([item]), base, "点开头的缓存目录不参与");
      write(root, "node_modules/.package-lock.json", "v2\n");
      assert.notEqual(digest([item]), base, "安装清单变化");
      assert.notEqual(digest([{ ...item, requires: ["missing_dir"] }]), digest([{ ...item, requires: [] }]), "依赖目录缺失与无依赖不同");
      assert.notEqual(digest([{ ...item, tool: "go" }]), digest([{ ...item, tool: "node" }]), "工具不同");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  test("命令不存在时说明是环境问题，与检查失败区分", () => {
    const repo = setup({
      project: {
        ".harness/verify.json": {
          version: 1,
          docOnly: { match: [], exclude: [] },
          checks: [{ id: "missing-tool", tier: "gate", when: ["**"], cmd: ["harness-no-such-command-xyz"] }],
          fullSuiteTriggers: { paths: [] },
        },
      },
    });
    repo.branch("task/a", { "a.txt": "a\n" });
    const result = repo.cli("verify", "--branch", "task/a");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /未找到命令 harness-no-such-command-xyz/);
    const record = JSON.parse(readFileSync(join(repo.env.HARNESS_DATA_DIR, "evidence", `${git(repo.root, "rev-parse", "task/a")}.json`), "utf8"));
    assert.equal(record.checks[0].spawnError, "ENOENT");
  });
  test("配置错误的 gate 检查被选中时验证失败并给出改法，不执行任何命令", () => {
    const marker = join(tmpdir(), `harness-should-not-run-${process.pid}-${Date.now()}`);
    const repo = setup({
      project: {
        ".harness/verify.json": verifyWith([
          { id: "no-cmd", tier: "gate", when: ["src/**"] },
          { id: "string-cmd", tier: "gate", when: ["src/**"], cmd: "npm test" },
          { id: "ok", tier: "gate", when: ["src/**"], cmd: ["node", "-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, "")`] },
        ]),
      },
    });
    repo.branch("task/a", { "src/a.js": "x\n" });
    const result = repo.cli("verify", "--branch", "task/a");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /FAIL no-cmd/);
    assert.match(result.stderr, /FAIL string-cmd/);
    assert.match(result.stderr, /--- no-cmd 配置错误 ---\ngate 检查没有可执行的 cmd/);
    assert.match(result.stderr, /tier 改为 extended/);
    assert.equal(existsSync(marker), false, "配置有错时不执行其他检查");
    const record = evidenceOf(repo, "task/a");
    assert.equal(record.status, "failed");
    assert.deepEqual(record.checks.map((check) => [check.id, check.exit, Boolean(check.configError)]), [
      ["no-cmd", null, true],
      ["string-cmd", null, true],
      ["ok", null, false],
    ]);
    assert.equal(record.checks[2].outcome, "not_run");
    assert.deepEqual(record.checks[2].blockedBy, ["no-cmd", "string-cmd"]);

    // verify --plan 同样列出，并以非零退出提示这份计划验证不会通过
    const plan = repo.cli("verify", "--plan", "--branch", "task/a");
    assert.equal(plan.status, 1);
    assert.match(plan.stdout, /ERR {2}no-cmd {2}gate 检查没有可执行的 cmd/);
    assert.match(plan.stdout, /RUN {2}ok/);
    const json = JSON.parse(repo.cli("verify", "--plan", "--json", "--branch", "task/a").stdout);
    assert.deepEqual(json.invalid.map((item) => item.id), ["no-cmd", "string-cmd"]);
  });
  test("已移除的 vitest 选择器被选中时报配置错误；只改配置的分支选不中它，旧配置可以照常修掉", () => {
    const legacy = { id: "web-unit", tier: "gate", when: ["web/**"], cwd: "web", selector: "vitest", testRoot: "web/src" };
    const repo = setup({ project: { ".harness/verify.json": verifyWith([legacy]) } });
    repo.branch("task/web", { "web/src/a.ts": "export const a = 1;\n" });
    const result = repo.cli("verify", "--branch", "task/web");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /FAIL web-unit/);
    assert.match(result.stderr, /selector vitest 已移除/);
    assert.match(result.stderr, /"cmd": \["pnpm", "exec", "vitest", "run", "--changed", "main"\]/);
    assert.equal(evidenceOf(repo, "task/web").status, "failed");

    // 主分支的配置决定验证；修配置的分支只改 .harness/verify.json，不在 web/** 范围内，照常通过
    const { selector, testRoot, ...rest } = legacy;
    const fixed = verifyWith([{ ...rest, cmd: ["node", "-e", "process.exit(0)"] }]);
    repo.branch("task/fix", { ".harness/verify.json": `${JSON.stringify(fixed, null, 2)}\n` }, "fix(verify): 改用普通命令\n\n- 删掉已移除的 vitest 选择器\n- 改成参数数组形式的命令");
    const fix = repo.cli("verify", "--branch", "task/fix");
    assert.equal(fix.status, 0, fix.stderr);
  });
  test("doctor 列出主分支配置里所有写错的检查，不论这次是否会被选中", () => {
    const repo = setup({
      project: {
        ".harness/verify.json": verifyWith([
          { id: "web-unit", tier: "gate", when: ["web/**"], cwd: "web", selector: "vitest" },
          { id: "no-cmd", tier: "gate", when: ["api/**"] },
          { id: "unit", tier: "gate", when: ["src/**"], cmd: ["node", "-e", "process.exit(0)"] },
        ]),
      },
    });
    const result = repo.cli("doctor");
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /\[!!\] project:verify: web-unit: selector vitest 已移除；no-cmd: gate 检查没有可执行的 cmd/);
    assert.match(result.stdout, /--changed/);
    assert.doesNotMatch(result.stdout, /；unit: /, "写对的检查不列出");
  });
  test("doctor 列出 extended 检查，缺补验说明的报问题，说明齐全的只提示", () => {
    const ok = ["node", "-e", "process.exit(0)"];
    const complete = setup({
      project: {
        ".harness/verify.json": verifyWith([
          { id: "unit", tier: "gate", when: ["src/**"], cmd: ok },
          { id: "browser", tier: "extended", when: ["web/**"], reason: "需要真实浏览器", howToVerify: "pnpm e2e" },
        ]),
      },
    });
    const pass = complete.cli("doctor");
    assert.match(pass.stdout, /\[ok\] project:extended: 1 项检查需要外部执行（browser）/);
    assert.doesNotMatch(pass.stdout, /\[!!\] project:extended/);

    const lacking = setup({
      project: {
        ".harness/verify.json": verifyWith([
          { id: "unit", tier: "gate", when: ["src/**"], cmd: ok },
          { id: "browser", tier: "extended", when: ["web/**"], reason: "需要真实浏览器" },
          { id: "bare", tier: "extended", when: ["api/**"] },
        ]),
      },
    });
    const fail = lacking.cli("doctor");
    assert.notEqual(fail.status, 0);
    assert.match(fail.stdout, /\[!!\] project:extended: browser 缺 howToVerify；bare 缺 reason、howToVerify/);

    const none = setup({ project: { ".harness/verify.json": verifyWith([{ id: "unit", tier: "gate", when: ["src/**"], cmd: ok }]) } });
    assert.doesNotMatch(none.cli("doctor").stdout, /project:extended/);
  });
  test("主分支前进但未触及检查范围时复用证据", () => {
    const repo = setup({
      project: {
        ".harness/verify.json": {
          version: 1,
          docOnly: { match: [], exclude: [] },
          checks: [{ id: "only-docs", tier: "gate", when: ["docs/**"], cmd: ["node", "-e", "process.exit(0)"] }],
          fullSuiteTriggers: { paths: [] },
        },
      },
    });
    repo.branch("task/a", { "docs/a.md": "a\n" });
    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    commit(repo.root, "feat(other): 主分支前进\n\n- 只改代码\n- 不碰文档", { "src/o.js": "o\n" });
    const again = repo.cli("verify", "--branch", "task/a");
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stderr, /复用/);
  });
});
