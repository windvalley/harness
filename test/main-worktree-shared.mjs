import { strict as assert } from "node:assert";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { APPROVE, commit, fakeReviewer, git, makeRepo, sh, write } from "./helpers.mjs";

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

export const BASIC = "feat(demo): 增加示例\n\n- 增加一个文件\n- 补充说明";

export const POLICY = {
  version: 1,
  presets: ["secrets", "git-safety", "gate-self", "main-worktree"],
  disabled: [],
  rules: [],
};

/**
 * 启用 main-worktree 预设的仓库，并在主 Worktree 目录下建一个 Linked Worktree，
 * 模拟 Claude Code 把任务 Worktree 放在 .claude/worktrees/ 里、会话却停在主 Worktree 的情形。
 */
export function setup() {
  const repo = makeRepo({ project: { ".harness/policy.json": POLICY } });
  repos.push(repo);
  commit(repo.root, "chore: 忽略任务 Worktree\n\n- 任务 Worktree 放在仓库目录下\n- 不计入主 Worktree 状态", {
    ".gitignore": ".harness/dsh-plugin/\n.claude/worktrees/\n",
  });
  // 临时目录在 macOS 上经过 /var 到 /private/var 的软链，钩子给出的落点是真实路径。
  const root = realpathSync(repo.root);
  const linked = join(root, ".claude/worktrees/task-a");
  git(repo.root, "worktree", "add", "-q", "-b", "task/a", linked, "main");
  return { repo, root, linked };
}

export function claudeHook(repo, payload) {
  return sh(repo.root, join(repo.root, ".harness/bin/harness"), ["hook", "--client", "claude"], repo.env, JSON.stringify(payload));
}
export const writeCall = (cwd, file) => ({ tool_name: "Write", tool_input: { file_path: file, content: "x\n" }, cwd });
export const bashCall = (cwd, command) => ({ tool_name: "Bash", tool_input: { command }, cwd });
