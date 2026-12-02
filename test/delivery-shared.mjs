import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { APPROVE, CONFIG, PACKAGE_ROOT, commit, fakeReviewer, git, makeRepo, sh, write, writeReview } from "./helpers.mjs";
import { packageVersion } from "../src/install/managed.mjs";
import { sectionBody } from "../src/delivery/submit.mjs";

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

export const GITHUB = { mode: "remote", remote: "origin", provider: "github" };
export const GITLAB = { mode: "remote", remote: "origin", provider: "gitlab" };

export function setup({ delivery, config = {}, ...opts } = {}) {
  const repo = makeRepo({
    ...opts,
    project: { ".harness/config.json": { ...CONFIG, ...config, ...(delivery ? { delivery } : {}) }, ...(opts.project ?? {}) },
  });
  repos.push(repo);
  return repo;
}

// 远程地址写成平台地址，由 url.insteadOf 把 git 的读写重定向到本地裸仓库：
// harness 从配置原值识别平台仓库，git 推送与取得仍走真实的本地仓库，不联网。
export const PLATFORM_URL = "https://code.example.com/acme/demo.git";

/** 本地裸仓库充当远程，推送与取得都走真实的 git。 */
export function withRemote(repo) {
  const remote = join(repo.root, "..", "remote.git");
  const created = sh(join(repo.root, ".."), "git", ["init", "-q", "--bare", "-b", "main", remote], repo.env);
  assert.equal(created.status, 0, created.stderr);
  git(repo.root, "remote", "add", "origin", PLATFORM_URL);
  git(repo.root, "config", `url.${remote}.insteadOf`, PLATFORM_URL);
  git(repo.root, "push", "-q", "origin", "main");
  return remote;
}

export function remoteRef(remote, ref) {
  const result = sh(remote, "git", ["--git-dir", remote, "rev-parse", "--verify", "--quiet", ref]);
  return result.status === 0 ? result.stdout.trim() : null;
}

/** 模拟平台上把主分支快进到某个已推送的提交。 */
export function platformFastForward(remote, sha) {
  const result = sh(remote, "git", ["--git-dir", remote, "update-ref", "refs/heads/main", sha]);
  assert.equal(result.status, 0, result.stderr);
}

let cloneSeq = 0;

/** 拆分后的用例共用递增序号，避免同名临时目录。 */
export function nextCloneSeq() {
  return cloneSeq++;
}
/** 模拟其他人在平台上合入的提交：另开一个克隆提交后推送到远程主分支，返回新提交。 */
export function remoteCommit(repo, remote, files, message = "feat(other): 平台合入\n\n- 其他人的改动\n- 已在平台合并") {
  const dir = join(repo.root, "..", `clone-${cloneSeq++}`);
  const cloned = sh(join(repo.root, ".."), "git", ["clone", "-q", remote, dir]);
  assert.equal(cloned.status, 0, cloned.stderr);
  for (const [rel, content] of Object.entries(files)) write(dir, rel, content);
  const id = ["-c", "user.name=other", "-c", "user.email=other@example.com", "-c", "commit.gpgsign=false"];
  for (const args of [["add", "-A"], [...id, "commit", "-q", "-m", message], ["push", "-q", "origin", "main"]]) {
    const result = sh(dir, "git", args);
    assert.equal(result.status, 0, result.stderr);
  }
  return sh(dir, "git", ["rev-parse", "HEAD"]).stdout.trim();
}

