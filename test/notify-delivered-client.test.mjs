import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { mainWorktreeRoot } from "../src/lib/git.mjs";
import { sessionForBranch } from "../src/stop/session.mjs";
import { CONFIG, writeReview } from "./helpers.mjs";
import { GITHUB, fakePlatform, output, setup, task, withRemote } from "./delivery-shared.mjs";
import { captureNotifications } from "./notify-shared.mjs";
import { agentCommit, hook, linkedTask } from "./stop-shared.mjs";

const DAY = 24 * 60 * 60 * 1000;

/**
 * 夹具的 HARNESS_DATA_DIR 只发给子进程；用例进程直接调用被测函数时手工指向同一目录，
 * 既和子进程看到同一份记录，也避免用例往开发机真实的共享数据目录里写文件。
 */
function useFixtureDataDir(t, repo) {
  const previous = process.env.HARNESS_DATA_DIR;
  process.env.HARNESS_DATA_DIR = repo.env.HARNESS_DATA_DIR;
  t.after(() => {
    if (previous === undefined) delete process.env.HARNESS_DATA_DIR;
    else process.env.HARNESS_DATA_DIR = previous;
  });
}

function writeSession(repo, client, session, branches, { since = Date.now(), last, clientField, sessionField } = {}) {
  const dir = join(repo.env.HARNESS_DATA_DIR, "sessions");
  mkdirSync(dir, { recursive: true });
  const key = createHash("sha256").update(`${client}:${session}`).digest("hex").slice(0, 32);
  const file = join(dir, `${key}.json`);
  const touched = { since: new Date(since).toISOString() };
  if (last !== undefined) touched.last = new Date(last).toISOString();
  writeFileSync(file, JSON.stringify({
    client: clientField ?? client,
    session: sessionField === undefined ? session : sessionField,
    branches: Object.fromEntries(branches.map((branch) => [branch, touched])),
  }));
  return file;
}

/** 通过实时拦截入口记下“这个会话在这个分支上动过手”，与 Agent 的真实路径一致。 */
function noteBranch(repo, client, session, branch) {
  const entry = join(repo.root, ".harness/bin/harness");
  const noted = hook(repo, client, [], {
    session_id: session,
    cwd: repo.root,
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: `${entry} merge --branch ${branch}` },
  });
  assert.equal(noted.status, 0, noted.stderr);
}

test("按任务分支反查最近活动的会话客户端与会话标识，未知分支、空分支与主分支返回空", (t) => {
  const repo = setup();
  useFixtureDataDir(t, repo);
  writeSession(repo, "claude", "session-a", ["task/a"]);
  assert.deepEqual(sessionForBranch(repo.root, "task/a"), { client: "claude", session: "session-a" });
  assert.equal(sessionForBranch(repo.root, "task/missing"), null);
  assert.equal(sessionForBranch(repo.root, ""), null);
  assert.equal(sessionForBranch(repo.root, "main"), null);
});

test("同一分支有多个客户端会话时取最近活动的一条，而不是最早开始的一条", (t) => {
  const repo = setup();
  useFixtureDataDir(t, repo);
  const now = Date.now();
  // claude 三天前就接手了这个分支但一直在推进，codex 昨天碰过一次后再没出现。
  writeSession(repo, "claude", "session-a", ["task/a"], { since: now - 3 * DAY, last: now - 2 * 60 * 60 * 1000 });
  writeSession(repo, "codex", "session-b", ["task/a"], { since: now - DAY, last: now - DAY });
  assert.deepEqual(sessionForBranch(repo.root, "task/a"), { client: "claude", session: "session-a" });
});

test("旧记录没有活动时间时退回首次记录时间，超过保留期的记录不参与推断", (t) => {
  const repo = setup();
  useFixtureDataDir(t, repo);
  const now = Date.now();
  writeSession(repo, "claude", "session-legacy", ["task/a"], { since: now - 60 * 60 * 1000 });
  assert.deepEqual(sessionForBranch(repo.root, "task/a"), { client: "claude", session: "session-legacy" });

  writeSession(repo, "codex", "session-old", ["task/b"], { since: now - 31 * DAY, last: now - 31 * DAY });
  assert.equal(sessionForBranch(repo.root, "task/b"), null);
});

