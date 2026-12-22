import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { agentCommit, hook, linkedTask, setup } from "./stop-shared.mjs";
import { captureNotifications } from "./notify-shared.mjs";
import { sh } from "./helpers.mjs";

function askCall(name, input, session = "session-ask") {
  return { session_id: session, cwd: "", hook_event_name: "PreToolUse", tool_name: name, tool_input: input };
}

function ask(repo, name, input, session) {
  const payload = askCall(name, input, session);
  payload.cwd = repo.root;
  return hook(repo, "claude", [], payload);
}

const WRAP_UP = "mcp__ccd_turn__wrap_up";
const WRAP_UP_INPUT = { recap: "只读排查完成", ask: "是否按建议改名？", actions: [{ label: "按建议改名" }] };
const SHOWN = [{ type: "text", text: "Shown in the next-step box." }];

function wrapUpResult(repo, input, id, response, event = "PostToolUse") {
  return hook(repo, "claude", ["--event", "post-tool-use"], {
    ...askCall(WRAP_UP, input), cwd: repo.root, hook_event_name: event, tool_use_id: id, tool_response: response,
  });
}

const QUESTION_INPUT = {
  questions: [
    {
      question: "是否按建议给这四个脚本改名并同步全部引用？",
      header: "改名方案",
      options: [
        { label: "按建议改名", description: "四个脚本一起改" },
        { label: "先不改名", description: "保持现状" },
      ],
      multiSelect: false,
    },
  ],
};

test("Claude Code 提问通知显示会话名称，同一问题重复出现不再发送", () => {
  const repo = setup();
  const requests = captureNotifications(repo);
  const configDir = join(repo.root, "..", "claude-config");
  const projectDir = repo.root.replace(/[^A-Za-z0-9]/g, "-");
  const sessionDir = join(configDir, "projects", projectDir, "session-ask");
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, "custom-title.json"), JSON.stringify({ customTitle: "批量授权设计" }));
  repo.env.CLAUDE_CONFIG_DIR = configDir;

  const asked = ask(repo, "AskUserQuestion", QUESTION_INPUT);
  assert.equal(asked.status, 0, asked.stderr);
  assert.equal(requests().length, 1);
  const [notice] = requests();
  assert.equal(notice.kind, "question");
  assert.equal(notice.project, repo.root.split("/").at(-1));
  assert.equal(notice.client, "claude");
  assert.equal(notice.branch, "main", "没有任务分支记录时保留 Hook 当前分支");
  assert.equal(notice.session, "批量授权设计");
  assert.match(notice.text, /会话：批量授权设计/);
  assert.doesNotMatch(notice.text, /session-ask/);
  assert.match(notice.text, /时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\n/);
  assert.match(notice.text, /需要你回答/);
  assert.match(notice.text, /是否按建议给这四个脚本改名并同步全部引用？/);
  assert.match(notice.text, /按建议改名/);

  ask(repo, "AskUserQuestion", QUESTION_INPUT);
  assert.equal(requests().length, 1, "同一问题重复调用不再通知");
});

