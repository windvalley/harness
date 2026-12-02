import { describe, test } from "node:test";
import { SECRET_FILE, setup } from "./hooks-shared.mjs";
import { git, sh, write } from "./helpers.mjs";
import { strict as assert } from "node:assert";
import { join } from "node:path";
describe("客户端钩子入口", () => {
  const payload = (command, cwd) => JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd });

  test("claude 入口：拒绝退出码 2，放行退出码 0", () => {
    const repo = setup();
    const deny = sh(repo.root, join(repo.root, ".harness/bin/harness"), ["hook", "--client", "claude"], repo.env, payload("git stash", repo.root));
    assert.equal(deny.status, 2);
    assert.match(deny.stderr, /正确做法/);
    const allow = sh(repo.root, join(repo.root, ".harness/bin/harness"), ["hook", "--client", "claude"], repo.env, payload("git status", repo.root));
    assert.equal(allow.status, 0);
  });

  test("codex 入口：拒绝时输出 permissionDecision", () => {
    const repo = setup();
    const output = sh(repo.root, join(repo.root, ".harness/bin/harness"), ["hook", "--client", "codex"], repo.env, payload("rm -rf build", repo.root));
    const parsed = JSON.parse(output.stdout);
    assert.equal(parsed.hookSpecificOutput.permissionDecision, "deny");
    assert.match(parsed.hookSpecificOutput.permissionDecisionReason, /正确做法/);
  });

  test("dsh 入口：同样载荷也能拒绝", () => {
    const repo = setup();
    const input = JSON.stringify({ name: "bash", arguments: { command: `cat ${SECRET_FILE}` } });
    const output = sh(repo.root, join(repo.root, ".harness/bin/harness"), ["hook", "--client", "dsh"], repo.env, input);
    assert.equal(output.status, 2);
    assert.match(output.stderr, /密钥|已拦截/);
  });

  test("三个客户端对同一操作判定一致", () => {
    const repo = setup();
    const cases = [
      [{ name: "bash", arguments: { command: "git stash" } }, { tool_name: "Bash", tool_input: { command: "git stash" } }],
      [{ name: "bash", arguments: { command: "git status" } }, { tool_name: "Bash", tool_input: { command: "git status" } }],
      [{ name: "write", arguments: { file_path: SECRET_FILE, content: "x" } }, { tool_name: "Write", tool_input: { file_path: SECRET_FILE, content: "x" } }],
    ];
    for (const [dshPayload, claudePayload] of cases) {
      const dshOut = sh(repo.root, join(repo.root, ".harness/bin/harness"), ["hook", "--client", "dsh"], repo.env, JSON.stringify(dshPayload));
      const claudeOut = sh(repo.root, join(repo.root, ".harness/bin/harness"), ["hook", "--client", "claude"], repo.env, JSON.stringify({ ...claudePayload, cwd: repo.root }));
      assert.equal((dshOut.status !== 0) === (claudeOut.status !== 0), true, JSON.stringify(claudePayload));
    }
  });

  test("无效输入按失败处理，不放行", () => {
    const repo = setup();
    const output = sh(repo.root, join(repo.root, ".harness/bin/harness"), ["hook", "--client", "claude"], repo.env, "not json");
    assert.equal(output.status, 2);
  });
});
