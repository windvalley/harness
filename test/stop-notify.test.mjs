import { strict as assert } from "node:assert";
import { join } from "node:path";
import { test } from "node:test";
import { afterStop } from "../src/stop/stop.mjs";
import { CONFIG, PACKAGE_ROOT, git, sh, write, writeReview } from "./helpers.mjs";
import { captureNotifications } from "./notify-shared.mjs";
import { BRANCH, SESSION, agentCommit, hook, linkedTask, setup, stop, toolCall, writeCall } from "./stop-shared.mjs";

function outcome(repo, cwd = repo.root, session = SESSION) {
  const script = `
    import { stopCheck } from ${JSON.stringify(join(PACKAGE_ROOT, "src/stop/stop.mjs"))};
    console.log(JSON.stringify(stopCheck({ cwd: process.argv[1], session: process.argv[2], client: "claude" })));
  `;
  const result = sh(repo.root, process.execPath, ["--input-type=module", "-e", script, cwd, session], repo.env);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function escalate(repo, branch) {
  const result = sh(repo.root, join(repo.root, ".harness/bin/harness"), ["escalate", "open"], repo.env, JSON.stringify({
    situation: "示例私有上报详情", attempted: "检查安装", blocker: "无法启动",
    options: [{ id: "a", summary: "等恢复" }, { id: "b", summary: "修复工具" }], defaultAction: "a", context: { branch },
  }));
  assert.equal(result.status, 0, result.stderr);
}

test("afterStop 只对带提示的放行发送通知", async () => {
  const repo = setup();
  const requests = captureNotifications(repo);
  let attempts = 0;
  const options = { cwd: repo.root, session: SESSION, env: repo.env, fetchImpl: async () => { attempts++; } };
  await afterStop({ decision: "block", notice: "待人工", human: [{ branch: BRANCH, text: "等待确认" }] }, options);
  await afterStop({ decision: "allow", human: [{ branch: BRANCH, text: "等待确认" }] }, options);
  assert.equal(attempts, 0);
  assert.deepEqual(requests(), []);
  assert.equal(stop(repo), null, "未推进过任务的会话静默放行");
  assert.deepEqual(requests(), []);
});

test("方案未授权时 Stop 一次通知，Linked Worktree 仍使用主 Worktree 的项目名", () => {
  const config = { ...CONFIG, intent: { ...CONFIG.intent, plan: { maxLines: 5 } } };
  const policy = { version: 1, presets: ["secrets", "git-safety", "gate-self", "plan-first"], disabled: [], rules: [] };
  const repo = setup({ project: { ".harness/config.json": config, ".harness/policy.json": policy } });
  const requests = captureNotifications(repo);
  const branch = "feat/login";
  const dir = linkedTask(repo, branch);
  agentCommit(repo, dir, {
    "docs/changes/login/plan.md": "# 实施方案\n",
    "docs/changes/login/contract.md": "## 目标与主要方案\n\n- 登录成功后进入首页\n",
    ".harness/acceptance/feat-login.md": "- 登录成功后进入首页\n",
  }, "docs(login): 交付方案\n\n- 验收清单\n- 实施方案");
  const stopped = hook(repo, "claude", ["--event", "stop"], { session_id: SESSION, cwd: dir, hook_event_name: "Stop" });
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.match(JSON.parse(stopped.stdout).systemMessage, /方案已交，等你同意实施/);
  assert.equal(requests().length, 1);
  const [notice] = requests();
  assert.equal(notice.kind, "waiting");
  assert.equal(notice.project, "repo");
  assert.equal(notice.client, "claude");
  assert.equal(notice.branch, branch);
  assert.equal(notice.session, SESSION);
  assert.match(notice.text, /方案已交，等你同意实施/);
  assert.doesNotMatch(notice.text, /恢复：回到该项目会话发送「继续」/);
  assert.doesNotMatch(notice.text, /登录成功后进入首页|contract\.md/);
  assert.deepEqual(outcome(repo, dir).human, [{ branch, text: "方案已交，等你同意实施" }]);
  assert.equal(stop(repo), null);
  assert.equal(requests().length, 1);
});

test("门禁待确认和有效上报合成一条通知，重复 Stop 不再发送", () => {
  const repo = setup();
  const requests = captureNotifications(repo);
  const dir = linkedTask(repo);
  agentCommit(repo, dir, {
    ".harness/policy.json": JSON.stringify({ version: 1, presets: ["secrets"], disabled: [], rules: [] }),
    "src/a.js": "a\n",
  });
  assert.equal(repo.cli("verify", "--branch", BRANCH).status, 0);
  writeReview(repo, git(repo.root, "rev-parse", BRANCH), "approve");
  const branch = "task/b";
  agentCommit(repo, linkedTask(repo, branch), { "src/b.js": "b\n" });
  escalate(repo, branch);
  const stopped = stop(repo);
  assert.match(stopped.systemMessage, /门禁改动待确认/);
  assert.match(stopped.systemMessage, /已上报阻塞，等待人工答复/);
  assert.equal(requests().length, 1);
  const [notice] = requests();
  assert.equal(notice.kind, "waiting");
  assert.equal(notice.branch, "task/a、task/b");
  assert.match(notice.text, /task\/a：.*门禁改动待确认/);
  assert.match(notice.text, /task\/b：已上报阻塞，等待人工答复/);
  assert.doesNotMatch(notice.text, /示例私有上报详情/);
  const checked = outcome(repo);
  assert.equal(checked.decision, "allow");
  assert.equal(checked.owed.length, 0);
  assert.deepEqual(checked.human.map(({ branch }) => branch), [BRANCH, branch]);
  assert.equal(stop(repo), null);
  assert.equal(requests().length, 1);
});

test("反复拦截后放行只发一条包含欠项与人工事项的通知，发送失败仍按原结果放行", () => {
  const repo = setup({ project: { ".harness/config.json": { ...CONFIG, stop: { idleBlocks: 1 } } } });
  const requests = captureNotifications(repo);
  repo.env.HARNESS_TEST_NOTIFY_FAIL = "1";
  for (const branch of [BRANCH, "task/b", "task/c"]) {
    agentCommit(repo, linkedTask(repo, branch), { [`src/${branch.at(-1)}.js`]: "private source\n" });
  }
  escalate(repo, "task/c");
  assert.equal(stop(repo).decision, "block");
  assert.deepEqual(requests(), []);
  const released = hook(repo, "claude", ["--event", "stop"], { session_id: SESSION, cwd: repo.root, stop_hook_active: true });
  assert.equal(released.status, 0, released.stderr);
  const output = JSON.parse(released.stdout);
  assert.equal(output.decision, undefined);
  assert.match(output.systemMessage, /连续拦截 1 次/);
  assert.match(released.stderr, /通知未发送/);
  assert.doesNotMatch(released.stderr, /fake-webhook-secret/);
  assert.equal(requests().length, 1);
  const [notice] = requests();
  assert.equal(notice.kind, "stalled");
  assert.match(notice.text, /会话被反复拦回后放行/);
  assert.match(notice.text, /task\/a：还差 缺验证证据、缺独立评审/);
  assert.match(notice.text, /task\/b：还差 缺验证证据、缺独立评审/);
  assert.match(notice.text, /task\/c：已上报阻塞，等待人工答复/);
  assert.doesNotMatch(notice.text, /private source/);
  assert.equal(stop(repo, { active: true }), null);
  assert.equal(requests().length, 1);
});


test("未提交改动导致反复拦截时外发摘要不含文件名或文件内容", () => {
  const repo = setup({ project: { ".harness/config.json": { ...CONFIG, stop: { idleBlocks: 1 } } } });
  const requests = captureNotifications(repo);
  const dir = linkedTask(repo);
  const path = "src/private-notice-sample.js";
  toolCall(repo, writeCall(join(dir, path), "private notice contents"));
  write(dir, path, "private notice contents");
  const first = stop(repo);
  assert.equal(first.decision, "block");
  assert.match(first.reason, /private-notice-sample/);
  assert.match(stop(repo, { active: true }).systemMessage, /连续拦截 1 次/);
  assert.equal(requests().length, 1);
  assert.match(requests()[0].text, /任务 Worktree 里有 1 个文件没有提交/);
  assert.doesNotMatch(requests()[0].text, /private-notice-sample|private notice contents/);
});
