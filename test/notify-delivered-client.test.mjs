import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { sessionForBranch } from "../src/stop/session.mjs";
import { CONFIG } from "./helpers.mjs";
import { GITHUB, fakePlatform, output, setup, task, withRemote } from "./delivery-shared.mjs";
import { captureNotifications } from "./notify-shared.mjs";
import { hook } from "./stop-shared.mjs";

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

function writeSession(repo, client, session, branches, { since = Date.now(), last, clientField } = {}) {
  const dir = join(repo.env.HARNESS_DATA_DIR, "sessions");
  mkdirSync(dir, { recursive: true });
  const key = createHash("sha256").update(`${client}:${session}`).digest("hex").slice(0, 32);
  const file = join(dir, `${key}.json`);
  const touched = { since: new Date(since).toISOString() };
  if (last !== undefined) touched.last = new Date(last).toISOString();
  writeFileSync(file, JSON.stringify({
    client: clientField ?? client,
    session,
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

test("按任务分支反查最近活动的会话客户端，未知分支、空分支与主分支返回空", (t) => {
  const repo = setup();
  useFixtureDataDir(t, repo);
  writeSession(repo, "claude", "session-a", ["task/a"]);
  assert.equal(sessionForBranch(repo.root, "task/a"), "claude");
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
  assert.equal(sessionForBranch(repo.root, "task/a"), "claude");
});

test("旧记录没有活动时间时退回首次记录时间，超过保留期的记录不参与推断", (t) => {
  const repo = setup();
  useFixtureDataDir(t, repo);
  const now = Date.now();
  writeSession(repo, "claude", "session-legacy", ["task/a"], { since: now - 60 * 60 * 1000 });
  assert.equal(sessionForBranch(repo.root, "task/a"), "claude");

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
  assert.equal(sessionForBranch(repo.root, "task/a"), "claude");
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

test("merge 交付通知按会话记录带上客户端标识", () => {
  const repo = setup();
  const requests = captureNotifications(repo);
  const head = task(repo);
  noteBranch(repo, "claude", "merge-client", "task/a");

  const merged = repo.cli("merge", "--branch", "task/a");
  assert.equal(merged.status, 0, output(merged));
  assert.match(merged.stdout, new RegExp(head.slice(0, 10)));
  assert.equal(requests().length, 1);
  const [notice] = requests();
  assert.equal(notice.kind, "delivered");
  assert.equal(notice.client, "claude");
  assert.match(notice.text, /客户端：claude/);
});

test("没有会话记录时 merge 通知不带客户端字段", () => {
  const repo = setup();
  const requests = captureNotifications(repo);
  task(repo);

  const merged = repo.cli("merge", "--branch", "task/a");
  assert.equal(merged.status, 0, output(merged));
  assert.equal(requests().length, 1);
  const [notice] = requests();
  assert.equal(notice.client, undefined);
  assert.doesNotMatch(notice.text, /客户端：/);
});

test("合并后步骤失败的交付通知同样带上客户端标识", () => {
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
});

test("submit 首次就绪的交付通知带上客户端标识", () => {
  const repo = setup({ delivery: GITHUB });
  withRemote(repo);
  fakePlatform(repo);
  const requests = captureNotifications(repo);
  task(repo);
  noteBranch(repo, "claude", "submit-client", "task/a");

  const submitted = repo.cli("submit", "--branch", "task/a");
  assert.equal(submitted.status, 0, output(submitted));
  assert.equal(requests().length, 1);
  const [notice] = requests();
  assert.equal(notice.kind, "delivered");
  assert.equal(notice.client, "claude");
  assert.match(notice.text, /客户端：claude/);
});
