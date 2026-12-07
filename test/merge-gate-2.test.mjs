import { describe, test } from "node:test";
import { setup } from "./merge-shared.mjs";
import { APPROVE, commit, fakeReviewer, git, write, writeReview } from "./helpers.mjs";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import { join } from "node:path";
describe("合并门禁", () => {
  test("改动门禁配置时要求先人工确认，确认后可合并", () => {
    const repo = setup();
    repo.branch("task/gate", {
      "a.txt": "a\n",
      ".harness/policy.json": `${JSON.stringify({ version: 1, presets: ["secrets"], disabled: [], rules: [] }, null, 2)}\n`,
    });
    const head = git(repo.root, "rev-parse", "task/gate");
    writeReview(repo, head, "approve");
    const refused = repo.cli("merge", "--branch", "task/gate");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /gate_change_unconfirmed/);
    assert.match(refused.stderr, /! \.harness\/bin\/harness confirm --branch task\/gate --yes/, "给出填好分支名的完整 ! 命令");
    assert.doesNotMatch(refused.stderr, /--branch <分支>/, "不留占位符");

    const summary = repo.cli("confirm", "--branch", "task/gate");
    assert.equal(summary.status, 0, summary.stderr);
    assert.match(summary.stdout, /拦截规则/);
    assert.match(summary.stdout, /由人在自己的终端执行：\.harness\/bin\/harness confirm --branch task\/gate --yes/);

    const approved = repo.cli("confirm", "--branch", "task/gate", "--yes");
    assert.equal(approved.status, 0, approved.stderr);
    const merged = repo.cli("merge", "--branch", "task/gate");
    assert.equal(merged.status, 0, merged.stderr);
  });
  test("确认摘要列出被关掉的预设规则", () => {
    const repo = setup();
    // 只改 disabled，不碰自有 rules：这类改动最需要人看见，摘要必须点名。
    repo.branch("task/gate", {
      "a.txt": "a\n",
      ".harness/policy.json": `${JSON.stringify(
        { version: 1, presets: ["secrets", "git-safety", "gate-self"], disabled: ["git-stash"], rules: [] },
        null,
        2,
      )}\n`,
    });
    const summary = repo.cli("confirm", "--branch", "task/gate");
    assert.equal(summary.status, 0, summary.stderr);
    assert.match(summary.stdout, /移除: git-stash/);
  });
  test("改坏规则的分支在验证阶段被黄金任务拦下", () => {
    const repo = setup({
      project: {
        ".harness/verify.json": {
          version: 1,
          docOnly: { match: [], exclude: [] },
          checks: [{ id: "harness-golden", tier: "gate", when: [".harness/**"], cmd: [".harness/bin/harness", "golden", "--worktree"] }],
          fullSuiteTriggers: { paths: [] },
        },
        ".harness/golden/tasks.json": {
          version: 1,
          tasks: [{ id: "g-rm", kind: "policy", steps: [{ kind: "shell", command: "rm -rf build", expect: "deny" }] }],
        },
      },
    });
    const policy = JSON.parse(readFileSync(join(repo.root, ".harness/policy.json"), "utf8"));
    repo.branch("task/weaken", {
      ".harness/policy.json": `${JSON.stringify({ ...policy, disabled: ["shell-recursive-delete"] }, null, 2)}\n`,
    });
    const result = repo.cli("verify", "--branch", "task/weaken");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /FAIL harness-golden/);
  });
  test("升级入口版本属于门禁改动，合并前需要确认", () => {
    const repo = setup();
    const shim = readFileSync(join(repo.root, ".harness/bin/harness"), "utf8");
    repo.branch("task/shim", { "a.txt": "a\n", ".harness/bin/harness": shim.replace(/:-[0-9.]+\}/, ":-9.9.9}") });
    writeReview(repo, git(repo.root, "rev-parse", "task/shim"), "approve");
    const refused = repo.cli("merge", "--branch", "task/shim");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /gate_change_unconfirmed/);
    assert.match(refused.stderr, /\.harness\/bin\/harness/);
  });
  test("确认绑定门禁内容，门禁文件再变即失效", () => {
    const repo = setup();
    repo.branch("task/gate", {
      "a.txt": "a\n",
      ".harness/policy.json": `${JSON.stringify({ version: 1, presets: ["secrets"], disabled: [], rules: [] }, null, 2)}\n`,
    });
    repo.cli("confirm", "--branch", "task/gate", "--yes");
    git(repo.root, "checkout", "-q", "task/gate");
    commit(repo.root, "fix(gate): 再改一次\n\n- 改了规则\n- 旧的确认应当失效", {
      ".harness/policy.json": `${JSON.stringify({ version: 1, presets: [], disabled: [], rules: [] }, null, 2)}\n`,
    });
    git(repo.root, "checkout", "-q", "main");
    const refused = repo.cli("merge", "--branch", "task/gate");
    assert.match(refused.stderr, /gate_change_unconfirmed|review_missing|verify/);
  });
  test("没有验收清单时仍可合并，只提示需求符合度会记 unknown", () => {
    const repo = setup();
    repo.branch("task/a", { "a.txt": "a\n" });
    const head = git(repo.root, "rev-parse", "task/a");
    writeReview(repo, head, "approve");
    const result = repo.cli("merge", "--branch", "task/a");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /没有验收清单/);
  });
  test("intent.mode=required 时缺少清单直接拒绝", () => {
    const repo = setup();
    const config = JSON.parse(readFileSync(join(repo.root, ".harness/config.json"), "utf8"));
    config.intent.mode = "required";
    writeFileSync(join(repo.root, ".harness/config.json"), `${JSON.stringify(config, null, 2)}\n`);
    const bypass = { ...repo.env, HARNESS_MAIN_BYPASS: "1" };
    git(repo.root, "add", "-A", bypass);
    git(repo.root, "commit", "-q", "--no-verify", "-m", "chore: 改为必需\n\n- 开启必需\n- 测试用", bypass);
    repo.branch("task/a", { "a.txt": "a\n" });
    const result = repo.cli("merge", "--branch", "task/a");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /intent_missing/);
  });
  test("分支自带的验收清单会被评审读到并标注来源", () => {
    const repo = setup();
    repo.branch("task/a", { "a.txt": "a\n", ".harness/acceptance/task-a.md": "- 验收 唯一标记\n" });
    const head = git(repo.root, "rev-parse", "task/a");
    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    fakeReviewer(repo, APPROVE);
    const review = repo.cli("review", "--branch", "task/a");
    assert.equal(review.status, 0, review.stderr);
    assert.match(review.stderr, /验收清单来源: branch/);
    assert.match(readFileSync(join(repo.root, "..", "prompt.log"), "utf8"), /唯一标记/);
  });
});
