import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { APPROVE, CONFIG, commit, fakeReviewer, git, makeRepo } from "./helpers.mjs";
import { verifyConfigProblems } from "../src/verify/verify.mjs";
import { attestCheck } from "../src/verify/attestation.mjs";
import { acceptanceDigest, describeAcceptanceChange, splitAcceptance } from "../src/lib/acceptance.mjs";
import { redact } from "../src/lib/redact.mjs";
import { readdirSync } from "node:fs";
import { PACKAGE_ROOT, sh } from "./helpers.mjs";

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

export const VERIFY = {
  version: 1,
  docOnly: { match: ["docs/**", "**/*.md"], exclude: [] },
  checks: [
    { id: "unit", tier: "gate", when: ["src/**"], cmd: ["node", "-e", "process.exit(0)"] },
    { id: "browser", tier: "extended", when: ["src/**"], reason: "需要真实浏览器", howToVerify: "运行本地浏览器验收" },
    { id: "integrated-smoke", tier: "extended", phase: "post-merge", when: ["src/**"], reason: "需要目标分支集成状态", howToVerify: "在合并后的主 Worktree 运行冒烟测试" },
  ],
  fullSuiteTriggers: { paths: [] },
};

export const ACCEPTANCE = `# 验收清单

## 应该发生

- 本地行为正确。

## 合并后验收

- 主 Worktree 集成后的冒烟测试通过。
`;

export function setup(verify = VERIFY) {
  const repo = makeRepo({ project: { ".harness/verify.json": verify } });
  repos.push(repo);
  return repo;
}

export function task(repo) {
  return repo.branch("task/a", { "src/a.js": "a\n", ".harness/acceptance/task-a.md": ACCEPTANCE });
}

export function extend(repo, files, message = "docs(demo): 补充说明\n\n- 只更新文档\n- 不改检查覆盖文件") {
  git(repo.root, "checkout", "-q", "task/a");
  const head = commit(repo.root, message, files);
  git(repo.root, "checkout", "-q", "main");
  return head;
}

export function attest(repo, check = "browser", content = "224/224 passed\n") {
  const report = join(repo.root, "..", `${check}-report.md`);
  writeFileSync(report, content);
  return repo.cli("attest", "--branch", "task/a", "--check", check, "--command", "run browser acceptance", "--report", report);
}

export function evidence(repo, head) {
  return JSON.parse(readFileSync(join(repo.env.HARNESS_DATA_DIR, "evidence", `${head}.json`), "utf8"));
}

/** 已登记的 attestation 记录，按创建时间排序。 */
export function attestationRecords(repo) {
  const dir = join(repo.env.HARNESS_DATA_DIR, "attestation");
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")))
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

/** 全仓库到期且未关闭的合并后义务，用 CLI 的只读视图核对。 */
export function pendingObligations(repo) {
  const list = repo.cli("status", "--post-merge");
  return { status: list.status, text: list.stdout };
}
