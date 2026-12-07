import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { hook, setup } from "./stop-shared.mjs";
import { captureNotifications } from "./notify-shared.mjs";

// 模型在回合中途提问等回答时，回合并没有结束，Stop 钩子不会触发；
// 提问只经过 PreToolUse，所以实时拦截入口要单独把它识别成通知。

function askCall(name, input, session = "session-ask") {
  return { session_id: session, cwd: "", hook_event_name: "PreToolUse", tool_name: name, tool_input: input };
}

function ask(repo, name, input, session) {
  const payload = askCall(name, input, session);
  payload.cwd = repo.root;
  return hook(repo, "claude", [], payload);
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

test("Claude Code 提问时发送一条待回答通知，同一问题重复出现不再发送", () => {
  const repo = setup();
  const requests = captureNotifications(repo);

  const asked = ask(repo, "AskUserQuestion", QUESTION_INPUT);
  assert.equal(asked.status, 0, asked.stderr);
  assert.equal(requests().length, 1);
  const [notice] = requests();
  assert.equal(notice.kind, "question");
  assert.equal(notice.project, repo.root.split("/").at(-1));
  assert.equal(notice.client, "claude");
  assert.equal(notice.session, "session-ask");
  assert.match(notice.text, /需要你回答/);
  assert.match(notice.text, /是否按建议给这四个脚本改名并同步全部引用？/);
  assert.match(notice.text, /按建议改名/);

  ask(repo, "AskUserQuestion", QUESTION_INPUT);
  assert.equal(requests().length, 1, "同一问题重复调用不再通知");
});

test("问题内容或会话变化时重新通知，MCP 提问工具同样识别", () => {
  const repo = setup();
  const requests = captureNotifications(repo);

  ask(repo, "mcp__ccd_turn__wrap_up", { recap: "只读排查完成", ask: "是否按建议改名？", actions: [{ label: "按建议改名" }, { label: "先不改名" }] });
  assert.equal(requests().length, 1);
  assert.match(requests()[0].text, /是否按建议改名？/);
  assert.match(requests()[0].text, /按建议改名/);

  ask(repo, "mcp__other__ask_user", { question: "选择环境？", options: [{ label: "预发" }, { label: "生产" }] });
  assert.equal(requests().length, 2, "换了问题内容要重新通知");

  ask(repo, "mcp__other__ask_user", { question: "选择环境？", options: [{ label: "预发" }, { label: "生产" }] }, "session-other");
  assert.equal(requests().length, 3, "换了会话要重新通知");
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

test("Claude Code 项目设置的实时拦截匹配范围包含提问工具", () => {
  const repo = setup();
  const settings = JSON.parse(readFileSync(join(repo.root, ".claude/settings.json"), "utf8"));
  const matcher = settings.hooks.PreToolUse.at(-1).matcher;
  const matches = (name) => new RegExp(`^(?:${matcher})$`).test(name);
  assert.equal(matches("Bash"), true);
  assert.equal(matches("AskUserQuestion"), true);
  assert.equal(matches("mcp__ccd_turn__wrap_up"), true);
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
  const result = ask(repo, "AskUserQuestion", QUESTION_INPUT);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "");
});