test("普通提问工具按正文或选项提到的任务分支归因，没有提及时取最近活动分支", () => {
  const repo = setup();
  const requests = captureNotifications(repo);
  agentCommit(repo, linkedTask(repo, "feat/login"), { "src/login.js": "export const login = 1;\n" });
  agentCommit(repo, linkedTask(repo, "feat/signup"), { "src/signup.js": "export const signup = 1;\n" });
  const session = "session-1";
  const file = join(repo.env.HARNESS_DATA_DIR, "sessions", `${createHash("sha256").update(`claude:${session}`).digest("hex").slice(0, 32)}.json`);
  const state = JSON.parse(readFileSync(file, "utf8"));
  state.branches["feat/login"].last = "2020-01-01T00:00:00.000Z";
  state.branches["feat/signup"].last = new Date(Date.now() - 1000).toISOString();
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);

  ask(repo, "AskUserQuestion", { question: "是否继续 feat/login？", options: [{ label: "继续" }] }, session);
  assert.equal(requests().length, 1);
  assert.equal(requests()[0].branch, "feat/login", "正文提到的分支优先于最近活动分支");
  ask(repo, "AskUserQuestion", { question: "选择下一步？", options: [{ label: "处理 feat/login" }, { label: "暂缓" }] }, session);
  assert.equal(requests().length, 2);
  assert.equal(requests()[1].branch, "feat/login", "选项里提到的分支同样用来归因");
  ask(repo, "AskUserQuestion", { question: "现在继续吗？", options: [{ label: "继续" }] }, session);
  assert.equal(requests().length, 3);
  assert.equal(requests()[2].branch, "feat/signup", "没有提到分支时取最近活动的任务分支");
  ask(repo, "AskUserQuestion", { question: "同时核对 feat/login 和 feat/signup 吗？", options: [{ label: "核对" }] }, session);
  assert.equal(requests().length, 4);
  assert.equal(requests()[3].branch, "feat/signup、feat/login", "多个提到的分支用顿号并列");
  ask(repo, "AskUserQuestion", { question: "是否运行 harness verify --branch=feat/login？", options: [{ label: "运行" }] }, session);
  assert.equal(requests().length, 5);
  assert.equal(requests()[4].branch, "feat/login", "--branch= 后的完整分支名也能归因");
  repo.branch("fix/api", { "src/api.js": "export const api = 1;\n" });
  repo.branch("feat/fix/api", { "src/feat-api.js": "export const featApi = 1;\n" });
  ask(repo, "AskUserQuestion", { question: "是否运行 harness verify --branch=feat/fix/api？", options: [{ label: "运行" }] }, session);
  assert.equal(requests().length, 6);
  assert.equal(requests()[5].branch, "feat/fix/api", "正文提到的本地分支即使不在会话记录中也能归因，且优先匹配更长分支名");
});

test("问题内容或会话变化时重新通知，MCP 提问工具同样识别", () => {
  const repo = setup();
  const requests = captureNotifications(repo);

  const options = [{ label: "预发" }, { label: "生产" }];
  ask(repo, "mcp__other__ask_user", { question: "选择环境？", options });
  assert.equal(requests().length, 1);
  assert.equal(requests()[0].session, "session-ask", "没有会话名称时保留会话标识");
  assert.match(requests()[0].text, /选择环境？/);
  assert.match(requests()[0].text, /预发/);

  ask(repo, "mcp__other__ask_user", { question: "选择发布环境？", options });
  assert.equal(requests().length, 2, "换了问题内容要重新通知");

  ask(repo, "mcp__other__ask_user", { question: "选择发布环境？", options }, "session-other");
  assert.equal(requests().length, 3, "换了会话要重新通知");
});

test("Claude Desktop 的提问连续两次被拒绝后，只通知最终展示的问题和选项", () => {
  const repo = setup();
  const requests = captureNotifications(repo);

  for (const [id, label] of [["attempt-1", "第一个未展示选项"], ["attempt-2", "第二个未展示选项"]]) {
    const rejected = { ...WRAP_UP_INPUT, actions: [{ label }, { label: "先不改名" }] };
    const pre = ask(repo, WRAP_UP, rejected);
    assert.equal(pre.status, 0, pre.stderr);
    assert.deepEqual(requests(), [], "前置钩子不通知未展示的问题");
    const failure = wrapUpResult(repo, rejected, id, "verify does not hold right now", "PostToolUseFailure");
    assert.equal(failure.status, 0, failure.stderr);
    assert.deepEqual(requests(), [], "失败回执不通知");
  }

  assert.equal(ask(repo, WRAP_UP, WRAP_UP_INPUT).status, 0);
  assert.deepEqual(requests(), []);
  const shown = wrapUpResult(repo, WRAP_UP_INPUT, "shown-1", SHOWN);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(shown.stdout, "");
  assert.equal(requests().length, 1);
  assert.match(requests()[0].text, /是否按建议改名？（按建议改名）/);
});

