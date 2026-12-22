import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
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

const PLAN_ASK = {
  recap: "方案已写入任务分支",
  ask: "是否按此方案开始实施？",
  actions: [{ label: "开始实施" }, { label: "暂不实施" }],
  blocked: true,
};

function wrapUpShown(repo, input = PLAN_ASK, id = "shown-plan") {
  return hook(repo, "claude", ["--event", "post-tool-use"], {
    session_id: SESSION,
    cwd: repo.root,
    hook_event_name: "PostToolUse",
    tool_name: "mcp__ccd_turn__wrap_up",
    tool_input: input,
    tool_use_id: id,
    tool_response: [{ type: "text", text: "Shown in the next-step box." }],
  });
}

function planProject(overrides = {}) {
  const config = { ...CONFIG, intent: { ...CONFIG.intent, plan: { maxLines: 5 } }, ...overrides };
  const policy = { version: 1, presets: ["secrets", "git-safety", "gate-self", "plan-first"], disabled: [], rules: [] };
  return setup({ project: { ".harness/config.json": config, ".harness/policy.json": policy } });
}

function planCommit(repo, branch, name) {
  const dir = linkedTask(repo, branch);
  agentCommit(repo, dir, {
    [`docs/changes/${name}/plan.md`]: "# 实施方案\n",
    [`docs/changes/${name}/contract.md`]: "## 目标与主要方案\n\n- 交付结果符合预期\n",
    [`.harness/acceptance/feat-${name}.md`]: "- 交付结果符合预期\n",
  }, `docs(${name}): 交付方案\n\n- 验收清单\n- 实施方案`);
  return dir;
}

