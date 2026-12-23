import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { buildMessage, deliver, formatLocalTime, loadNotifyConfig, notifyBestEffort, notifyFile } from "../src/notify/notify.mjs";

const channels = [
  { name: "work", kind: "wecom", webhook: "https://notify.example.test/work" },
  { name: "lark", kind: "feishu", webhook: "https://notify.example.test/lark" },
  { name: "custom", kind: "webhook", url: "https://notify.example.test/custom" },
];
const config = { version: 1, enabled: true, channels };
const message = buildMessage({ kind: "waiting", project: "demo", client: "codex", branch: "task/a", session: "session-1", items: ["等待授权"], at: "2026-12-05 12:00:00" });

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "harness-notify-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "notify.json");
  return { dir, file, write: (value) => writeFileSync(file, JSON.stringify(value)) };
}

function response(data) {
  return new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });
}

test("通知配置使用本机文件，缺失静默禁用，默认超时为两秒", (t) => {
  const { dir, file, write } = fixture(t);
  assert.equal(notifyFile({}, dir), join(dir, ".config/harness/notify.json"));
  assert.equal(notifyFile({ HARNESS_NOTIFY_FILE: file }, dir), file);
  assert.deepEqual(loadNotifyConfig(file), { enabled: false });
  write(config);
  assert.deepEqual(loadNotifyConfig(file), { enabled: true, timeoutMs: 2000, channels });
  write({ ...config, enabled: false, timeoutMs: 10 });
  assert.equal(loadNotifyConfig(file).enabled, false);
});

test("错误配置全份禁用，诊断不携带配置原文或凭据", (t) => {
  const { file, write } = fixture(t);
  for (const [value, problem] of [
    [[], /顶层/],
    [{ ...config, version: 2 }, /version/],
    [{ ...config, enabled: "true" }, /enabled/],
    [{ ...config, channels: [] }, /channels/],
    [{ ...config, channels: [{ kind: "other-secret" }] }, /kind/],
    [{ ...config, channels: [{ kind: "wecom", webhook: "http://example.test?key=fake-secret" }] }, /HTTPS/],
    [{ ...config, channels: [{ kind: "webhook", url: "not an address" }] }, /HTTPS/],
    [{ ...config, timeoutMs: 0 }, /timeoutMs/],
    [{ ...config, timeoutMs: 2001 }, /timeoutMs/],
  ]) {
    write(value);
    const result = loadNotifyConfig(file);
    assert.equal(result.enabled, false);
    assert.match(result.problem, problem);
    assert.doesNotMatch(result.problem, /fake-secret|other-secret/);
  }
  writeFileSync(file, '{"token":"fake-secret"');
  assert.match(loadNotifyConfig(file).problem, /读取或解析/);
  assert.doesNotMatch(loadNotifyConfig(file).problem, /fake-secret/);
});

test("三种通道分别使用机器人载荷与通用事件载荷，并禁止 HTTP 重定向", async () => {
  const requests = [];
  const result = await deliver({ ...config, timeoutMs: 100 }, message, {
    fetchImpl: async (url, options) => {
      requests.push({ url, ...options, body: JSON.parse(options.body) });
      if (url.endsWith("work")) return response({ errcode: 0 });
      if (url.endsWith("lark")) return response({ code: 0 });
      return new Response(null, { status: 204 });
    },
  });
  assert.deepEqual(result, channels.map(({ name }) => ({ name, ok: true })));
  assert.deepEqual(requests.map(({ url }) => url), channels.map((channel) => channel.webhook ?? channel.url));
  assert.deepEqual(requests[0].body, { msgtype: "markdown", markdown: { content: message.text } });
  assert.deepEqual(requests[1].body, { msg_type: "text", content: { text: message.text } });
  assert.deepEqual(requests[2].body, { title: message.title, text: message.text, kind: "waiting", project: "demo", client: "codex", branch: "task/a", session: "session-1", at: "2026-12-05 12:00:00" });
  for (const request of requests) {
    assert.equal(request.method, "POST");
    assert.equal(request.headers["content-type"], "application/json");
    assert.equal(request.redirect, "error");
    assert.ok(request.signal instanceof AbortSignal);
  }
});