export const FAKE_PLATFORM = (stateFile, logFile) => `#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
const bin = basename(process.argv[1]);
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ bin, args }) + "\\n");
const state = existsSync(${JSON.stringify(stateFile)}) ? JSON.parse(readFileSync(${JSON.stringify(stateFile)}, "utf8")) : { next: 1, items: [] };
const save = () => writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state, null, 2));
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const stdin = () => readFileSync(0, "utf8");
const action = args[1];
const transient = action === "create" && !state.transientSeen && process.env.FAKE_PLATFORM_TRANSIENT;
const actualHead = (item) => {
  if (item.sha) return item.sha;
  const remote = resolve("../remote.git");
  try {
    return execFileSync("git", ["--git-dir", remote, "rev-parse", "--verify", "--quiet", "refs/heads/" + item.head], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
};
function unavailable() {
  process.stderr.write(bin === "glab" ? "POST https://code.example.com/api/v4/projects/7/merge_requests: 503\\n" : "HTTP 503: Service Unavailable\\n");
  process.exit(1);
}
if (transient) {
  state.transientSeen = true;
  save();
  if (transient === "before") unavailable();
}
if (action === "list" && state.transientSeen && process.env.FAKE_PLATFORM_TRANSIENT === "unread" && !state.readbackFailed) {
  state.readbackFailed = true;
  save();
  unavailable();
}
if (action === "list" && state.transientSeen && process.env.FAKE_PLATFORM_TRANSIENT === "hidden") {
  process.stdout.write("[]");
  process.exit(0);
}
if ((process.env.FAKE_PLATFORM_FAIL || "").split(",").includes(action)) {
  process.stderr.write((process.env.FAKE_PLATFORM_ERROR || bin + " " + action + ": 平台调用失败") + "\\n");
  process.exit(1);
}
if (bin === "gh" && args[0] === "pr") {
  if (action === "list") {
    const items = state.items.filter((i) => i.state === "open" && i.head === opt("--head") && i.base === opt("--base"));
    process.stdout.write(JSON.stringify(items.map((i) => ({ number: i.id, url: i.url, body: i.body, state: "OPEN", headRefName: i.head, headRefOid: actualHead(i), baseRefName: i.base, isCrossRepository: Boolean(i.fork) }))));
  } else if (action === "create") {
    const id = state.next++;
    const url = "https://github.example/acme/demo/pull/" + id;
    state.items.push({ id, url, repo: opt("--repo"), head: opt("--head"), base: opt("--base"), sha: process.env.FAKE_PLATFORM_CREATE_HEAD, title: opt("--title"), body: opt("--body-file") === "-" ? stdin() : "", state: "open" });
    save();
    if (process.env.FAKE_PLATFORM_MOVE_BASE) {
      execFileSync("git", ["--git-dir", resolve("../remote.git"), "update-ref", "refs/heads/" + opt("--base"), process.env.FAKE_PLATFORM_MOVE_BASE]);
    }
    if (transient === "after" || transient === "unread") unavailable();
    process.stdout.write(url + "\\n");
  } else if (action === "edit") {
    const item = state.items.find((i) => String(i.id) === args[2]);
    item.body = opt("--body-file") === "-" ? stdin() : item.body;
    save();
    process.stdout.write(item.url + "\\n");
  } else process.exit(2);
} else if (bin === "glab" && args[0] === "mr") {
  if (action === "list") {
    // 真实 glab 默认输出文本，只有 --output json 才是 JSON。
    if (opt("--output") !== "json") {
      process.stdout.write("Showing 1 open merge request on acme/demo\\n\\n!1  task/a  (main) <- (task/a)\\n");
      process.exit(0);
    }
    const items = state.items.filter((i) => i.state === "open" && i.head === opt("--source-branch") && i.base === opt("--target-branch"));
    process.stdout.write(JSON.stringify(items.map((i) => ({ iid: i.id, web_url: i.url, description: i.body, state: "opened", source_branch: i.head, target_branch: i.base, sha: actualHead(i), source_project_id: i.fork ? 99 : 7, target_project_id: 7 }))));
  } else if (action === "create") {
    const id = state.next++;
    const url = "https://gitlab.example/acme/demo/-/merge_requests/" + id;
    state.items.push({ id, url, repo: opt("--repo"), head: opt("--source-branch"), base: opt("--target-branch"), title: opt("--title"), body: opt("--description"), state: "open" });
    save();
    process.stdout.write(url + "\\n");
  } else if (action === "update") {
    const item = state.items.find((i) => String(i.id) === args[2]);
    item.body = opt("--description");
    save();
    process.stdout.write(item.url + "\\n");
  } else process.exit(2);
} else process.exit(2);
`;

/** 假的 gh 与 glab：按参数维护 PR/MR 状态，记录每次调用，FAKE_PLATFORM_FAIL 指定的动作失败。 */
export function fakePlatform(repo) {
  const base = join(repo.root, "..");
  const dir = join(base, "platform-bin");
  mkdirSync(dir, { recursive: true });
  const stateFile = join(base, "platform.json");
  const logFile = join(base, "platform-calls.jsonl");
  for (const name of ["gh", "glab"]) {
    writeFileSync(join(dir, name), FAKE_PLATFORM(stateFile, logFile));
    chmodSync(join(dir, name), 0o755);
  }
  repo.env.PATH = `${dir}:${process.env.PATH}`;
  return {
    items: () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")).items : []),
    calls: () => (existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []),
    edit(fn) {
      const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { next: 1, items: [] };
      fn(state);
      writeFileSync(stateFile, JSON.stringify(state, null, 2));
    },
  };
}

/** 只含 git、node 和系统基础命令的 PATH，用来模拟平台命令没有安装。 */
export function barePath(repo) {
  const dir = join(repo.root, "..", "bare-bin");
  mkdirSync(dir, { recursive: true });
  const gitBin = sh(repo.root, "sh", ["-c", "command -v git"]).stdout.trim();
  for (const [name, target] of [["git", gitBin], ["node", process.execPath]]) {
    writeFileSync(join(dir, name), `#!/bin/sh\nexec ${JSON.stringify(target)} "$@"\n`);
    chmodSync(join(dir, name), 0o755);
  }
  return `${dir}:/usr/bin:/bin`;
}