test("Claude Desktop 不通知无卡片结果，成功回执重放和连续相同问题都去重", () => {
  const repo = setup();
  const requests = captureNotifications(repo);

  for (const [id, response] of [
    ["no-card", [{ type: "text", text: "The app draws no box for this call; the recap is the session's status." }]],
    ["failed", "verify does not hold right now"],
    ["missing-response", undefined],
  ]) {
    const result = wrapUpResult(repo, WRAP_UP_INPUT, id, response);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(requests(), []);
  }

  assert.equal(wrapUpResult(repo, WRAP_UP_INPUT, "shown-1", SHOWN, "PreToolUse").status, 0);
  assert.deepEqual(requests(), [], "仅接受成功回执事件");
  wrapUpResult(repo, WRAP_UP_INPUT, "shown-1", SHOWN);
  wrapUpResult(repo, WRAP_UP_INPUT, "shown-2", SHOWN);
  assert.equal(requests().length, 1, "同一内容连续展示也只通知一次");
  const another = { ...WRAP_UP_INPUT, ask: "是否暂缓改名？" };
  wrapUpResult(repo, another, "shown-3", "Shown in the next-step box.");
  assert.equal(requests().length, 2, "不同的已展示问题正常通知");
  for (const id of ["shown-1", "shown-2"]) wrapUpResult(repo, WRAP_UP_INPUT, id, SHOWN);
  assert.equal(requests().length, 2, "新问题之后重放旧回执也不通知");
});

test("普通工具调用、MCP 读取类工具与无提问字段的调用都不发送通知", () => {
  const repo = setup();
  const requests = captureNotifications(repo);

  const bash = hook(repo, "claude", [], { session_id: "session-plain", cwd: repo.root, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } });
  assert.equal(bash.status, 0, bash.stderr);
  ask(repo, "mcp__ccd_view__get_layout", {});
  ask(repo, "AskUserQuestion", { questions: [] });
  ask(repo, "mcp__server__ask_something", { unrelated: true });
  assert.deepEqual(requests(), []);
});

test("通知关闭或问题含敏感路径时不外发正文", async () => {
  const { writeFileSync } = await import("node:fs");
  const repo = setup();
  const requests = captureNotifications(repo);
  ask(repo, "AskUserQuestion", { questions: [{ question: "确认改 /Users/xg/work/opsagent/main.go 吗？", header: "范围", options: [{ label: "确认" }] }] });
  assert.equal(requests().length, 1);
  assert.match(requests()[0].text, /\[path\]/);
  assert.doesNotMatch(requests()[0].text, /\/Users\/xg\/work\/opsagent\/main\.go/);

  const silent = setup();
  const silentRequests = captureNotifications(silent);
  const closed = ask(silent, "AskUserQuestion", QUESTION_INPUT);
  assert.equal(closed.status, 0, closed.stderr);
  assert.equal(silentRequests().length, 1);
  // 夹具默认写入开启的通知配置；关掉后同样的提问不再发送。
  writeFileSync(silent.env.HARNESS_NOTIFY_FILE, JSON.stringify({ version: 1, enabled: false, channels: [] }));
  ask(silent, "AskUserQuestion", { questions: [{ question: "另一个问题？", options: [{ label: "好" }] }] });
  assert.equal(silentRequests().length, 1);
});

test("Claude 项目设置为问答工具接入前置钩子，为 Desktop 卡片另接入成功回执", () => {
  const repo = setup();
  const settings = JSON.parse(readFileSync(join(repo.root, ".claude/settings.json"), "utf8"));
  const matcher = settings.hooks.PreToolUse.at(-1).matcher;
  const matches = (name) => new RegExp(`^(?:${matcher})$`).test(name);
  assert.equal(matches("Bash"), true);
  assert.equal(matches("AskUserQuestion"), true);
  assert.equal(matches("mcp__other__ask_user"), true);
  const [post] = settings.hooks.PostToolUse;
  assert.equal(post.matcher, WRAP_UP);
  assert.match(post.hooks[0].command, /hook --client claude --event post-tool-use$/);
  const codex = JSON.parse(readFileSync(join(repo.root, ".codex/hooks.json"), "utf8"));
  assert.equal(codex.hooks.PostToolUse, undefined);
});