function sessionFile(repo) {
  const key = createHash("sha256").update(`claude:${SESSION}`).digest("hex").slice(0, 32);
  return join(repo.env.HARNESS_DATA_DIR, "sessions", `${key}.json`);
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

test("wrap_up 展示的方案提问与随后 Stop 待授权只通知一次，重复 Stop 不再提示", () => {
  const repo = planProject();
  const requests = captureNotifications(repo);
  planCommit(repo, "feat/login", "login");

  const shown = wrapUpShown(repo);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(shown.stdout, "");
  assert.equal(requests().length, 1);
  const [question] = requests();
  assert.equal(question.kind, "question");
  assert.equal(question.branch, "feat/login", "提问通知按会话经手的任务分支显示，而不是主工作区的 main");
  assert.match(question.text, /是否按此方案开始实施？/);
  assert.match(question.text, /开始实施 \/ 暂不实施/);
  assert.match(question.text, /feat\/login：方案已交，等你同意实施/, "提问通知同时列出当时尚未提示的待人工事项");

  const stopped = hook(repo, "claude", ["--event", "stop"], { session_id: SESSION, cwd: repo.root, hook_event_name: "Stop" });
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.equal(stopped.stdout.trim(), "", "同一事项已由提问通知提醒，不再输出收尾提示");
  assert.equal(requests().length, 1, "Stop 不再发送第二条 waiting 通知");
  assert.equal(stop(repo), null);
  assert.equal(requests().length, 1);
});

test("wrap_up 提问通知合并当时的待人工事项，之后新出现的分支仍通知", () => {
  const repo = planProject();
  const requests = captureNotifications(repo);
  planCommit(repo, "feat/login", "login");
  assert.equal(wrapUpShown(repo).status, 0);
  assert.match(requests()[0].text, /feat\/login：方案已交，等你同意实施/);

  planCommit(repo, "feat/signup", "signup");
  const stopped = stop(repo);
  assert.match(stopped?.systemMessage ?? "", /feat\/signup：方案已交，等你同意实施/);
  assert.doesNotMatch(stopped?.systemMessage ?? "", /feat\/login/);
  assert.equal(requests().length, 2);
  const waiting = requests()[1];
  assert.equal(waiting.kind, "waiting");
  assert.equal(waiting.branch, "feat/signup");
  assert.match(waiting.text, /feat\/signup：方案已交，等你同意实施/);
  assert.doesNotMatch(waiting.text, /feat\/login/);
});

test("wrap_up 提问时尚未出现的待人工事项仍由后续 Stop 通知", () => {
  const repo = planProject();
  const requests = captureNotifications(repo);
  assert.equal(wrapUpShown(repo, {
    recap: "",
    ask: "是否先确认方向？",
    actions: [{ label: "确认" }],
    blocked: true,
  }, "shown-before-plan").status, 0);
  assert.equal(requests().length, 1);

  planCommit(repo, "feat/login", "login");
  const stopped = stop(repo);
  assert.match(stopped?.systemMessage ?? "", /feat\/login：方案已交/);
  assert.equal(requests().length, 2);
  assert.equal(requests()[1].kind, "waiting");
  assert.equal(requests()[1].branch, "feat/login");
  const state = JSON.parse(readFileSync(sessionFile(repo), "utf8"));
  assert.equal(state.pendingQuestion, undefined);
});

test("wrap_up 提问与待授权事项无关时，同一条提问通知包含待人工事项，Stop 不再重复通知", () => {
  const repo = planProject();
  const requests = captureNotifications(repo);
  planCommit(repo, "feat/login", "login");
  const shown = wrapUpShown(repo, {
    recap: "准备整理其他内容",
    ask: "是否先清理临时目录？",
    actions: [{ label: "清理" }, { label: "暂不" }],
    blocked: true,
  }, "shown-unrelated");
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(requests().length, 1);
  const [notice] = requests();
  assert.equal(notice.kind, "question");
  assert.equal(notice.branch, "feat/login");
  assert.match(notice.text, /是否先清理临时目录？/);
  assert.match(notice.text, /feat\/login：方案已交，等你同意实施/);
  assert.equal(stop(repo), null, "待人工事项已经随提问通知展示，Stop 不再重复");
  assert.equal(requests().length, 1);
});

test("通知关闭或发送失败时，wrap_up 不把待人工事项记为已提示，Stop 仍输出提示", () => {
  const repo = planProject();
  const requests = captureNotifications(repo);
  planCommit(repo, "feat/login", "login");
  repo.env.HARNESS_NOTIFY = "off";
  const shown = wrapUpShown(repo, {
    recap: "",
    ask: "是否按此方案开始实施？",
    actions: [{ label: "开始实施" }],
    blocked: true,
  }, "shown-notify-off");
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(requests().length, 0);
  let state = JSON.parse(readFileSync(sessionFile(repo), "utf8"));
  assert.equal(state.notifiedHuman, undefined);
  assert.equal(state.questionCovered, undefined);
  const stopped = stop(repo);
  assert.match(stopped?.systemMessage ?? "", /feat\/login：方案已交，等你同意实施/);
  assert.equal(requests().length, 0);

  state = JSON.parse(readFileSync(sessionFile(repo), "utf8"));
  delete state.notifiedHuman;
  delete state.questionCovered;
  writeFileSync(sessionFile(repo), `${JSON.stringify(state, null, 2)}\n`);
  delete repo.env.HARNESS_NOTIFY;
  repo.env.HARNESS_TEST_NOTIFY_FAIL = "1";
  const failed = wrapUpShown(repo, {
    recap: "",
    ask: "feat/login 是否按此方案开始实施？",
    actions: [{ label: "开始实施" }],
    blocked: true,
  }, "shown-notify-fail");
  assert.equal(failed.status, 0, failed.stderr);
  assert.match(failed.stderr, /通知未发送/);
  state = JSON.parse(readFileSync(sessionFile(repo), "utf8"));
  assert.equal(state.notifiedHuman, undefined);
  assert.equal(state.questionCovered, undefined);
  const failedStop = stop(repo);
  assert.match(failedStop?.systemMessage ?? "", /feat\/login：方案已交/);
});

test("多分支会话中 wrap_up 按问题正文提到的分支归因，并把待人工事项并入同一通知", () => {
  const repo = planProject();
  const requests = captureNotifications(repo);
  planCommit(repo, "feat/login", "login");
  planCommit(repo, "feat/signup", "signup");
  const file = sessionFile(repo);
  const state = JSON.parse(readFileSync(file, "utf8"));
  state.branches["feat/login"].last = "2020-01-01T00:00:00.000Z";
  state.branches["feat/signup"].last = new Date(Date.now() - 1000).toISOString();
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);

  const shown = wrapUpShown(repo, {
    recap: "方案已写入任务分支 feat/login",
    ask: "feat/login 是否按此方案开始实施？",
    actions: [{ label: "开始实施" }, { label: "暂不实施" }],
    blocked: true,
  }, "shown-login-only");
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(requests().length, 1);
  const [question] = requests();
  assert.equal(question.branch, "feat/login", "按问题正文提到的任务分支归因，而不是最近活动的其他分支");
  assert.match(question.text, /feat\/login：方案已交，等你同意实施/);
  assert.match(question.text, /feat\/signup：方案已交，等你同意实施/, "其他分支的待人工事项一并并入提问通知");

  assert.equal(stop(repo), null);
  assert.equal(requests().length, 1, "两条待人工事项都已随提问通知展示，不再补发 waiting");
});

