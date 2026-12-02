import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { APPROVE, CONFIG, commit, fakeReviewer, git, makeRepo, sh, write } from "./helpers.mjs";
import { writeObligations } from "../src/verify/obligation.mjs";
import { autoCleanDelivered } from "../src/worktree/clean.mjs";

let repos = [];

/** 拆分后的用例把夹具登记进共享清理队列。 */
export function register(repo) {
  repos.push(repo);
  return repo;
}
let children = [];

/** 登记需要强杀的子进程。 */
export function registerChild(child) {
  children.push(child);
  return child;
}
afterEach(() => {
  for (const child of children) child.kill("SIGKILL");
  children = [];
  for (const repo of repos) repo.cleanup();
  repos = [];
});

export function setup(config = CONFIG) {
  const repo = makeRepo({ project: { ".harness/config.json": config } });
  repos.push(repo);
  commit(repo.root, "chore: 忽略本机文件\n\n- 忽略依赖与本机配置", { ".gitignore": ".harness/dsh-plugin/\nnode_modules/\n.env\n" });
  return { repo, root: realpathSync(repo.root) };
}

export const LONG_AGO = "2026-01-01T00:00:00+0000";

/** 建一个任务 Worktree；commits 为真时在分支上提交一次，merged 为真时把分支快进合入 main，old 为真时把创建时间记成很久以前。 */
export function task(repo, root, name, { commits = true, merged = true, old = false } = {}) {
  const path = join(root, "..", name);
  const env = old ? { ...repo.env, GIT_COMMITTER_DATE: LONG_AGO } : repo.env;
  git(repo.root, "worktree", "add", "-q", "-b", `task/${name}`, path, "main", env);
  if (commits) commit(path, `feat(${name}): 改动\n\n- 增加文件`, { [`${name}.txt`]: "x\n" });
  if (commits && merged) git(repo.root, "merge", "-q", "--ff-only", `task/${name}`, { ...repo.env, HARNESS_MAIN_BYPASS: "1" });
  return path;
}

export const clean = (repo, ...args) => repo.cli("worktree", "clean", ...args);
export const branchExists = (repo, name) => sh(repo.root, "git", ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`], repo.env).status === 0;
