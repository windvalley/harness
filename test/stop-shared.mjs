import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { APPROVE, CONFIG, commit, commitWith, fakeReviewer, git, makeRepo, sh, write, writeReview } from "./helpers.mjs";

let repos = [];

/** 拆分后的用例把夹具登记进共享清理队列。 */
export function register(repo) {
  repos.push(repo);
  return repo;
}
afterEach(() => {
  for (const repo of repos) repo.cleanup();
  repos = [];
});

export function setup(opts = {}) {
  const repo = makeRepo(opts);
  repos.push(repo);
  return repo;
}

export const SESSION = "session-1";
export const BRANCH = "task/a";

/** 任务 Worktree 建在主 Worktree 旁边；会话停在主 Worktree，用绝对路径去那里干活，和真实使用一致。 */
export function linkedTask(repo, branch = BRANCH) {
  const dir = join(realpathSync(repo.root), "..", branch.replace(/\//g, "-"));
  git(repo.root, "worktree", "add", "-q", "-b", branch, dir, "main");
  return dir;
}

export function hook(repo, client, args, payload) {
  return sh(repo.root, join(repo.root, ".harness/bin/harness"), ["hook", "--client", client, ...args], repo.env, JSON.stringify(payload));
}

/** 客户端在 PreToolUse 上调用门禁，载荷带会话标识。 */
export function toolCall(repo, call, { client = "claude", session = SESSION } = {}) {
  const payload = { session_id: session, cwd: repo.root, hook_event_name: "PreToolUse", ...call };
  const result = hook(repo, client, [], payload);
  assert.equal(result.status === 0 || client === "codex", true, result.stderr);
  return result;
}

export const writeCall = (path, content = "x\n") => ({ tool_name: "Write", tool_input: { file_path: path, content } });
export const bashCall = (command) => ({ tool_name: "Bash", tool_input: { command } });

/** 客户端在 Stop 上调用收尾检查，返回解析后的输出（放行时为 null）。 */
export function stop(repo, { client = "claude", session = SESSION, active = false } = {}) {
  const payload = { session_id: session, cwd: repo.root, hook_event_name: "Stop", stop_hook_active: active, transcript_path: null };
  const result = hook(repo, client, ["--event", "stop"], payload);
  assert.equal(result.status, 0, result.stderr);
  const text = result.stdout.trim();
  return text ? JSON.parse(text) : null;
}

/** 在任务 Worktree 里写文件并提交，经过门禁的方式与 Agent 相同。 */
export function agentCommit(repo, dir, files, message = "feat(demo): 调整示例\n\n- 增加示例文件\n- 补充对应说明") {
  for (const [rel, content] of Object.entries(files)) {
    toolCall(repo, writeCall(join(dir, rel), content));
    write(dir, rel, content);
  }
  toolCall(repo, bashCall(`cd ${dir} && git add -A && git commit -m "${message.split("\n")[0]}"`));
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

export function ledger(repo) {
  const file = join(repo.env.HARNESS_DATA_DIR, "ledger.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}
