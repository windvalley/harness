import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { BRANCH, SESSION, agentCommit, bashCall, ledger, linkedTask, setup, stop, toolCall, writeCall } from "./stop-shared.mjs";
import { APPROVE, CONFIG, commit, commitWith, fakeReviewer, git, write, writeReview } from "./helpers.mjs";

describe("收尾检查", () => {
  test("任务分支里的提交信息规则不能用时拦下，下一步先修正规则", () => {
    const repo = setup();
    const dir = linkedTask(repo);
    agentCommit(repo, dir, { "src/a.js": "export const a = 1;\n" });
    // 夹具的 config.json 还留着旧字段，规则改成结构化后两处并存。
    const policy = JSON.parse(readFileSync(join(dir, ".harness/policy.json"), "utf8"));
    policy.rules = policy.rules.map((rule) => (rule.kind === "commit-message" ? { ...rule, lang: "zh" } : rule));
    commitWith(dir, repo.env, "chore(policy): 提交信息改用中文\n\n- 规则改成结构化字段", { ".harness/policy.json": `${JSON.stringify(policy, null, 2)}\n` });
    const owed = stop(repo);
    assert.equal(owed?.decision, "block", "规则是本分支改坏的，Agent 自己能修");
    assert.match(owed.reason, /本分支的提交信息规则有误/);
    assert.match(owed.reason, /下一步 修正 \.harness\/policy\.json 的 commit-message 规则/);
  });
  test("stop.idleBlocks 为 1 时与旧版一致：同一状态只拦一次，账本记一次未上报的结束，status 与 merge 都会提示", () => {
    const repo = setup({ project: { ".harness/config.json": { ...CONFIG, stop: { idleBlocks: 1 } } } });
    const dir = linkedTask(repo);
    const head = agentCommit(repo, dir, { "src/a.js": "export const a = 1;\n" });
    assert.equal(stop(repo)?.decision, "block");
    const released = stop(repo, { active: true });
    assert.equal(released?.decision, undefined, "同一状态只拦一次");
    assert.match(released.systemMessage, /task\/a/);
    const unresolved = ledger(repo).filter((event) => event.event === "stop.unresolved");
    assert.equal(unresolved.length, 1);
    assert.equal(unresolved[0].branch, BRANCH);
    assert.equal(unresolved[0].head, head);
    assert.equal(unresolved[0].blocks, 1);
    assert.equal(stop(repo, { active: true }), null, "放行通知只在第一次放行时给出");
    assert.equal(ledger(repo).filter((event) => event.event === "stop.unresolved").length, 1, "同一状态不重复记账");

    const status = repo.cli("status", "--branch", BRANCH);
    assert.match(status.stdout, /\[!!\] stop: 有会话在 .+ 没有上报阻塞就结束了（当时还差 缺验证证据、缺独立评审）/);

    fakeReviewer(repo, APPROVE);
    assert.equal(repo.cli("verify", "--branch", BRANCH).status, 0);
    assert.equal(repo.cli("review", "--branch", BRANCH).status, 0);
    const merged = repo.cli("merge", "--branch", BRANCH);
    assert.equal(merged.status, 0, merged.stderr);
    assert.match(merged.stderr, /没有上报阻塞就结束了/);
  });
  test("未配置时同一状态最多拦 3 次，之后放行并通知用户分支、欠项、拦截次数与恢复方式", () => {
    const repo = setup();
    const dir = linkedTask(repo);
    const head = agentCommit(repo, dir, { "src/a.js": "export const a = 1;\n" });
    assert.equal(stop(repo)?.decision, "block");
    assert.equal(stop(repo, { active: true })?.decision, "block", "第 2 次仍拦");
    assert.equal(stop(repo, { active: true })?.decision, "block", "第 3 次仍拦");
    assert.equal(ledger(repo).filter((event) => event.event === "stop.unresolved").length, 0, "拦截期间不记未上报的结束");
    const released = stop(repo, { active: true });
    assert.equal(released?.decision, undefined, "第 4 次放行");
    assert.match(released.systemMessage, /^\[harness\] /);
    assert.match(released.systemMessage, /task\/a/);
    assert.match(released.systemMessage, /缺验证证据、缺独立评审/);
    assert.match(released.systemMessage, /连续拦截 3 次/);
    assert.match(released.systemMessage, /发送“继续”/);
    assert.doesNotMatch(released.systemMessage, /配置无效/);
    const unresolved = ledger(repo).filter((event) => event.event === "stop.unresolved");
    assert.equal(unresolved.length, 1);
    assert.equal(unresolved[0].head, head);
    assert.equal(unresolved[0].blocks, 3);
  });
});