test("doctor 提示旧的 Claude 配置，重装接入回执，卸载保留同组的第三方处理器", () => {
  const repo = setup();
  const file = join(repo.root, ".claude/settings.json");
  const settings = JSON.parse(readFileSync(file, "utf8"));
  const foreignHook = { type: "command", command: "other-log" };
  const foreignEntry = { matcher: WRAP_UP, hooks: [foreignHook] };
  settings.hooks.PostToolUse = [foreignEntry];
  writeFileSync(file, JSON.stringify(settings));
  const doctorClaude = () => JSON.parse(repo.cli("doctor", "--json").stdout).checks.find((check) => check.id === "client:claude");
  const old = doctorClaude();
  assert.equal(old.ok, true, old.detail);
  assert.match(old.detail, /Claude Desktop 提问回执（PostToolUse）未接入.*harness install/);

  const installed = repo.rawCli("install");
  assert.equal(installed.status, 0, installed.stderr);
  const installedSettings = JSON.parse(readFileSync(file, "utf8"));
  const [foreign, managed] = installedSettings.hooks.PostToolUse;
  assert.deepEqual(foreign, foreignEntry);
  assert.match(managed.hooks[0].command, /hook --client claude --event post-tool-use$/);
  // 用户可能把自己的处理器放进同一匹配组，重装和卸载都不应删掉它。
  installedSettings.hooks.PostToolUse = [{ ...managed, hooks: [...managed.hooks, foreignHook] }];
  writeFileSync(file, JSON.stringify(installedSettings));
  const reinstalled = repo.rawCli("install", "--take-over");
  assert.equal(reinstalled.status, 0, reinstalled.stderr);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).hooks.PostToolUse, [foreignEntry, managed]);
  assert.match(doctorClaude().detail, /Claude Desktop 提问回执（PostToolUse）已接入/);

  writeFileSync(file, JSON.stringify(installedSettings));
  const uninstalled = repo.cli("uninstall");
  assert.equal(uninstalled.status, 0, uninstalled.stderr);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).hooks, { PostToolUse: [foreignEntry] });
});

test("提问识别不误伤普通调用，常见提问工具名都能识别", async () => {
  const { isAskTool, questionFrom } = await import("../src/notify/question.mjs");
  for (const tool of ["AskUserQuestion", "request_user_input", "ask_followup_question", "mcp__ccd_turn__wrap_up", "mcp__x__ask_user"]) {
    assert.equal(isAskTool(tool), true, tool);
  }
  assert.equal(isAskTool("Bash"), false);
  assert.equal(isAskTool("mcp__ccd_view__get_layout"), false);
  assert.equal(questionFrom("mcp__other__ask_something", { question: "这是检索参数" }), null, "MCP 里只有 question 字段不算提问");
  assert.equal(questionFrom("mcp__other__ask_something", { question: "选哪个", options: [{ label: "甲" }] })?.text, "选哪个");
  assert.equal(questionFrom("AskUserQuestion", { question: "只有一个字段也可以" })?.text, "只有一个字段也可以");
});

test("提问通知不阻塞也不改变判定，通知配置坏了仍按原结果放行", () => {
  const repo = setup();
  // 通知配置坏掉（webhook 不是 HTTPS）时不发送，也不影响工具调用本身。
  writeFileSync(repo.env.HARNESS_NOTIFY_FILE, JSON.stringify({ version: 1, channels: [{ name: "x", kind: "webhook", url: "http://plain" }] }));
  for (const result of [
    ask(repo, "AskUserQuestion", QUESTION_INPUT),
    wrapUpResult(repo, WRAP_UP_INPUT, "shown-1", SHOWN),
  ]) {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
  }
});

test("后置通知的输入或锁定版本不可用时仍正常退出", () => {
  const repo = setup();
  const shim = join(repo.root, ".harness/bin/harness");
  const args = ["hook", "--client", "claude", "--event", "post-tool-use"];
  const invalid = sh(repo.root, shim, args, repo.env, "not json");
  assert.equal(invalid.status, 0, invalid.stderr);
  assert.equal(invalid.stdout, "");
  const missing = sh(repo.root, shim, args, { ...repo.env, HARNESS_VERSION: "0.0.0" }, "{}");
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(missing.stdout, "");
});
