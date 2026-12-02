import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { APPROVE, commit, fakeReviewer, git, makeRepo, sh, write, writeReview } from "./helpers.mjs";
import { RULE, assertDenied, codexShell, hookCommit, register, setup, withRemote } from "./branch-name-e2e-shared.mjs";

describe("分支命名 policy 的真实入口", () => {
  test("首次接入先采用项目已有命名规范，并保留自定义 policy", () => {
    const projectRules = "# 项目规范\n\n任务分支统一使用 team/ABC-<工单号> 格式，例如 team/ABC-123。\n";
    const repo = makeRepo({
      install: false,
      project: { ".harness/config.json": null, ".harness/policy.json": null, ".harness/verify.json": null },
      files: { "AGENTS.md": projectRules },
    });
    register(repo);
    git(repo.root, "checkout", "-q", "-b", "team/ABC-123");
    const init = repo.rawCli("init");
    assert.equal(init.status, 0, init.stderr);
    assert.match(init.stdout, /默认分支命名仅为起始值/);
    assert.match(init.stdout, /项目已有明确命名规范时优先沿用/);
    // init 只提供默认起始配置，由 Agent 在首次提交前将项目规范转换成唯一执行规则。
    const policyFile = join(repo.root, ".harness/policy.json");
    const policy = JSON.parse(readFileSync(policyFile, "utf8"));
    const existingRules = policy.rules.filter((rule) => rule.kind !== "branch-name");
    const branchRule = policy.rules.find((rule) => rule.kind === "branch-name");
    assert.ok(branchRule);
    assert.ok(existingRules.some((rule) => rule.kind === "commit-message"), "保留生成的提交规范");
    const presets = [...policy.presets];
    policy.disabled = ["main-worktree-commit"];
    branchRule.pattern = "^team/ABC-[0-9]+$";
    branchRule.example = "team/ABC-123";
    branchRule.fix = "使用 team/ABC-<工单号> 格式，例如 team/ABC-123";
    write(repo.root, ".harness/policy.json", `${JSON.stringify(policy, null, 2)}\n`);
    git(repo.root, "add", "-A");
    const onboard = sh(repo.root, "git", ["commit", "-q", "-m", "chore(harness): 接入门禁\n\n- 将项目已有命名规范写入 policy\n- 保留起始提交规范与预设"], repo.env);
    assert.equal(onboard.status, 0, onboard.stderr);
    git(repo.root, "checkout", "-q", "main");
    git(repo.root, "merge", "-q", "--ff-only", "team/ABC-123");
    const accepted = hookCommit(repo, "team/ABC-456");
    assert.equal(accepted.status, 0, accepted.stderr);
    git(repo.root, "checkout", "-q", "main");
    const repeated = repo.rawCli("init");
    assert.equal(repeated.status, 0, repeated.stderr);
    const after = JSON.parse(readFileSync(policyFile, "utf8"));
    assert.deepEqual(after.presets, presets);
    assert.deepEqual(after.rules.filter((rule) => rule.kind !== "branch-name"), existingRules);
    assert.equal(after.rules.find((rule) => rule.kind === "branch-name").pattern, "^team/ABC-[0-9]+$");
    assert.ok(readFileSync(join(repo.root, "AGENTS.md"), "utf8").startsWith(`${projectRules}\n`), "项目原有规范保留在托管块外");
    const refused = hookCommit(repo, "feature/default");
    assertDenied(refused);
    assert.match(refused.stderr, /team\/ABC-/);
  });
  test("真实提交在合法任务分支通过，在非法分支拒绝", () => {
    const good = setup();
    const accepted = hookCommit(good, "feature/add-login");
    assert.equal(accepted.status, 0, accepted.stderr);
    const bad = setup();
    const before = git(bad.root, "rev-parse", "HEAD");
    const refused = hookCommit(bad, "task/bad-name");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /branch-name|bad_branch_name/);
    assert.match(refused.stderr, /task\/bad-name/);
    assert.equal(git(bad.root, "rev-parse", "HEAD"), before, "拒绝时没有产生提交");
  });
  test("Codex PreToolUse 在创建 worktree 和分支前拒绝，并给出正确名称示例", () => {
    const repo = setup();
    const name = "codex/alert-center-polish";
    const denied = codexShell(repo, `git worktree add -b ${name} ../alert-center main`);
    assert.equal(denied.hookEventName, "PreToolUse");
    assert.equal(denied.permissionDecision, "deny");
    for (const text of [name, RULE.reason, RULE.fix, RULE.example, RULE.id]) {
      assert.ok(denied.permissionDecisionReason.includes(text), text);
    }
    assert.equal(existsSync(join(repo.root, "..", "alert-center")), false);
    assert.equal(git(repo.root, "branch", "--list", name), "");
    assert.equal(codexShell(repo, "git worktree add -b fix/alert-center-polish ../alert-center main").permissionDecision, "allow");
    git(repo.root, "worktree", "add", "-b", "fix/alert-center-polish", "../alert-center", "main");
    assert.equal(git(join(repo.root, "..", "alert-center"), "branch", "--show-current", repo.env), "fix/alert-center-polish");
  });
  test("创建时采用主分支上的自定义规则，同一规则可以关闭", () => {
    const rule = { ...RULE, pattern: "^team/ABC-[0-9]+$", example: "team/ABC-123", fix: "使用项目工单前缀" };
    const repo = setup({ rule });
    git(repo.root, "checkout", "-qb", "team/ABC-1");
    commit(repo.root, "test: 写入任务分支自己的 policy", {
      ".harness/policy.json": JSON.stringify({ rules: [RULE] }),
    });
    const denied = codexShell(repo, "git checkout -b feature/login");
    assert.equal(denied.permissionDecision, "deny");
    assert.match(denied.permissionDecisionReason, /team\/ABC-123/);
    assert.equal(codexShell(repo, "git switch --create=team/ABC-2").permissionDecision, "allow");
    const disabled = setup({ rule, disabled: [rule.id] });
    assert.equal(codexShell(disabled, "git worktree add -b codex/disabled ../disabled main").permissionDecision, "allow");
  });
  test("只按当前项目的 policy 检查本仓库及其 Linked Worktree 中的创建命令", () => {
    const repo = setup();
    const other = makeRepo({ install: false });
    register(other);
    git(repo.root, "worktree", "add", "-b", "fix/linked", "../linked tree", "main");
    const linked = join(repo.root, "..", "linked tree");
    const create = "worktree add -b codex/followup ../followup main";
    for (const [command, workdir] of [
      [`cd "${linked}" && git ${create}`],
      [`git -C "${linked}" ${create}`],
      [`git ${create}`, linked],
    ]) {
      assert.equal(codexShell(repo, command, { workdir }).permissionDecision, "deny", command);
    }
    for (const [command, workdir] of [
      [`cd "${other.root}" && git ${create}`],
      [`git -C "${other.root}" ${create}`],
      [`git ${create}`, other.root],
      [`cd "$TARGET" && git ${create}`],
      [`git -C missing -C .. ${create}`],
      [`git ${create}`, join(repo.root, "missing")],
    ]) {
      assert.equal(codexShell(repo, command, { workdir }).permissionDecision, "allow", command);
    }
  });
  test("git -C 和 cd -P 按实际目录识别仓库，不将符号链接和上级目录按字面抵消", () => {
    const repo = setup();
    const other = makeRepo({ install: false });
    register(other);
    const subdir = join(other.root, "nested");
    mkdirSync(subdir);
    symlinkSync(subdir, join(repo.root, "foreign"), "dir");
    for (const prefix of ["-C foreign/..", "-C foreign -C .."]) {
      assert.equal(git(repo.root, ...prefix.split(" "), "rev-parse", "--show-toplevel"), git(other.root, "rev-parse", "--show-toplevel"));
      const command = `git ${prefix} worktree add -b codex/foreign ../foreign-worktree main`;
      assert.equal(codexShell(repo, command).permissionDecision, "allow", command);
    }
    const probe = sh(repo.root, "sh", ["-c", "cd -P foreign/.. && git rev-parse --show-toplevel"], repo.env);
    assert.equal(probe.status, 0, probe.stderr);
    assert.equal(probe.stdout.trim(), git(other.root, "rev-parse", "--show-toplevel"));
    assert.equal(codexShell(repo, "cd -P foreign/.. && git switch -c codex/foreign").permissionDecision, "allow");
  });
});
