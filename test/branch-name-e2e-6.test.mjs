import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { APPROVE, CONFIG, commit, fakeReviewer, git, makeRepo, sh, write } from "./helpers.mjs";
import { MESSAGE, RULE, assertDenied, hookCommit, register, setup, withRemote } from "./branch-name-e2e-shared.mjs";
import { branchRuleErrorAt } from "../src/policy/branch-name.mjs";

describe("分支命名 policy 的真实入口", () => {
  test("自定义正则与 disabled 通过 policy 决定命名要求", () => {
    const custom = setup({ rule: { ...RULE, pattern: "^team/ABC-[0-9]+$", example: "team/ABC-123" } });
    const accepted = hookCommit(custom, "team/ABC-123");
    assert.equal(accepted.status, 0, accepted.stderr);
    const disabled = setup({
      disabled: ["branch-name"],
      config: { merge: { ...CONFIG.merge, requireEvidence: false, requireReview: false } },
    });
    const committed = hookCommit(disabled, "task/allowed");
    assert.equal(committed.status, 0, committed.stderr);
    git(disabled.root, "checkout", "-q", "main");
    const merged = disabled.cli("merge", "--branch", "task/allowed");
    assert.equal(merged.status, 0, merged.stderr);
  });
  test("启用命名规则的合法分支能完成本地合并和远程提交", () => {
    const merge = { ...CONFIG.merge, requireEvidence: false, requireReview: false };
    const local = setup({ config: { merge } });
    const head = local.branch("feature/merge", { "src/a.js": "export const a = 1;\n" });
    const merged = local.cli("merge", "--branch", "feature/merge");
    assert.equal(merged.status, 0, merged.stderr);
    assert.equal(git(local.root, "rev-parse", "main"), head);
    const remoteRepo = setup({ config: { merge, delivery: { mode: "remote", provider: "github", remote: "origin" } } });
    const { remote, calls } = withRemote(remoteRepo);
    const before = git(remoteRepo.root, "rev-parse", "main");
    const submittedHead = remoteRepo.branch("feature/submit", { "src/a.js": "export const a = 1;\n" });
    const submitted = remoteRepo.cli("submit", "--branch", "feature/submit");
    assert.equal(submitted.status, 0, submitted.stderr);
    assert.equal(git(remote, "rev-parse", "refs/heads/feature/submit"), submittedHead);
    assert.equal(git(remoteRepo.root, "rev-parse", "main"), before, "远程提交不改本地主分支");
    const platform = readFileSync(calls, "utf8");
    assert.match(platform, /pr list/);
    assert.match(platform, /pr create/);
  });
  test("合法的新命名规则按旧信任规则交付，合入后才约束新任务", () => {
    const repo = setup({ config: { merge: { ...CONFIG.merge, requireEvidence: false, requireReview: false } } });
    const nextRule = { ...RULE, pattern: "^fix/[a-z0-9]+$", example: "fix/change" };
    const head = repo.branch("feature/change-rule", {
      ".harness/policy.json": `${JSON.stringify({ version: 1, presets: ["secrets", "git-safety", "gate-self"], disabled: [], rules: [nextRule] }, null, 2)}\n`,
    });
    const confirmed = repo.cli("confirm", "--branch", "feature/change-rule", "--yes");
    assert.equal(confirmed.status, 0, confirmed.stderr);
    const merged = repo.cli("merge", "--branch", "feature/change-rule");
    assert.equal(merged.status, 0, merged.stderr);
    assert.equal(git(repo.root, "rev-parse", "main"), head);
    const refused = hookCommit(repo, "feature/blocked");
    assertDenied(refused);
    assert.match(refused.stderr, /fix\//, "合入后的 policy 开始约束后续任务");
  });
  test("双方各自有效但组合出重复规则的合并结果不能进入主分支", () => {
    // 两端改动位于不同规则中，Git 可以自动合并，合并结果却不能有两条 branch-name。
    const left = { ...RULE, id: "left", kind: "shell-forbid" };
    const right = { ...RULE, id: "right", kind: "shell-forbid" };
    const middle = { id: "middle", kind: "write-protect", paths: ["generated/**"], reason: "生成目录禁止修改", fix: "修改源文件" };
    const base = { version: 1, presets: ["secrets", "git-safety", "gate-self"], disabled: [], rules: [left, middle, right] };
    const repo = makeRepo({ project: { ".harness/policy.json": base } });
    register(repo);
    repo.branch("feature/add-right", {
      ".harness/policy.json": `${JSON.stringify({ ...base, rules: [left, middle, { ...right, kind: "branch-name" }] }, null, 2)}\n`,
    });
    const main = commit(repo.root, MESSAGE, {
      ".harness/policy.json": `${JSON.stringify({ ...base, rules: [{ ...left, kind: "branch-name" }, middle, right] }, null, 2)}\n`,
    });
    assert.equal(branchRuleErrorAt(repo.root, "main"), null);
    assert.equal(branchRuleErrorAt(repo.root, "feature/add-right"), null);
    const merged = repo.cli("merge", "--branch", "feature/add-right");
    assertDenied(merged, "branch_name_rule_invalid");
    assert.match(merged.stderr, /合并结果/);
    assert.equal(git(repo.root, "rev-parse", "main"), main);
    const status = repo.cli("status", "--branch", "feature/add-right");
    assert.match(status.stdout, /\[FAIL\] branch-name:/);
    assert.match(status.stdout, /合并结果/);
  });
  test("普通内容合并冲突不被 status 误报为分支命名错误", () => {
    const repo = setup();
    repo.branch("feature/conflict", { "README.md": "task change\n" });
    commit(repo.root, MESSAGE, { "README.md": "main change\n" });
    const conflict = sh(repo.root, "git", ["merge-tree", "--write-tree", "main", "feature/conflict"], repo.env);
    assert.notEqual(conflict.status, 0, "夹具确实存在内容冲突");
    const status = repo.cli("status", "--branch", "feature/conflict");
    assert.match(status.stdout, /\[ok\] branch-name:/);
    assert.doesNotMatch(status.stdout, /\[FAIL\] branch-name:/);
    const merged = repo.cli("merge", "--dry-run", "--branch", "feature/conflict");
    assert.notEqual(merged.status, 0);
    assert.match(merged.stderr, /conflict|冲突/);
    assert.doesNotMatch(merged.stderr, /bad_branch_name|branch_name_rule_invalid/);
  });
});