test("并发发送时网络错误、整个请求超时、响应体读取超时及机器人错误互相隔离", async () => {
  const cases = [
    ["network", "webhook"], ["timeout", "webhook"], ["body", "feishu"],
    ["4xx", "webhook"], ["5xx", "webhook"], ["malformed", "wecom"],
    ["wecom-error", "wecom"], ["feishu-error", "feishu"], ["legacy", "feishu"], ["good", "webhook"],
  ];
  const calls = new Map();
  const pending = deliver({ enabled: true, timeoutMs: 40, channels: cases.map(([name, kind]) => ({ name, kind, [kind === "webhook" ? "url" : "webhook"]: `https://notify.example.test/${name}` })) }, message, {
    fetchImpl: async (url, { signal }) => {
      const name = url.split("/").at(-1);
      calls.set(name, signal);
      switch (name) {
        case "network": throw new Error("fake-private-webhook-key");
        case "timeout": return new Promise(() => {});
        case "body": return { ok: true, json: () => new Promise(() => {}) };
        case "4xx": return new Response(null, { status: 429 });
        case "5xx": return new Response(null, { status: 503 });
        case "malformed": return new Response("invalid JSON");
        case "wecom-error": return response({ errcode: 93000, errmsg: "fake-private-webhook-key" });
        case "feishu-error": return response({ code: 19021, msg: "secret" });
        case "legacy": return response({ StatusCode: 0 });
        default: return new Response(null, { status: 200 });
      }
    },
  });
  assert.equal(calls.size, cases.length, "全部通道并发启动");
  const result = await pending;
  assert.deepEqual(result.filter(({ ok }) => ok).map(({ name }) => name), ["legacy", "good"]);
  const errors = new Map(result.map(({ name, error }) => [name, error]));
  assert.match(errors.get("network"), /请求/);
  assert.match(errors.get("timeout"), /超时/);
  assert.match(errors.get("body"), /超时/);
  assert.match(errors.get("4xx"), /429/);
  assert.match(errors.get("5xx"), /503/);
  assert.match(errors.get("malformed"), /读取失败/);
  assert.match(errors.get("wecom-error"), /未确认/);
  assert.match(errors.get("feishu-error"), /未确认/);
  assert.equal(calls.get("timeout").aborted, true);
  assert.equal(calls.get("body").aborted, true);
  assert.doesNotMatch(JSON.stringify(result), /fake-private-webhook-key/);
});

test("禁用开关、禁用配置及缺失配置均不发请求", async (t) => {
  const { file, write } = fixture(t);
  let requests = 0;
  const options = { cwd: "/unused", kind: "waiting", env: { HARNESS_NOTIFY_FILE: file }, fetchImpl: async () => { requests++; } };
  assert.equal(await notifyBestEffort(options), false);
  write({ ...config, enabled: false });
  await notifyBestEffort(options);
  write(config);
  await notifyBestEffort({ ...options, env: { ...options.env, HARNESS_NOTIFY: "off" } });
  assert.equal(requests, 0);
});

test("五类客户端都显示会话名称，元数据不可用时保留会话标识", async (t) => {
  const { dir, file, write } = fixture(t);
  write({ ...config, channels: [channels[2]] });
  const home = join(dir, "home");
  const codexHome = join(dir, "codex-home");
  const dshHome = join(dir, "dsh-home");
  const writeLocal = (path, value) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value);
  };
  const projectDir = dir.replace(/[^A-Za-z0-9]/g, "-");
  writeLocal(join(home, ".claude/projects", projectDir, "session-1/custom-title.json"), JSON.stringify({ customTitle: "Claude 发布检查" }));
  writeLocal(join(codexHome, "session_index.jsonl"), `${JSON.stringify({ id: "session-1", thread_name: "Codex 发布检查" })}\n`);
  writeLocal(join(dshHome, "storages/session_projcache/sessions/session-1.json"), JSON.stringify({ record: { rows: { title: { val: "DSH 发布检查" } } } }));
  const cases = [
    { client: "claude", expected: "Claude 发布检查" },
    { client: "codex", expected: "Codex 发布检查", env: { CODEX_HOME: codexHome } },
    { client: "dsh", expected: "DSH 发布检查", env: { DSH_HOME: dshHome } },
    { client: "antigravity", expected: "Antigravity 发布检查" },
    { client: "generic", expected: "通用客户端发布检查", sessionName: "通用客户端发布检查" },
  ];
  const messages = [];
  const options = {
    cwd: dir, kind: "question", session: "session-1", items: ["继续吗？"], at: "2026-12-10 17:04:04",
    home, spawnImpl: (command, args) => {
      assert.equal(command, "sqlite3");
      assert.equal(args[0], "-readonly");
      return { status: 0, stdout: JSON.stringify([{ title: "", preview: "Antigravity 发布检查" }]) };
    },
    fetchImpl: async (_url, request) => {
      messages.push(JSON.parse(request.body));
      return new Response(null, { status: 204 });
    },
  };
  for (const item of cases) {
    await notifyBestEffort({ ...options, ...item, env: { HARNESS_NOTIFY_FILE: file, ...item.env } });
  }
  assert.deepEqual(messages.map((message) => message.session), cases.map((item) => item.expected));

  await notifyBestEffort({
    ...options, client: "antigravity", env: { HARNESS_NOTIFY_FILE: file },
    spawnImpl: () => ({ status: 1, stdout: "" }),
  });
  assert.equal(messages.at(-1).session, "session-1");
});