test("Stop 前连续多个 wrap_up 提问不会丢失已合并的待人工事项", () => {
  const repo = planProject();
  const requests = captureNotifications(repo);
  planCommit(repo, "feat/login", "login");
  planCommit(repo, "feat/signup", "signup");
  const input = (branch) => ({
    recap: `方案已写入任务分支 ${branch}`,
    ask: `${branch} 是否按此方案开始实施？`,
    actions: [{ label: "开始实施" }, { label: "暂不实施" }],
    blocked: true,
  });
  wrapUpShown(repo, input("feat/login"), "shown-login");
  assert.equal(requests().length, 1);
  assert.match(requests()[0].text, /feat\/signup：方案已交/);
  wrapUpShown(repo, input("feat/signup"), "shown-signup");
  assert.equal(requests().length, 2);
  assert.equal(requests()[1].branch, "feat/signup");
  assert.doesNotMatch(requests()[1].text, /方案已交/, "已随第一条提问通知列出的待人工事项不重复列出");
  assert.equal(stop(repo), null);
  assert.equal(requests().length, 2, "Stop 不再补发 waiting");
});

test("提问分支匹配按完整分支名识别句末句点与 @ 字符，避免前缀误选", () => {
  const repo = planProject();
  const requests = captureNotifications(repo);
  planCommit(repo, "feat/login", "login");
  planCommit(repo, "feat/login@2", "login-2");
  const file = sessionFile(repo);
  const state = JSON.parse(readFileSync(file, "utf8"));
  state.branches["feat/login"].last = "2020-01-01T00:00:00.000Z";
  state.branches["feat/login@2"].last = new Date(Date.now() - 1000).toISOString();
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);

  const first = wrapUpShown(repo, {
    recap: "",
    ask: "Should I start feat/login.",
    actions: [{ label: "Yes" }],
    blocked: true,
  }, "shown-dot");
  assert.equal(first.status, 0, first.stderr);
  assert.equal(requests().length, 1);
  assert.equal(requests()[0].branch, "feat/login", "句末英文句点不当作分支名延续");
  assert.match(requests()[0].text, /feat\/login：方案已交/);
  assert.match(requests()[0].text, /feat\/login@2：方案已交/);

  const second = wrapUpShown(repo, {
    recap: "",
    ask: "Should I start feat/login@2?",
    actions: [{ label: "Yes" }],
    blocked: true,
  }, "shown-at");
  assert.equal(second.status, 0, second.stderr);
  assert.equal(requests().length, 2);
  assert.equal(requests()[1].branch, "feat/login@2", "带 @ 的分支名不把更短前缀也算作提到");

  const third = wrapUpShown(repo, {
    recap: "",
    ask: "继续 feat/login#2 吗？",
    actions: [{ label: "继续" }],
    blocked: true,
  }, "shown-hash");
  assert.equal(third.status, 0, third.stderr);
  assert.equal(requests().length, 3);
  assert.equal(requests()[2].branch, "feat/login@2", "带 # 的更长引用不误选短前缀分支，回落到最近活动分支");

  const origin = wrapUpShown(repo, {
    recap: "",
    ask: "origin/feat/login 已推送，是否创建 PR？",
    actions: [{ label: "创建" }],
    blocked: true,
  }, "shown-origin");
  assert.equal(origin.status, 0, origin.stderr);
  assert.equal(requests().length, 4);
  assert.equal(requests()[3].branch, "feat/login", "远程引用前缀中的分支名仍能识别");

  const dots = wrapUpShown(repo, {
    recap: "",
    ask: "Should I start feat/login...",
    actions: [{ label: "Yes" }],
    blocked: true,
  }, "shown-dots");
  assert.equal(dots.status, 0, dots.stderr);
  assert.equal(requests().length, 5);
  assert.equal(requests()[4].branch, "feat/login", "句末连续点号不算分支名延续");
  assert.equal(stop(repo), null);
  assert.equal(requests().length, 5);
});

