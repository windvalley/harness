import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { APPROVE, CONFIG, commit, fakeReviewer, git, makeRepo, sh, write, writeReview } from "./helpers.mjs";
import { branchRuleErrorAt } from "../src/policy/branch-name.mjs";

export const MESSAGE = "feat(demo): 调整示例\n\n- 增加示例文件\n- 补充对应说明";
export const RULE = {
  id: "branch-name",
  kind: "branch-name",
  pattern: "^(feature|fix|docs|refactor|test|chore)/[a-z0-9]+(?:-[a-z0-9]+)*$",
  example: "feature/add-policy-check",
  reason: "任务分支名称必须符合项目分支规范",
  fix: "使用类型前缀和小写 kebab-case 任务描述",
};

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

export function setup({ rule = RULE, disabled = [], config = {}, verify } = {}) {
  const repo = makeRepo({
    project: {
      ".harness/config.json": { ...CONFIG, ...config },
      ".harness/policy.json": { version: 1, presets: ["secrets", "git-safety", "gate-self"], disabled, rules: [rule] },
      ...(verify ? { ".harness/verify.json": verify } : {}),
    },
  });
  repos.push(repo);
  return repo;
}

export function hookCommit(repo, branch) {
  git(repo.root, "checkout", "-q", "-b", branch);
  write(repo.root, "probe.txt", "probe\n");
  git(repo.root, "add", "probe.txt");
  return sh(repo.root, "git", ["commit", "-q", "-m", MESSAGE], repo.env);
}

export function codexShell(repo, cmd, { cwd = repo.root, workdir } = {}) {
  const payload = { cwd, tool_name: "exec_command", tool_input: { cmd, workdir } };
  const result = sh(repo.root, join(repo.root, ".harness/bin/harness"), ["hook", "--client", "codex"], repo.env, JSON.stringify(payload));
  assert.equal(result.status, 0, result.stderr);
  return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : { permissionDecision: "allow" };
}

export function assertDenied(result, code = "bad_branch_name") {
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, new RegExp(code));
}

export function withRemote(repo) {
  const base = join(repo.root, "..");
  const remote = join(base, "remote.git");
  const result = sh(base, "git", ["init", "-q", "--bare", "-b", "main", remote], repo.env);
  assert.equal(result.status, 0, result.stderr);
  const url = "https://code.example.com/acme/demo.git";
  git(repo.root, "remote", "add", "origin", url);
  git(repo.root, "config", `url.${remote}.insteadOf`, url);
  git(repo.root, "push", "-q", "origin", "main");
  const bin = join(base, "platform-bin");
  const calls = join(base, "platform-calls.txt");
  mkdirSync(bin);
  write(repo.root, "../platform-bin/gh", `#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
export const args = process.argv.slice(2);
export const opt = (name) => args[args.indexOf(name) + 1];
export const body = ${JSON.stringify(join(base, "pr-body.md"))};
export const url = "https://code.example.com/acme/demo/pull/1";
appendFileSync(${JSON.stringify(calls)}, args.join(" ") + "\\n");
if (args[0] === "pr" && args[1] === "list") {
  const requests = [];
  if (existsSync(body)) {
    const headRefName = opt("--head");
    const headRefOid = execFileSync("git", ["--git-dir", ${JSON.stringify(remote)}, "rev-parse", "refs/heads/" + headRefName], { encoding: "utf8" }).trim();
    requests.push({ number: 1, url, body: readFileSync(body, "utf8"), state: "OPEN", headRefName, headRefOid, baseRefName: opt("--base"), isCrossRepository: false });
  }
  process.stdout.write(JSON.stringify(requests));
} else if (args[0] === "pr" && args[1] === "create") {
  writeFileSync(body, readFileSync(0, "utf8"));
  process.stdout.write(url + "\\n");
} else process.exit(99);
`);
  chmodSync(join(bin, "gh"), 0o755);
  repo.env.PATH = `${bin}:${process.env.PATH}`;
  return { remote, calls };
}
