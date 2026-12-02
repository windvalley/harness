import { describe, test } from "node:test";
import { BASIC, SECRET_FILE, setup } from "./hooks-shared.mjs";
import { commit, git, sh, write } from "./helpers.mjs";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import { join } from "node:path";
describe("多 Worktree 与已有钩子", () => {
  // 按 settings.json 里登记的命令原样执行一次，等价于 Claude Code 调用钩子。
  function runClaudeSetting(root, env, payload) {
    const settings = JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8"));
    const command = settings.hooks.PreToolUse.at(-1).hooks[0].command;
    return sh(root, "sh", ["-c", command], { ...env, CLAUDE_PROJECT_DIR: root }, JSON.stringify(payload));
  }

  test("新建的 Linked Worktree 不用重新安装就能拦截与校验提交", () => {
    const repo = setup();
    const wt = join(repo.root, "..", "wt");
    git(repo.root, "worktree", "add", "-q", "-b", "task/wt", wt);
    assert.ok(existsSync(join(wt, ".harness/bin/harness")), "入口应随仓库检出");

    const denied = runClaudeSetting(wt, repo.env, { tool_name: "Bash", tool_input: { command: "git stash" }, cwd: wt });
    assert.equal(denied.status, 2, denied.stderr);
    assert.match(denied.stderr, /已拦截/);

    write(wt, SECRET_FILE, "-----BEGIN PRIVATE KEY-----\n");
    git(wt, "add", "-f", SECRET_FILE, repo.env);
    const committed = sh(wt, "git", ["commit", "-q", "-m", BASIC], repo.env);
    assert.notEqual(committed.status, 0, "Linked Worktree 里的提交也要经过 harness");
    assert.match(committed.stderr, /密钥|已拦截/);
  });

  test("已有钩子提前退出时 harness 检查仍会执行", () => {
    const repo = setup({ install: false });
    // 模拟 husky 一类的钩子：没有前端改动就直接 exit 0。
    write(repo.root, ".git/hooks/pre-commit", "#!/bin/sh\nexit 0\n");
    chmodSync(join(repo.root, ".git/hooks/pre-commit"), 0o755);
    assert.equal(repo.rawCli("install").status, 0);
    const hook = readFileSync(join(repo.root, ".git/hooks/pre-commit"), "utf8");
    assert.ok(hook.indexOf("# harness:hook") < hook.indexOf("exit 0"), "harness 块必须排在原有内容之前");

    git(repo.root, "checkout", "-q", "-b", "task/early-exit");
    write(repo.root, SECRET_FILE, "-----BEGIN PRIVATE KEY-----\n");
    git(repo.root, "add", "-f", SECRET_FILE);
    const result = sh(repo.root, "git", ["commit", "-q", "-m", BASIC], repo.env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /密钥|已拦截/);
  });

  test("reference-transaction 原有脚本仍能读到标准输入，主分支仍受保护", () => {
    const repo = setup({ install: false });
    const capture = join(repo.root, "..", "ref-input.log");
    write(repo.root, ".git/hooks/reference-transaction", `#!/bin/sh\ncat >> ${JSON.stringify(capture)}\n`);
    chmodSync(join(repo.root, ".git/hooks/reference-transaction"), 0o755);
    assert.equal(repo.rawCli("install").status, 0);

    git(repo.root, "branch", "side");
    assert.match(readFileSync(capture, "utf8"), /refs\/heads\/side/, "原有脚本应收到完整输入");

    git(repo.root, "checkout", "-q", "side");
    write(repo.root, "a.txt", "a\n");
    git(repo.root, "add", "-A");
    git(repo.root, "commit", "-q", "-m", BASIC);
    const target = git(repo.root, "rev-parse", "side");
    const refused = sh(repo.root, "git", ["update-ref", "refs/heads/main", target], repo.env);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /只允许由 harness merge 更新/);
  });

  test("重复安装替换旧版追加在末尾的钩子块", () => {
    const repo = setup();
    const file = join(repo.root, ".git/hooks/pre-commit");
    // 旧版本把块追加在末尾且没有结束标记。
    writeFileSync(file, "#!/bin/sh\necho original\n# harness:hook pre-commit\nold-command || exit $?\n");
    assert.equal(repo.cli("install").status, 0);
    const text = readFileSync(file, "utf8");
    assert.equal(text.split("# harness:hook pre-commit").length, 2, "只应保留一个块");
    assert.doesNotMatch(text, /old-command/);
    assert.match(text, /echo original/);
  });

  test("项目全局忽略 bin/ 时入口仍能入库", () => {
    // Go 项目常见的 bin/ 忽略规则会连带忽略 .harness/bin/。
    const repo = setup({ install: false, files: { ".gitignore": "bin/\n*.log\n" } });
    assert.equal(repo.rawCli("install").status, 0);
    const ignored = sh(repo.root, "git", ["check-ignore", "-q", ".harness/bin/harness"], repo.env);
    assert.notEqual(ignored.status, 0, "入口不应再被忽略");
    assert.equal(sh(repo.root, "git", ["check-ignore", "-q", "bin/app"], repo.env).status, 0, "项目自己的 bin/ 仍被忽略");
    const text = readFileSync(join(repo.root, ".gitignore"), "utf8");
    assert.match(text, /^!\.harness\/bin\/$/m);
    // 再装一次不重复追加
    assert.equal(repo.rawCli("install").status, 0);
    assert.equal(readFileSync(join(repo.root, ".gitignore"), "utf8"), text);
  });

  test("去掉旧版要求的 .harness/bin/ 忽略规则，入口不再被忽略", () => {
    const repo = setup({ install: false, files: { ".gitignore": "*.log\n.harness/bin/\n" } });
    assert.equal(repo.rawCli("install").status, 0);
    assert.equal(readFileSync(join(repo.root, ".gitignore"), "utf8"), "*.log\n");
    assert.notEqual(sh(repo.root, "git", ["check-ignore", "-q", ".harness/bin/harness"], repo.env).status, 0);
  });

  test("本机没装入口锁定的版本时，提交照常进行，主分支仍受保护", () => {
    const repo = setup();
    // 模拟另一台机器：入口随仓库检出，但版本目录为空。
    const env = { ...repo.env, HARNESS_STORE: join(repo.root, "..", "empty-store") };
    git(repo.root, "checkout", "-q", "-b", "task/no-store", env);
    write(repo.root, "a.txt", "a\n");
    git(repo.root, "add", "-A", env);
    const committed = sh(repo.root, "git", ["commit", "-q", "-m", BASIC], env);
    assert.equal(committed.status, 0, committed.stderr);
    assert.match(committed.stderr, /本机没有安装门禁锁定的版本/);

    const target = git(repo.root, "rev-parse", "HEAD", env);
    git(repo.root, "checkout", "-q", "main", env);
    const refused = sh(repo.root, "git", ["update-ref", "refs/heads/main", target], env);
    assert.notEqual(refused.status, 0, "主分支保护不能因为没装版本而放开");
    assert.match(refused.stderr, /本机没有安装门禁锁定的版本/);
  });

  test("本机没装入口锁定的版本时，实时拦截一律拒绝，不能静默放行", () => {
    const repo = setup();
    const env = { ...repo.env, HARNESS_STORE: join(repo.root, "..", "empty-store") };
    const shim = join(repo.root, ".harness/bin/harness");
    const payload = JSON.stringify({ tool_name: "Bash", tool_input: { command: "cat .env" }, cwd: repo.root });

    // Claude Code 只有退出码 2 才拦截，其他非零退出码按非阻塞错误继续执行。
    const claude = sh(repo.root, shim, ["hook", "--client", "claude"], env, payload);
    assert.equal(claude.status, 2, claude.stderr);
    assert.match(claude.stderr, /本机没有安装门禁锁定的版本/);

    // Codex 读标准输出里的 permissionDecision。
    const codex = sh(repo.root, shim, ["hook", "--client", "codex"], env, payload);
    assert.equal(codex.status, 0, codex.stderr);
    const decision = JSON.parse(codex.stdout).hookSpecificOutput;
    assert.equal(decision.permissionDecision, "deny");
    assert.match(decision.permissionDecisionReason, /本机没有安装门禁锁定的版本/);
  });

  test("没有接入 harness 的仓库共用这些钩子时不受影响", () => {
    const repo = setup();
    const plain = join(repo.root, "..", "plain");
    mkdirSync(plain);
    git(plain, "init", "-q", "-b", "main", {});
    git(plain, "config", "user.name", "t", {});
    git(plain, "config", "user.email", "t@e", {});
    for (const name of ["pre-commit", "commit-msg", "reference-transaction"]) {
      writeFileSync(join(plain, ".git/hooks", name), readFileSync(join(repo.root, ".git/hooks", name), "utf8"));
      chmodSync(join(plain, ".git/hooks", name), 0o755);
    }
    write(plain, "a.txt", "a\n");
    git(plain, "add", "-A", {});
    const result = sh(plain, "git", ["commit", "-q", "-m", "anything"], {});
    assert.equal(result.status, 0, result.stderr);
  });

  test("golden --worktree 按工作区里的配置重放，用于验证任务分支改过的规则", () => {
    const repo = setup();
    const policy = JSON.parse(readFileSync(join(repo.root, ".harness/policy.json"), "utf8"));
    policy.disabled = [...(policy.disabled ?? []), "shell-recursive-delete"];
    writeFileSync(join(repo.root, ".harness/policy.json"), `${JSON.stringify(policy, null, 2)}\n`);
    assert.equal(repo.cli("golden").status, 0, "默认按主分支配置，未提交的改动不生效");
    const worktree = repo.cli("golden", "--worktree");
    assert.notEqual(worktree.status, 0);
    assert.match(worktree.stdout, /FAIL g04/);
  });
});
