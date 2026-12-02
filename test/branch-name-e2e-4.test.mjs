import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { APPROVE, commit, fakeReviewer, git, makeRepo, sh, write, writeReview } from "./helpers.mjs";
import { RULE, assertDenied, codexShell, hookCommit, register, setup, withRemote } from "./branch-name-e2e-shared.mjs";

describe("分支命名 policy 的真实入口", () => {
  test("非法名称不阻止内容验证和评审，但通过后仍不能交付", () => {
    const repo = setup();
    const head = repo.branch("task/bad-name", { "src/a.js": "export const a = 1;\n" });
    fakeReviewer(repo, APPROVE);
    for (const command of ["verify", "review"]) {
      const result = repo.cli(command, "--branch", "task/bad-name");
      assert.equal(result.status, 0, result.stderr);
    }
    assert.equal(existsSync(join(repo.env.HARNESS_DATA_DIR, "evidence", `${head}.json`)), true);
    assert.equal(existsSync(join(repo.env.HARNESS_DATA_DIR, "review", `${head}.json`)), true);
    assert.equal(existsSync(join(repo.root, "..", "prompt.log")), true);
    assertDenied(repo.cli("merge", "--branch", "task/bad-name"));
  });
  test("绕过提交钩子后 status、merge 与 submit 仍拒绝，远程没有写入", () => {
    const local = setup();
    const before = git(local.root, "rev-parse", "main");
    local.branch("task/bypass", { "src/a.js": "export const a = 1;\n" });
    const status = local.cli("status", "--branch", "task/bypass");
    assert.notEqual(status.status, 0);
    assert.match(status.stdout, /\[FAIL\] branch-name:/);
    assert.match(status.stdout, /task\/bypass/);
    assertDenied(local.cli("merge", "--branch", "task/bypass"));
    assert.equal(git(local.root, "rev-parse", "main"), before);
    const remoteRepo = setup({ config: { delivery: { mode: "remote", provider: "github", remote: "origin" } } });
    const { remote, calls } = withRemote(remoteRepo);
    remoteRepo.branch("task/bypass", { "src/a.js": "export const a = 1;\n" });
    assertDenied(remoteRepo.cli("submit", "--branch", "task/bypass"));
    assert.equal(existsSync(calls), false, "命名失败之前不调用平台");
    const pushed = sh(remote, "git", ["rev-parse", "--verify", "refs/heads/task/bypass"]);
    assert.notEqual(pushed.status, 0, "没有把非法任务分支推到远程");
  });
  test("验证后改成非法名称，即使提交没有变化也拒绝交付", () => {
    const repo = setup();
    const head = repo.branch("feature/verified", { "src/a.js": "export const a = 1;\n" });
    const verified = repo.cli("verify", "--branch", "feature/verified");
    assert.equal(verified.status, 0, verified.stderr);
    assert.equal(writeReview(repo, head, "approve").status, 0);
    git(repo.root, "branch", "-m", "feature/verified", "task/renamed");
    assert.equal(git(repo.root, "rev-parse", "task/renamed"), head);
    const status = repo.cli("status", "--branch", "task/renamed");
    assert.match(status.stdout, /\[FAIL\] branch-name:/);
    assertDenied(repo.cli("merge", "--branch", "task/renamed"));
  });
  test("HEAD 和完整引用按实际分支名称显示交付阻塞", () => {
    const repo = setup();
    repo.branch("task/actual-name", { "src/a.js": "export const a = 1;\n" });
    git(repo.root, "checkout", "-q", "task/actual-name");
    for (const branch of ["HEAD", "refs/heads/task/actual-name"]) {
      const result = repo.cli("status", "--branch", branch);
      assert.notEqual(result.status, 0);
      assert.match(result.stdout, /\[FAIL\] branch-name:/);
      assert.match(result.stdout, /task\/actual-name/);
    }
  });
  test("本地完整引用和远程跟踪引用校验真实分支名，远程主分支流程保留", () => {
    const repo = setup();
    const head = repo.branch("feature/local", { "src/a.js": "export const a = 1;\n" });
    git(repo.root, "remote", "add", "origin", join(repo.root, "..", "unused.git"));
    git(repo.root, "update-ref", "refs/remotes/origin/feature/remote", head);
    git(repo.root, "update-ref", "refs/remotes/origin/task/bad", head);
    git(repo.root, "update-ref", "refs/remotes/origin/main", head);
    for (const branch of ["refs/heads/feature/local", "origin/feature/remote", "refs/remotes/origin/main"]) {
      const result = repo.cli("status", "--branch", branch);
      assert.match(result.stdout, /\[ok\] branch-name:/, result.stdout + result.stderr);
    }
    const bad = repo.cli("status", "--branch", "refs/remotes/origin/task/bad");
    assert.match(bad.stdout, /\[FAIL\] branch-name:/);
  });
});
