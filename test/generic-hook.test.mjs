import { strict as assert } from "node:assert";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { CONFIG, git, makeRepo, sh, write } from "./helpers.mjs";
import { captureNotifications } from "./notify-shared.mjs";

let repos = [];
afterEach(() => {
  for (const repo of repos) repo.cleanup();
  repos = [];
});
function setup(opts = {}) {
  const repo = makeRepo(opts);
  repos.push(repo);
  return repo;
}
const call = (repo, payload, ...extra) => sh(repo.root, ".harness/bin/harness".startsWith("/") ? "" : `${repo.root}/.harness/bin/harness`, ["hook", "--client", "generic", ...extra], repo.env, typeof payload === "string" ? payload : JSON.stringify(payload));
const SESSION = "generic-session";

/** 会话经实时拦截写过一个任务分支、工作区里还有未提交的改动，收尾检查应当拦下。 */
function pendingTask(repo, branch = "task/generic") {
  const dir = join(realpathSync(repo.root), "..", branch.replace(/\//g, "-"));
  git(repo.root, "worktree", "add", "-q", "-b", branch, dir, "main");
  assert.equal(call(repo, { kind: "write", path: join(dir, "src/a.js"), content: "a\n", cwd: repo.root, session_id: SESSION, session_name: "通用发布检查" }).status, 0);
  write(dir, "src/a.js", "a\n");
  return dir;
}

describe("通用客户端入口", () => {
  test("统一载荷：被规则禁止的写入退出码 2，原因在 stderr", () => {
    const repo = setup();
    const result = call(repo, { kind: "write", path: "config/server.pem", content: "x" });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /secrets-write|密钥|拦截/);
  });

  test("统一载荷：不违规的调用放行，shell 与 read 也能判定", () => {
    const repo = setup();
    assert.equal(call(repo, { kind: "write", path: "src/a.js", content: "a" }).status, 0);
    assert.equal(call(repo, { kind: "shell", command: "ls" }).status, 0);
    assert.equal(call(repo, { kind: "shell", command: "ls", cwd: "" }).status, 0, "空 cwd 沿用旧的当前目录回退行为");
    assert.equal(call(repo, { kind: "read", path: "config/server.pem" }).status, 2);
  });

  test("载荷不合约定时按失败处理，不静默放行", () => {
    const repo = setup();
    assert.equal(call(repo, { kind: "teleport" }).status, 2);
    assert.equal(call(repo, { kind: "write" }).status, 2);
    assert.equal(call(repo, "不是 JSON").status, 2);
  });

  test("收尾检查：欠交付时退出码 2、原因在 stderr，拦满上限后放行并提示用户", () => {
    const repo = setup({ project: { ".harness/config.json": { ...CONFIG, stop: { idleBlocks: 1 } } } });
    const requests = captureNotifications(repo);
    pendingTask(repo);
    const stopped = { session_id: SESSION, session_name: "通用发布检查", cwd: repo.root };
    const blocked = call(repo, stopped, "--event", "stop");
    assert.equal(blocked.status, 2, "阻止结束用退出码 2，与 Kimi 等客户端的约定一致");
    assert.equal(blocked.stdout, "");
    assert.match(blocked.stderr, /收尾检查/);
    assert.match(blocked.stderr, /task\/generic/);
    assert.match(blocked.stderr, /下一步/);
    const released = call(repo, stopped, "--event", "stop");
    assert.equal(released.status, 0);
    assert.match(released.stdout, /会话没有交付就结束了/);
    assert.equal(requests().length, 1);
    assert.equal(requests()[0].session, "通用发布检查");
    assert.doesNotMatch(requests()[0].text, /generic-session/);
    assert.equal(call(repo, stopped, "--event", "stop").stdout, "", "放行提示只给一次");
  });

  test("收尾检查：没有推进过任务的会话、无效输入都静默放行", () => {
    const repo = setup();
    const unknown = call(repo, { session_id: "unknown", cwd: repo.root }, "--event", "stop");
    assert.equal(unknown.status, 0);
    assert.equal(unknown.stdout, "");
    const invalid = call(repo, "不是 JSON", "--event", "stop");
    assert.equal(invalid.status, 0);
    assert.match(invalid.stdout, /本次放行/);
  });
});
