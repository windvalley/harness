import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { BRANCH, SESSION, agentCommit, bashCall, ledger, linkedTask, setup, stop, toolCall, writeCall } from "./stop-shared.mjs";
import { APPROVE, CONFIG, commit, commitWith, fakeReviewer, git, write, writeReview } from "./helpers.mjs";

describe("收尾检查", () => {
  test("会话推进过的任务没交付就结束时被拦下，按缺的步骤给出下一条命令，合并后放行", () => {
    const repo = setup();
    const dir = linkedTask(repo);
    agentCommit(repo, dir, { "src/a.js": "export const a = 1;\n" });

    const first = stop(repo);
    assert.equal(first?.decision, "block", "实现提交后就结束，被拦下");
    assert.match(first.reason, /task\/a：还差 缺验证证据、缺独立评审；下一步 harness verify --branch task\/a/);
    assert.match(first.reason, /轮次长短、耗时与上下文大小都不是停下的理由/);
    assert.match(first.reason, /harness escalate open/);
    assert.match(first.reason, /core\.md/);
    assert.match(first.reason, /escalate\.triggers/);
    assert.doesNotMatch(first.reason, /缺权限、需要用户拍板/);

    toolCall(repo, bashCall(`.harness/bin/harness verify --branch ${BRANCH}`));
    assert.equal(repo.cli("verify", "--branch", BRANCH).status, 0);
    const second = stop(repo, { active: true });
    assert.equal(second?.decision, "block", "有进展但还没评审，继续拦");
    assert.match(second.reason, /下一步 harness review --branch task\/a/);

    writeReview(repo, git(repo.root, "rev-parse", BRANCH), "approve");
    const third = stop(repo, { active: true });
    assert.equal(third?.decision, "block", "门禁齐备但没合并");
    assert.match(third.reason, /门禁已经齐备，还没有合并；下一步 harness merge --branch task\/a/);

    assert.equal(repo.cli("merge", "--branch", BRANCH).status, 0);
    assert.equal(stop(repo, { active: true }), null, "合并后放行");
  });
  test("开启合并后推送的项目，收尾提示写明推送目标已属授权，不需要另行请示", () => {
    const repo = setup({ project: { ".harness/config.json": { ...CONFIG, delivery: { mode: "local", remote: "origin", push: true } } } });
    const dir = linkedTask(repo);
    agentCommit(repo, dir, { "src/a.js": "export const a = 1;\n" });
    toolCall(repo, bashCall(`.harness/bin/harness verify --branch ${BRANCH}`));
    assert.equal(repo.cli("verify", "--branch", BRANCH).status, 0);
    writeReview(repo, git(repo.root, "rev-parse", BRANCH), "approve");
    const owed = stop(repo, { active: true });
    assert.equal(owed?.decision, "block", "门禁齐备但没合并");
    assert.match(owed.reason, /下一步 harness merge --branch task\/a/);
    assert.match(owed.reason, /合并后会推送到 origin\/main/);
    assert.match(owed.reason, /属于已确认的交付授权，不需要另行请示/);
  });
  test("分支上有不符合规范的提交信息时拦下，下一步先改写提交信息", () => {
    const repo = setup();
    const dir = linkedTask(repo);
    agentCommit(repo, dir, { "src/a.js": "export const a = 1;\n" });
    // 绕过钩子留下的坏提交（例如钩子没装时提交的），只能在交付前发现。
    commitWith(dir, repo.env, "update code", { "src/b.js": "export const b = 2;\n" });
    const owed = stop(repo);
    assert.equal(owed?.decision, "block", "提交信息不合规是 Agent 自己能修的，不放行");
    assert.match(owed.reason, /还差 提交信息不符合规范/);
    assert.match(owed.reason, /下一步 在任务分支改写不符合规范的提交信息/);
  });
  test("证据与评审齐备但分支命名不合规时仍拦下，提示改名后核对清单与复用证据", () => {
    const repo = setup({ project: { ".harness/policy.json": {
      version: 1,
      presets: ["secrets", "git-safety", "gate-self"],
      disabled: [],
      rules: [{
        id: "branch-name",
        kind: "branch-name",
        pattern: "^(feature|fix|docs|refactor|test|chore)/[a-z0-9]+(?:-[a-z0-9]+)*$",
        reason: "任务分支名称必须符合项目分支规范",
        fix: "使用类型前缀和小写 kebab-case 任务描述",
      }],
    } } });
    const dir = linkedTask(repo);
    toolCall(repo, writeCall(join(dir, "src/a.js")));
    // 模拟钩子被绕过留下的非法命名分支，验证与评审按内容运行，交付前仍需修正名称。
    const head = commitWith(dir, repo.env, "feat(demo): 调整示例\n\n- 增加示例文件\n- 补充对应说明", { "src/a.js": "export const a = 1;\n" });
    assert.equal(repo.cli("verify", "--branch", BRANCH).status, 0);
    writeReview(repo, head, "approve");
    const status = repo.cli("status", "--branch", BRANCH);
    assert.match(status.stdout, /\[ok\] evidence:/);
    assert.match(status.stdout, /\[ok\] review:/);
    assert.match(status.stdout, /还差 1 步：分支名称不符合规范/, "只剩分支命名阻塞");

    const owed = stop(repo);
    assert.equal(owed?.decision, "block", "命名不合规是 Agent 可继续处理的步骤");
    assert.match(owed.reason, /下一步 按 \.harness\/policy\.json.*修正任务分支名称/);
    assert.match(owed.reason, /核对验收清单路径/);
    assert.match(owed.reason, /harness status --branch/);
    assert.match(owed.reason, /证据.*有效.*复用/);
    assert.doesNotMatch(owed.reason, /下一步 harness verify|下一步 harness review/);
  });
});