export function task(repo, name = "task/a", files = { "src/a.js": "a\n" }) {
  const head = repo.branch(name, files);
  writeReview(repo, head, "approve");
  return head;
}

/** 在已有任务分支上再提交一次，返回新提交。 */
export function extend(repo, name, files, message = "fix(demo): 补充\n\n- 再改一处\n- 补充说明") {
  git(repo.root, "checkout", "-q", name);
  const head = commit(repo.root, message, files);
  git(repo.root, "checkout", "-q", "main");
  return head;
}

export function setDelivery(repo, branch, delivery, extra = {}) {
  git(repo.root, "checkout", "-q", "-b", branch);
  const config = JSON.parse(readFileSync(join(repo.root, ".harness/config.json"), "utf8"));
  const next = { ...config, ...extra };
  if (delivery === null) delete next.delivery;
  else next.delivery = delivery;
  const head = commit(repo.root, "chore(harness): 调整交付方式\n\n- 修改 delivery 配置\n- 合并前由人确认", {
    ".harness/config.json": `${JSON.stringify(next, null, 2)}\n`,
  });
  git(repo.root, "checkout", "-q", "main");
  writeReview(repo, head, "approve");
  return head;
}

export const output = (result) => `${result.stdout}\n${result.stderr}`;

export function submitStop(repo, branch = "task/a") {
  const session_id = "submit-recovery";
  const entry = join(repo.root, ".harness/bin/harness");
  const input = { session_id, cwd: repo.root, tool_name: "Bash", tool_input: { command: `${entry} submit --branch ${branch}` } };
  const noted = sh(repo.root, entry, ["hook", "--client", "claude"], repo.env, JSON.stringify(input));
  assert.equal(noted.status, 0, noted.stderr);
  const stopped = sh(repo.root, entry, ["hook", "--client", "claude", "--event", "stop"], repo.env, JSON.stringify({ session_id, cwd: repo.root }));
  assert.equal(stopped.status, 0, stopped.stderr);
  return JSON.parse(stopped.stdout);
}

export function submitRecord(repo, head) {
  const dir = join(repo.env.HARNESS_DATA_DIR, "submit");
  const records = readdirSync(dir).filter((name) => name.startsWith(`${head}.`) && name.endsWith(".json"));
  assert.equal(records.length, 1);
  return JSON.parse(readFileSync(join(dir, records[0]), "utf8"));
}

// 真实 Git 操作仍访问本地裸仓库，仅在指定阶段注入远端故障。
export function faultGit(repo, remote) {
  const dir = join(repo.root, "..", "git-proxy");
  mkdirSync(dir);
  const gitBin = sh(repo.root, "sh", ["-c", "command -v git"]).stdout.trim();
  const log = join(dir, "push.log");
  const path = join(dir, "git");
  writeFileSync(path, `#!/bin/sh
if [ "$1" = "ls-remote" ] && [ "$FAKE_GIT_READ" = "login" ]; then
  echo "fatal: Authentication failed for 'https://code.example.com/acme/demo.git'" >&2
  exit 128
fi
if [ "$1" = "fetch" ] && [ "$FAKE_GIT_READ" = "permission" ]; then
  echo "fatal: unable to access repository: The requested URL returned error: 403" >&2
  exit 128
fi
if [ "$1" = "push" ] && [ "$2" = "--porcelain" ]; then
  first=
  if [ ! -e ${JSON.stringify(log)} ]; then first=1; fi
  echo push >> ${JSON.stringify(log)}
  if [ "$FAKE_GIT_PUSH" = "always" ] || { [ -n "$first" ] && [ "$FAKE_GIT_PUSH" = "before" ]; }; then
    echo "fatal: Connection reset by peer" >&2
    exit 128
  fi
  ${JSON.stringify(gitBin)} "$@" || exit $?
  if [ -n "$first" ] && [ "$FAKE_GIT_PUSH" = "after" ]; then
    echo "fatal: the remote end hung up unexpectedly" >&2
    exit 128
  fi
  if [ -n "$FAKE_GIT_MOVE_TO" ]; then
    exec ${JSON.stringify(gitBin)} --git-dir ${JSON.stringify(remote)} update-ref refs/heads/task/a "$FAKE_GIT_MOVE_TO"
  fi
  exit 0
fi
exec ${JSON.stringify(gitBin)} "$@"
`);
  chmodSync(path, 0o755);
  repo.env.PATH = `${dir}:${repo.env.PATH}`;
  return () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0;
}