test("时间戳缺失、非法或来自未来的记录不参与推断", (t) => {
  const repo = setup();
  useFixtureDataDir(t, repo);
  const dir = join(repo.env.HARNESS_DATA_DIR, "sessions");
  mkdirSync(dir, { recursive: true });
  const key = (client, session) => createHash("sha256").update(`${client}:${session}`).digest("hex").slice(0, 32);
  writeFileSync(join(dir, `${key("claude", "future")}.json`), JSON.stringify({
    client: "claude",
    session: "future",
    branches: { "task/a": { since: new Date(Date.now() + DAY).toISOString(), last: new Date(Date.now() + DAY).toISOString() } },
  }));
  writeFileSync(join(dir, `${key("claude", "garbage")}.json`), JSON.stringify({
    client: "claude",
    session: "garbage",
    branches: { "task/a": { since: "not-a-date", last: "not-a-date" } },
  }));
  assert.equal(sessionForBranch(repo.root, "task/a"), null);
});

test("损坏的记录与形状不符的客户端标识都被忽略，读取失败不影响返回", (t) => {
  const repo = setup();
  useFixtureDataDir(t, repo);
  const dir = join(repo.env.HARNESS_DATA_DIR, "sessions");
  mkdirSync(dir, { recursive: true });
  const key = (client, session) => createHash("sha256").update(`${client}:${session}`).digest("hex").slice(0, 32);
  writeFileSync(join(dir, `${key("broken", "broken")}.json`), "{ 半截 JSON");
  writeSession(repo, "Claude Code!", "bad-client", ["task/a"], { clientField: "Claude Code!" });
  assert.equal(sessionForBranch(repo.root, "task/a"), null);

  writeSession(repo, "claude", "good", ["task/a"]);
  assert.deepEqual(sessionForBranch(repo.root, "task/a"), { client: "claude", session: "good" });
});

test("会话记录缺少可用会话标识时保留客户端，会话标识为空", (t) => {
  const repo = setup();
  useFixtureDataDir(t, repo);
  writeSession(repo, "claude", "missing", ["task/a"], { sessionField: null });
  writeSession(repo, "codex", "blank", ["task/b"], { sessionField: "   " });
  assert.deepEqual(sessionForBranch(repo.root, "task/a"), { client: "claude", session: null });
  assert.deepEqual(sessionForBranch(repo.root, "task/b"), { client: "codex", session: null });
});

test("反查只读：会话目录不存在时返回空且不创建目录", (t) => {
  const repo = setup();
  useFixtureDataDir(t, repo);
  assert.equal(existsSync(repo.env.HARNESS_DATA_DIR), false);
  assert.equal(sessionForBranch(repo.root, "task/a"), null);
  assert.equal(existsSync(join(repo.env.HARNESS_DATA_DIR, "sessions")), false);
});

test("同一分支再次活动时刷新活动时间并按十分钟节流", (t) => {
  const repo = setup();
  useFixtureDataDir(t, repo);
  const since = Date.now() - 3 * DAY;
  const stale = Date.now() - 2 * 60 * 60 * 1000;
  const file = writeSession(repo, "claude", "refresh", ["task/a"], { since, last: stale });

  noteBranch(repo, "claude", "refresh", "task/a");
  const state = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(state.branches["task/a"].since, new Date(since).toISOString(), "首次记录时间保持不变");
  assert.ok(Date.now() - Date.parse(state.branches["task/a"].last) < 60 * 1000, "活动时间已经刷新");

  const refreshed = state.branches["task/a"].last;
  noteBranch(repo, "claude", "refresh", "task/a");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).branches["task/a"].last, refreshed, "十分钟内不重复写文件");
});

test("merge 交付通知按会话记录带上客户端与会话名称", () => {
  const repo = setup();
  const requests = captureNotifications(repo);
  const configDir = join(repo.root, "..", "claude-config");
  // 合并通知以主 Worktree 路径作为 cwd，标题目录按同一路径编码。
  const projectDir = mainWorktreeRoot(repo.root).replace(/[^A-Za-z0-9]/g, "-");
  const sessionDir = join(configDir, "projects", projectDir, "merge-client");
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, "custom-title.json"), JSON.stringify({ customTitle: "交付会话名称" }));
  repo.env.CLAUDE_CONFIG_DIR = configDir;
  const head = task(repo);
  noteBranch(repo, "claude", "merge-client", "task/a");

  const merged = repo.cli("merge", "--branch", "task/a");
  assert.equal(merged.status, 0, output(merged));
  assert.match(merged.stdout, new RegExp(head.slice(0, 10)));
  assert.equal(requests().length, 1);
  const [notice] = requests();
  assert.equal(notice.kind, "delivered");
  assert.equal(notice.client, "claude");
  assert.equal(notice.session, "交付会话名称");
  assert.match(notice.text, /客户端：claude/);
  assert.match(notice.text, /会话：交付会话名称/);
  assert.doesNotMatch(notice.text, /merge-client/);
});