test("提问归因在切回分支后刷新最近活动时间，旧记录缺少 last 时退回 since", () => {
  const repo = setup();
  const requests = captureNotifications(repo);
  const login = linkedTask(repo, "feat/login");
  agentCommit(repo, login, { "src/login.js": "export const login = 1;\n" });
  const signup = linkedTask(repo, "feat/signup");
  agentCommit(repo, signup, { "src/signup.js": "export const signup = 1;\n" });
  const file = sessionFile(repo);
  const now = Date.now();
  const state = JSON.parse(readFileSync(file, "utf8"));
  state.branches["feat/login"].last = new Date(now - 8 * 60 * 1000).toISOString();
  state.branches["feat/signup"].last = new Date(now - 6 * 60 * 1000).toISOString();
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);

  toolCall(repo, writeCall(join(login, "src/login-note.js"), "note\n"));
  const refreshed = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(now - Date.parse(refreshed.branches["feat/login"].last) < 60 * 1000, "切回分支时立即刷新活动时间");
  wrapUpShown(repo, {
    recap: "",
    ask: "下一步继续哪项？",
    actions: [{ label: "继续" }],
    blocked: true,
  }, "shown-recent");
  assert.equal(requests().length, 1);
  assert.equal(requests()[0].branch, "feat/login", "没有提分支且没有待人工事项时取最近活动的任务分支");

  const reset = JSON.parse(readFileSync(file, "utf8"));
  reset.branches["feat/login"] = { since: "2020-01-01T00:00:00.000Z" };
  reset.branches["feat/signup"] = { since: new Date(now - 1000).toISOString() };
  reset.branches["feat/deleted"] = { since: new Date(now).toISOString() };
  writeFileSync(file, `${JSON.stringify(reset, null, 2)}\n`);
  wrapUpShown(repo, {
    recap: "",
    ask: "下一步继续这个任务吗？",
    actions: [{ label: "继续" }],
    blocked: true,
  }, "shown-since");
  assert.equal(requests().length, 2);
  assert.equal(requests()[1].branch, "feat/signup", "旧记录只有 since 时按首次记录时间排序，并忽略不存在的分支");
});

test("wrap_up 覆盖的待授权事项在欠项拦截、放行与后续 Stop 中都不再重复提示", () => {
  const repo = planProject({ stop: { idleBlocks: 1 } });
  const requests = captureNotifications(repo);
  planCommit(repo, "feat/login", "login");
  const other = linkedTask(repo, "feat/signup");
  toolCall(repo, writeCall(join(other, "src/signup.js"), "x\n"));
  write(other, "src/signup.js", "x\n");
  const shown = wrapUpShown(repo, {
    recap: "方案已写入任务分支 feat/login",
    ask: "是否按此方案开始实施？",
    actions: [{ label: "开始实施" }, { label: "暂不实施" }],
    blocked: true,
  }, "shown-plan-with-owed");
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(requests().length, 1);
  assert.equal(requests()[0].branch, "feat/login", "未提分支时优先取待人工事项所在分支，而不是最近活动的欠项分支");
  assert.match(requests()[0].text, /feat\/login：方案已交，等你同意实施/);

  const blocked = stop(repo);
  assert.equal(blocked?.decision, "block");
  assert.match(blocked.reason, /feat\/signup/);
  assert.doesNotMatch(blocked.reason, /另外需要用户处理/);
  assert.doesNotMatch(blocked.reason, /方案已交/);

  const released = stop(repo);
  assert.equal(released?.decision, undefined);
  assert.match(released.systemMessage, /连续拦截 1 次/);
  assert.equal(requests().length, 2);
  const stalled = requests()[1];
  assert.equal(stalled.kind, "stalled");
  assert.match(stalled.text, /feat\/signup/);
  assert.doesNotMatch(stalled.text, /feat\/login|方案已交/);
  assert.equal(stop(repo), null, "已放行状态不再重复提示");
  assert.equal(requests().length, 2);

  git(repo.root, "worktree", "remove", "--force", other);
  git(repo.root, "branch", "-D", "feat/signup");
  assert.equal(stop(repo), null, "欠项不再存在时，已被提问覆盖的方案待授权事项也不再重复输出");
  assert.equal(requests().length, 2);
});