test("Claude 会话标题在 cwd 目录找不到时按会话标识查找，取最近修改的有效标题", async (t) => {
  const { dir, file, write } = fixture(t);
  write({ ...config, channels: [channels[2]] });
  const home = join(dir, "home");
  const writeTitle = (project, value, at) => {
    const path = join(home, ".claude/projects", project, "session-2/custom-title.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value);
    utimesSync(path, at, at);
  };
  writeTitle("project-old", JSON.stringify({ customTitle: "旧会话标题" }), new Date("2026-12-01T00:00:00Z"));
  writeTitle("project-new", JSON.stringify({ customTitle: "新会话标题" }), new Date("2026-12-02T00:00:00Z"));
  writeTitle("project-broken", "{", new Date("2026-12-03T00:00:00Z"));
  const messages = [];
  await notifyBestEffort({
    cwd: dir, kind: "question", client: "claude", session: "session-2", items: ["继续吗？"],
    home, env: { HARNESS_NOTIFY_FILE: file },
    fetchImpl: async (_url, request) => {
      messages.push(JSON.parse(request.body));
      return new Response(null, { status: 204 });
    },
  });
  assert.equal(messages.length, 1);
  assert.equal(messages[0].session, "新会话标题");
  assert.match(messages[0].text, /会话：新会话标题/);
});

test("通知时间使用本机时区并省略毫秒和偏移", () => {
  const instant = new Date("2026-12-06T11:36:50.740Z");
  assert.equal(formatLocalTime(instant, "Asia/Shanghai"), "2026-12-06 19:36:50");
  assert.equal(formatLocalTime(instant, "America/New_York"), "2026-12-06 06:36:50");
  assert.match(buildMessage({ kind: "delivered", project: "demo" }).at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});

test("消息保留项目、客户端、分支和会话，截断长摘要并遮盖凭据和绝对路径", () => {
  const built = buildMessage({
    kind: "stalled", project: "demo", client: "claude", branch: "task/a、task/b", session: "session-1",
    items: [
      { branch: "task/a", text: 'API_KEY=fake-api-key key=fake-bot-key "/private/repo with spaces/src/a.js" https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=fake-wecom https://open.feishu.cn/open-apis/bot/v2/hook/fake-feishu' },
      { branch: "task/b", text: "待验证 " + "长".repeat(1800) },
      { branch: "task/c", text: "待评审 " + "🙂".repeat(1800) },
    ],
  });
  assert.ok(Array.from(built.text).length <= 800);
  assert.match(built.text, /项目：demo/);
  assert.match(built.text, /客户端：claude/);
  assert.equal(built.client, "claude");
  assert.match(built.text, /会话：session-1/);
  assert.match(built.text, /task\/a：/);
  assert.match(built.text, /task\/b：待验证/);
  assert.match(built.text, /task\/c：待评审/);
  assert.doesNotMatch(built.text, /恢复：回到该项目会话发送「继续」/);
  assert.doesNotMatch(JSON.stringify(built), /fake-(api|bot|wecom|feishu)|\/private\/repo|with spaces/);
  const delivered = buildMessage({ kind: "delivered", project: "demo", items: ["PR/MR 已就绪：https://user:fake-secret@code.example.test/acme/demo/pull/1?token=fake-token"] });
  assert.match(delivered.text, /https:\/\/code\.example\.test\/acme\/demo\/pull\/1/);
  assert.doesNotMatch(delivered.text, /fake-secret|fake-token|user:/);
});