test("merge 交付通知从会话所在 Linked Worktree 读取会话名称", () => {
  const repo = setup();
  const requests = captureNotifications(repo);
  const taskDir = linkedTask(repo, "task/a");
  const configDir = join(repo.root, "..", "claude-config-worktree");
  // 会话从 Linked Worktree 启动，Claude 按该目录编码存放标题；合并通知仍以主 Worktree 路径为 cwd。
  const projectDir = taskDir.replace(/[^A-Za-z0-9]/g, "-");
  const sessionDir = join(configDir, "projects", projectDir, "session-1");
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, "custom-title.json"), JSON.stringify({ customTitle: "Worktree 会话名称" }));
  repo.env.CLAUDE_CONFIG_DIR = configDir;
  const head = agentCommit(repo, taskDir, { "src/a.js": "a\n" });
  writeReview(repo, head, "approve");

  const merged = repo.cli("merge", "--branch", "task/a");
  assert.equal(merged.status, 0, output(merged));
  assert.equal(requests().length, 1);
  const [notice] = requests();
  assert.equal(notice.kind, "delivered");
  assert.equal(notice.client, "claude");
  assert.equal(notice.session, "Worktree 会话名称");
  assert.match(notice.text, /会话：Worktree 会话名称/);
  assert.doesNotMatch(notice.text, /session-1/);
});

test("没有会话记录时 merge 通知不带客户端与会话字段", () => {
  const repo = setup();
  const requests = captureNotifications(repo);
  task(repo);

  const merged = repo.cli("merge", "--branch", "task/a");
  assert.equal(merged.status, 0, output(merged));
  assert.equal(requests().length, 1);
  const [notice] = requests();
  assert.equal(notice.client, undefined);
  assert.equal(notice.session, "");
  assert.doesNotMatch(notice.text, /客户端：/);
  assert.doesNotMatch(notice.text, /会话：/);
});

test("会话记录缺少会话标识时 merge 通知只保留客户端字段", () => {
  const repo = setup();
  const requests = captureNotifications(repo);
  repo.env.CLAUDE_CONFIG_DIR = join(repo.root, "..", "claude-config-empty");
  task(repo);
  writeSession(repo, "claude", "missing-session", ["task/a"], { sessionField: null });

  const merged = repo.cli("merge", "--branch", "task/a");
  assert.equal(merged.status, 0, output(merged));
  assert.equal(requests().length, 1);
  const [notice] = requests();
  assert.equal(notice.client, "claude");
  assert.equal(notice.session, "");
  assert.match(notice.text, /客户端：claude/);
  assert.doesNotMatch(notice.text, /会话：/);
});

test("合并后步骤失败的交付通知同样带上客户端与会话标识", () => {
  const repo = setup({ config: { merge: { ...CONFIG.merge, postMergeCommand: ["false"] } } });
  const requests = captureNotifications(repo);
  task(repo);
  noteBranch(repo, "codex", "merge-failed", "task/a");

  const merged = repo.cli("merge", "--branch", "task/a");
  assert.equal(merged.status, 3, output(merged));
  assert.equal(requests().length, 1);
  const [notice] = requests();
  assert.equal(notice.kind, "failed");
  assert.equal(notice.client, "codex");
  assert.equal(notice.session, "merge-failed");
  assert.match(notice.text, /会话：merge-failed/);
});

test("submit 首次就绪的交付通知带上客户端与会话标识", () => {
  const repo = setup({ delivery: GITHUB });
  withRemote(repo);
  fakePlatform(repo);
  const requests = captureNotifications(repo);
  repo.env.CLAUDE_CONFIG_DIR = join(repo.root, "..", "claude-config-empty");
  task(repo);
  noteBranch(repo, "claude", "submit-client", "task/a");

  const submitted = repo.cli("submit", "--branch", "task/a");
  assert.equal(submitted.status, 0, output(submitted));
  assert.equal(requests().length, 1);
  const [notice] = requests();
  assert.equal(notice.kind, "delivered");
  assert.equal(notice.client, "claude");
  assert.equal(notice.session, "submit-client");
  assert.match(notice.text, /客户端：claude/);
  assert.match(notice.text, /会话：submit-client/);
});
