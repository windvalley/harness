import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { APPROVE, CONFIG, commit, fakeReviewer, git, makeRepo, sh, write } from "./helpers.mjs";
import { MESSAGE, RULE, assertDenied, hookCommit, register, setup, withRemote } from "./branch-name-e2e-shared.mjs";
import { branchRuleErrorAt } from "../src/policy/branch-name.mjs";

describe("分支命名 policy 的真实入口", () => {
  test("提交号与 tag 可做内容验证，但不能绕过交付中的分支命名检查", () => {
    const repo = setup();
    const head = repo.branch("task/bad-name", { "src/a.js": "export const a = 1;\n" });
    git(repo.root, "tag", "v1.0.0", head);
    for (const source of [head, "v1.0.0"]) {
      const result = repo.cli("verify", "--head", source);
      assert.equal(result.status, 0, result.stderr);
      assertDenied(repo.cli("merge", "--branch", source));
    }
  });
  test("detached HEAD 提交被拒绝，主分支名称豁免后仍受引用保护", () => {
    const detached = setup();
    git(detached.root, "checkout", "-q", "--detach");
    write(detached.root, "probe.txt", "probe\n");
    git(detached.root, "add", "probe.txt");
    const head = git(detached.root, "rev-parse", "HEAD");
    assertDenied(sh(detached.root, "git", ["commit", "-q", "-m", MESSAGE], detached.env));
    assert.equal(git(detached.root, "rev-parse", "HEAD"), head);
    const main = setup();
    write(main.root, "probe.txt", "probe\n");
    git(main.root, "add", "probe.txt");
    const staged = main.cli("githook", "pre-commit");
    assert.equal(staged.status, 0, staged.stderr);
    const refused = sh(main.root, "git", ["commit", "-q", "-m", MESSAGE], main.env);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /本地主分支只允许由 harness merge 更新/);
    assert.doesNotMatch(refused.stderr, /bad_branch_name/);
  });
  test("任务分支修改 policy 放宽自身命名不会生效", () => {
    const repo = setup();
    repo.branch("task/self-relax", {
      ".harness/policy.json": `${JSON.stringify({ version: 1, presets: [], disabled: ["branch-name"], rules: [RULE] }, null, 2)}\n`,
    });
    assertDenied(repo.cli("merge", "--branch", "task/self-relax"));
    assert.match(repo.cli("status", "--branch", "task/self-relax").stdout, /\[FAIL\] branch-name:/);
  });
  test("主分支上无效的规则由 doctor、提交与验证共同报告", () => {
    const repo = setup({ rule: { ...RULE, pattern: "[" } });
    const head = repo.branch("feature/config-error", { "src/a.js": "export const a = 1;\n" });
    const doctor = repo.cli("doctor");
    assert.notEqual(doctor.status, 0);
    assert.match(doctor.stdout, /\[!!\] project:branch-name:/);
    assertDenied(repo.cli("verify", "--branch", "feature/config-error"), "branch_name_rule_invalid");
    git(repo.root, "checkout", "-q", "feature/config-error");
    write(repo.root, "probe.txt", "probe\n");
    git(repo.root, "add", "probe.txt");
    assertDenied(sh(repo.root, "git", ["commit", "-q", "-m", MESSAGE], repo.env), "branch_name_rule_invalid");
    assert.equal(git(repo.root, "rev-parse", "HEAD"), head);
  });
  test("任务分支提出的无效规则在验证、评审和交付前拒绝", () => {
    for (const rule of [{ ...RULE, pattern: "[" }, { ...RULE, pattren: RULE.pattern }]) {
      const repo = setup();
      const head = repo.branch("feature/config-error", {
        ".harness/policy.json": `${JSON.stringify({ version: 1, presets: [], disabled: [], rules: [rule] }, null, 2)}\n`,
      });
      fakeReviewer(repo, APPROVE);
      for (const command of ["verify", "review", "merge"]) {
        assertDenied(repo.cli(command, "--branch", "feature/config-error"), "branch_name_rule_invalid");
      }
      const status = repo.cli("status", "--branch", "feature/config-error");
      assert.match(status.stdout, /\[FAIL\] branch-name/);
      assert.equal(existsSync(join(repo.env.HARNESS_DATA_DIR, "evidence", `${head}.json`)), false);
      assert.equal(existsSync(join(repo.root, "..", "prompt.log")), false);
    }
  });
});
