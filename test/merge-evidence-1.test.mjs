import { describe, test } from "node:test";
import { evidenceOf, setup, verifyWith } from "./merge-shared.mjs";
import { commit, git, write, writeReview } from "./helpers.mjs";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { environmentDigests } from "../src/verify/environment.mjs";
describe("验证与证据", () => {
  test("验证通过后写入以分支提交为键的证据", () => {
    const repo = setup();
    repo.branch("task/a", { "src/a.js": "x\n" });
    const result = repo.cli("verify", "--branch", "task/a");
    assert.equal(result.status, 0, result.stderr);
    const key = git(repo.root, "rev-parse", "task/a");
    const file = join(repo.env.HARNESS_DATA_DIR, "evidence", `${key}.json`);
    const record = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(record.status, "passed");
    assert.equal(record.recordKey, key);
  });
  test("检查失败时证据为 failed 且退出码非零", () => {
    const repo = setup({
      project: {
        ".harness/verify.json": {
          version: 1,
          docOnly: { match: [], exclude: [] },
          checks: [{ id: "bad", tier: "gate", when: ["**"], cmd: ["node", "-e", "process.exit(7)"] }],
          fullSuiteTriggers: { paths: [] },
        },
      },
    });
    repo.branch("task/a", { "a.txt": "a\n" });
    const result = repo.cli("verify", "--branch", "task/a");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /FAIL bad/);
  });
  test("verify --plan 只列出检查，不执行也不写证据", () => {
    const repo = setup();
    repo.branch("task/plan", { "src/a.js": "x\n", "docs/x.md": "d\n" });
    const result = repo.cli("verify", "--plan", "--branch", "task/plan");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /RUN {2}unit/);
    assert.match(result.stdout, /TODO lint/);
    assert.match(result.stdout, /TODO manual-check/);
    assert.match(result.stdout, /HINT visual-hint/);
    const key = git(repo.root, "rev-parse", "task/plan");
    assert.equal(existsSync(join(repo.env.HARNESS_DATA_DIR, "evidence", `${key}.json`)), false, "plan 不应写证据");
  });
  test("必验路径没有自动检查覆盖时证据为 incomplete，豁免与覆盖后通过", () => {
    const unit = { id: "unit", tier: "gate", when: ["src/**"], cmd: ["node", "-e", "process.exit(0)"] };
    const withRequired = (requiredPaths) => ({ ...verifyWith([unit]), requiredPaths });
    const repo = setup({ project: { ".harness/verify.json": withRequired({ match: ["lib/**", "src/**"], exclude: ["lib/gen/**"] }) } });

    repo.branch("task/gap", { "lib/a.js": "x\n", "src/a.js": "y\n" });
    const gap = repo.cli("verify", "--branch", "task/gap");
    assert.equal(gap.status, 1, gap.stderr);
    assert.match(gap.stderr, /验证结果: incomplete/);
    assert.match(gap.stderr, /NOT_EXECUTED required-paths: 1 个必验路径没有自动检查覆盖: lib\/a\.js/);
    assert.equal(evidenceOf(repo, "task/gap").status, "incomplete");
    const plan = repo.cli("verify", "--plan", "--branch", "task/gap");
    assert.equal(plan.status, 1);
    assert.match(plan.stdout, /ERR {2}required-paths/);

    repo.branch("task/exempt", { "lib/gen/a.js": "x\n", "src/a.js": "y\n" });
    const exempt = repo.cli("verify", "--branch", "task/exempt");
    assert.equal(exempt.status, 0, exempt.stderr);
    assert.equal(evidenceOf(repo, "task/exempt").status, "passed");
  });
  test("go.mod 作为必验路径时，verify --plan 显示全量 go test 且不报未覆盖", () => {
    const verify = {
      ...verifyWith([{ id: "go", tier: "gate", when: ["**/*.go", "go.mod", "go.sum"], selector: "go-packages", sharedPrefixes: [] }]),
      requiredPaths: { match: ["go.mod", "go.sum"], exclude: [] },
    };
    const repo = setup({ project: { ".harness/verify.json": verify } });
    repo.branch("task/deps", { "go.mod": "module example.com/x\n\ngo 1.22\n" });
    // --plan 以当前工作区估算存在的文件，在任务分支的检出里运行才与真实验证一致
    git(repo.root, "checkout", "-q", "task/deps");
    const result = repo.cli("verify", "--plan", "--json", "--branch", "task/deps");
    git(repo.root, "checkout", "-q", "main");
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const plan = JSON.parse(result.stdout);
    assert.deepEqual(plan.plan.map((item) => item.cmd.join(" ")), ["go test -count=1 ./..."]);
    assert.deepEqual(plan.requiredUncovered, []);
  });
  test("没配置 requiredPaths 时未覆盖的改动只记录不阻断；requiredPaths 写错形状按配置错误处理", () => {
    const repo = setup({ project: { ".harness/verify.json": verifyWith([{ id: "unit", tier: "gate", when: ["src/**"], cmd: ["node", "-e", "process.exit(0)"] }]) } });
    repo.branch("task/loose", { "lib/a.js": "x\n", "src/a.js": "y\n" });
    const loose = repo.cli("verify", "--branch", "task/loose");
    assert.equal(loose.status, 0, loose.stderr);
    assert.deepEqual(evidenceOf(repo, "task/loose").uncovered, ["lib/a.js"]);

    const broken = setup({
      project: { ".harness/verify.json": { ...verifyWith([{ id: "unit", tier: "gate", when: ["src/**"], cmd: ["node", "-e", "process.exit(0)"] }]), requiredPaths: ["src/**"] } },
    });
    broken.branch("task/a", { "src/a.js": "y\n" });
    const result = broken.cli("verify", "--branch", "task/a");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /requiredPaths 必须是/);
  });
  test("共享依赖变了而代码没变时，普通验证不再复用旧结果", () => {
    const check = { id: "unit", tier: "gate", when: ["src/**"], cmd: ["node", "-e", "process.exit(0)"], requires: ["node_modules"] };
    const repo = setup({ project: { ".harness/verify.json": verifyWith([check]) }, files: { ".gitignore": "node_modules/\n" } });
    write(repo.root, "node_modules/.package-lock.json", '{"packages":{"a":{"version":"1.0.0"}}}\n');
    write(repo.root, "node_modules/a/index.js", "module.exports = 1;\n");
    repo.branch("task/a", { "src/a.js": "x\n" });

    const first = repo.cli("verify", "--branch", "task/a");
    assert.equal(first.status, 0, first.stderr);
    const second = repo.cli("verify", "--branch", "task/a");
    assert.match(second.stderr, /= unit 复用上次结果/, "依赖没变时照常复用");

    write(repo.root, "node_modules/.package-lock.json", '{"packages":{"a":{"version":"2.0.0"}}}\n');
    const third = repo.cli("verify", "--branch", "task/a");
    assert.equal(third.status, 0, third.stderr);
    assert.doesNotMatch(third.stderr, /复用上次结果/);
    assert.match(third.stderr, /-> unit/);

    // 合并前的证据复用判定同样看环境：依赖在验证之后又变了，合并按当前环境重新验证
    assert.ok(evidenceOf(repo, "task/a").checks[0].envDigest);
    writeReview(repo, git(repo.root, "rev-parse", "task/a"), "approve");
    write(repo.root, "node_modules/b/index.js", "module.exports = 2;\n");
    const merged = repo.cli("merge", "--branch", "task/a");
    assert.equal(merged.status, 0, merged.stderr);
    assert.match(merged.stderr, /主分支改动波及 unit，重新验证/);
  });
});
