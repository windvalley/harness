import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { BRANCH, agentCommit, bashCall, hook, linkedTask, setup, stop, toolCall, writeCall } from "./stop-shared.mjs";
import { CONFIG, commit, commitWith, git, sh, write, writeReview } from "./helpers.mjs";

describe("收尾检查", () => {
  test("合并后分支与 Worktree 被删除，未登记的合并后验收仍然拦住收尾，登记后放行", () => {
    const verify = {
      version: 1,
      docOnly: { match: ["docs/**", "**/*.md"], exclude: [] },
      checks: [
        { id: "unit", tier: "gate", when: ["src/**"], cmd: ["node", "-e", "process.exit(0)"] },
        { id: "integrated", tier: "extended", phase: "post-merge", when: ["src/**"], reason: "需要主 Worktree 集成状态", howToVerify: "运行主 Worktree 冒烟测试" },
      ],
      fullSuiteTriggers: { paths: [] },
    };
    const repo = setup({ project: { ".harness/verify.json": verify } });
    const dir = linkedTask(repo);
    agentCommit(repo, dir, { "src/a.js": "export const a = 1;\n" });
    assert.equal(repo.cli("verify", "--branch", BRANCH).status, 0);
    writeReview(repo, git(repo.root, "rev-parse", BRANCH), "approve");
    assert.equal(repo.cli("merge", "--branch", BRANCH).status, 0);
    git(repo.root, "worktree", "remove", "--force", dir);
    git(repo.root, "branch", "-D", BRANCH);

    const pending = stop(repo, { active: true });
    assert.equal(pending?.decision, "block");
    assert.match(pending.reason, /合并后验收待完成：integrated/);

    const report = join(repo.root, "..", "integrated.md");
    writeFileSync(report, "integrated passed\n");
    const attested = repo.cli("attest", "--branch", BRANCH, "--check", "integrated", "--command", "run integrated", "--report", report);
    assert.equal(attested.status, 0, attested.stderr);
    assert.equal(stop(repo, { active: true }), null);
  });
  test("删除分支并轮换密钥后，仍可为验签失败的合并后义务上报并放行收尾", () => {
    const verify = {
      version: 1,
      docOnly: { match: ["docs/**", "**/*.md"], exclude: [] },
      checks: [
        { id: "unit", tier: "gate", when: ["src/**"], cmd: ["node", "-e", "process.exit(0)"] },
        { id: "integrated", tier: "extended", phase: "post-merge", when: ["src/**"], reason: "需要集成状态", howToVerify: "运行集成验收" },
      ],
      fullSuiteTriggers: { paths: [] },
    };
    const repo = setup({ project: { ".harness/verify.json": verify } });
    const dir = linkedTask(repo);
    agentCommit(repo, dir, { "src/a.js": "a\n" });
    assert.equal(repo.cli("verify", "--branch", BRANCH).status, 0);
    writeReview(repo, git(repo.root, "rev-parse", BRANCH), "approve");
    assert.equal(repo.cli("merge", "--branch", BRANCH).status, 0);
    commit(repo.root, "docs(demo): 补充主分支说明\n\n- 推进主分支版本", { "docs/main.md": "主分支说明\n" });
    const mainCommit = git(repo.root, "rev-parse", "main");
    git(repo.root, "worktree", "remove", "--force", dir);
    git(repo.root, "branch", "-D", BRANCH);

    const before = repo.cli("status", "--post-merge");
    assert.equal(before.status, 1, before.stdout);
    assert.match(before.stdout, /integrated/);

    assert.equal(repo.cli("key", "rotate", "--yes").status, 0);
    const rotated = repo.cli("status", "--post-merge");
    assert.equal(rotated.status, 1, rotated.stdout);
    assert.match(rotated.stdout, /integrated/);
    assert.match(rotated.stdout, /密钥/);

    const opened = sh(repo.root, join(repo.root, ".harness/bin/harness"), ["escalate", "open"], repo.env, JSON.stringify({
      situation: "集成验收受密钥轮换影响", attempted: "检查集成环境", blocker: "原验收证据失效",
      options: [{ id: "a", summary: "等恢复后重跑" }, { id: "b", summary: "重新登记验收" }], defaultAction: "a",
      context: { branch: BRANCH, head: "伪造值" },
    }));
    assert.equal(opened.status, 0, opened.stderr);
    const record = JSON.parse(opened.stdout);
    assert.equal(record.context.branch, BRANCH);
    assert.equal(record.context.head, mainCommit);
    assert.ok(record.context.obligations.length > 0, JSON.stringify(record.context));
    const waiting = stop(repo, { active: true });
    assert.equal(waiting?.decision, undefined, "可信主分支 SHA 与义务快照相同即可放行");
    assert.match(waiting?.systemMessage ?? "", /已上报合并后验收阻塞，等待人工答复/);
    assert.equal(stop(repo, { active: true }), null);
    assert.equal(repo.cli("status", "--post-merge").status, 1, "上报没有关闭原验收义务");
  });
  test("删除分支后上报绑定验收义务，新增同 SHA 义务会使旧上报过期", () => {
    const verify = {
      version: 1,
      docOnly: { match: ["docs/**", "**/*.md"], exclude: [] },
      checks: [
        { id: "unit", tier: "gate", when: ["src/**"], cmd: ["node", "-e", "process.exit(0)"] },
        { id: "integrated", tier: "extended", phase: "post-merge", when: ["src/**"], reason: "需要集成状态", howToVerify: "运行集成验收" },
      ],
      fullSuiteTriggers: { paths: [] },
    };
    const repo = setup({ project: { ".harness/verify.json": verify } });
    const dir = linkedTask(repo);
    const head = agentCommit(repo, dir, { "src/a.js": "a\n" });
    assert.equal(repo.cli("verify", "--branch", BRANCH).status, 0);
    writeReview(repo, head, "approve");
    assert.equal(repo.cli("merge", "--branch", BRANCH).status, 0);
    git(repo.root, "worktree", "remove", "--force", dir);
    git(repo.root, "branch", "-D", BRANCH);
    const opened = sh(repo.root, join(repo.root, ".harness/bin/harness"), ["escalate", "open"], repo.env, JSON.stringify({
      situation: "集成验收受外部环境阻塞", attempted: "检查集成环境", blocker: "环境不可用",
      options: [{ id: "a", summary: "等恢复" }, { id: "b", summary: "修复环境" }], defaultAction: "a", context: { branch: BRANCH, head: "伪造值" },
    }));
    assert.equal(opened.status, 0, opened.stderr);
    assert.equal(JSON.parse(opened.stdout).context.head, head);
    const waiting = stop(repo);
    assert.equal(waiting?.decision, undefined);
    assert.match(waiting?.systemMessage ?? "", /已上报合并后验收阻塞，等待人工答复/);
    const added = sh(repo.root, process.execPath, ["--input-type=module", "-e", `
      import { writeObligations } from ${JSON.stringify(join(new URL("..", import.meta.url).pathname, "src/verify/obligation.mjs"))};
      writeObligations({ root: process.cwd(), branch: "${BRANCH}", tip: "${head}", items: [{ id: "another", howToVerify: "运行另一项验收", when: ["src/**"] }] });
    `], repo.env);
    assert.equal(added.status, 0, added.stderr);
    assert.equal(stop(repo)?.decision, "block", "义务集变化必须重新上报，不能沿用旧放行");
  });
  test("远程交付下门禁齐备后提示 submit", () => {
    const config = { ...CONFIG, delivery: { mode: "remote", remote: "origin", provider: "github" } };
    const repo = setup({ project: { ".harness/config.json": config } });
    const dir = linkedTask(repo);
    agentCommit(repo, dir, { "src/a.js": "a\n" });
    assert.equal(repo.cli("verify", "--branch", BRANCH).status, 0);
    writeReview(repo, git(repo.root, "rev-parse", BRANCH), "approve");
    const blocked = stop(repo);
    assert.match(blocked?.reason ?? "", /还没有提交 PR\/MR；下一步 harness submit --branch task\/a/);
  });
  test("Codex 用同样的 Stop 协议：输出 decision 与 reason", () => {
    const repo = setup();
    const dir = linkedTask(repo);
    toolCall(repo, { tool_name: "apply_patch", tool_input: { input: `*** Begin Patch\n*** Add File: ${join(dir, "src/a.js")}\n+a\n*** End Patch\n` } }, { client: "codex", session: "codex-1" });
    write(dir, "src/a.js", "a\n");
    const result = stop(repo, { client: "codex", session: "codex-1" });
    assert.equal(result?.decision, "block");
    assert.match(result.reason, /task\/a/);
    assert.equal(stop(repo, { client: "claude", session: "codex-1" }), null, "按客户端区分会话");
  });
  test("收尾检查出错或输入无效时放行并提示，不把会话困住", () => {
    const repo = setup();
    const bad = sh(repo.root, join(repo.root, ".harness/bin/harness"), ["hook", "--client", "claude", "--event", "stop"], repo.env, "not json");
    assert.equal(bad.status, 0);
    assert.match(JSON.parse(bad.stdout).systemMessage, /本次放行/);
    // 本机没装锁定的版本时，拦截一律拒绝，收尾检查只提示不拦。
    const missing = sh(repo.root, join(repo.root, ".harness/bin/harness"), ["hook", "--client", "claude", "--event", "stop"], { ...repo.env, HARNESS_VERSION: "9.9.9" }, "{}");
    assert.equal(missing.status, 0);
    assert.match(missing.stderr, /没有安装门禁锁定的版本/);
    const guard = sh(repo.root, join(repo.root, ".harness/bin/harness"), ["hook", "--client", "claude"], { ...repo.env, HARNESS_VERSION: "9.9.9" }, "{}");
    assert.equal(guard.status, 2);
  });
});