test("普通 waiting 已提示过的待人工事项仍在后续拦截与 stalled 通知中保留", () => {
  const repo = planProject({ stop: { idleBlocks: 1 } });
  const requests = captureNotifications(repo);
  planCommit(repo, "feat/login", "login");
  const waiting = stop(repo);
  assert.match(waiting?.systemMessage ?? "", /feat\/login：方案已交/);
  assert.equal(requests().length, 1);

  const other = linkedTask(repo, "feat/signup");
  toolCall(repo, writeCall(join(other, "src/signup.js"), "x\n"));
  write(other, "src/signup.js", "x\n");
  const blocked = stop(repo);
  assert.equal(blocked?.decision, "block");
  assert.match(blocked.reason, /feat\/signup/);
  assert.match(blocked.reason, /另外需要用户处理：feat\/login：方案已交，等你同意实施/);
  const released = stop(repo);
  assert.equal(released?.decision, undefined);
  assert.equal(requests().length, 2);
  const stalled = requests()[1];
  assert.equal(stalled.kind, "stalled");
  assert.match(stalled.text, /feat\/signup/);
  assert.match(stalled.text, /feat\/login：方案已交，等你同意实施/);
});

test("部分待人工事项消除后，不重复提示仍然存在的已通知事项", () => {
  const repo = planProject();
  const requests = captureNotifications(repo);
  const dir = planCommit(repo, "feat/login", "login");
  planCommit(repo, "feat/signup", "signup");
  const first = stop(repo);
  assert.match(first?.systemMessage ?? "", /feat\/login：方案已交/);
  assert.match(first?.systemMessage ?? "", /feat\/signup：方案已交/);
  assert.equal(requests().length, 1);

  const file = sessionFile(repo);
  let state = JSON.parse(readFileSync(file, "utf8"));
  delete state.notifiedHuman;
  state.lastNotice = "feat/login：方案已交，等你同意实施";
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
  const partial = stop(repo);
  assert.match(partial?.systemMessage ?? "", /feat\/signup：方案已交/);
  assert.doesNotMatch(partial?.systemMessage ?? "", /feat\/login/);
  assert.equal(requests().length, 2);
  assert.equal(requests()[1].kind, "waiting");
  assert.equal(requests()[1].branch, "feat/signup");
  const migrated = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(migrated.lastNotice, undefined);
  assert.deepEqual(migrated.notifiedHuman, {
    "feat/login": "方案已交，等你同意实施",
    "feat/signup": "方案已交，等你同意实施",
  });

  git(repo.root, "worktree", "remove", "--force", dir);
  git(repo.root, "branch", "-D", "feat/login");
  assert.equal(stop(repo), null, "剩余分支的事项已经通知过，集合缩小后不重复提示");
  assert.equal(requests().length, 2);

  state = JSON.parse(readFileSync(file, "utf8"));
  state.notifiedHuman["feat/signup"] = "旧的待人工事项";
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
  const changed = stop(repo);
  assert.match(changed?.systemMessage ?? "", /feat\/signup：方案已交/);
  assert.equal(requests().length, 3, "待人工事项内容变化后重新提示");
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
