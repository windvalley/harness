import { strict as assert } from "node:assert";
import { afterEach, describe, test } from "node:test";
import { APPROVE, CONFIG, commit, fakeReviewer, git, makeRepo } from "./helpers.mjs";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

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

export const POLICY = { version: 1, presets: ["secrets", "git-safety", "gate-self", "plan-first"], disabled: [], rules: [] };
export const RISK = { paths: [".github/workflows/**", "deploy/**"], deps: ["**/package-lock.json", "go.mod"] };
export const QUOTE = "可以，开始实施";
export const WORKFLOW = ".github/workflows/ci.yml";
export const code = (lines) => `${Array.from({ length: lines }, (_, i) => `export const v${i} = ${i};`).join("\n")}\n`;
export function ledgerEvents(repo) {
  const file = join(repo.env.HARNESS_DATA_DIR, "ledger.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}
export const acceptanceOf = (branch) => `.harness/acceptance/${branch.replace(/\//g, "-")}.md`;
/** 记录授权需要核心契约；内容与这些风险用例无关。 */
export const contractOf = (branch) => `docs/changes/${branch.replace(/[^0-9A-Za-z._-]+/g, "-")}/contract.md`;
export const CONTRACT_TEXT = "## 目标与主要方案\n\n- 按方案交付\n\n## 验收底线\n\n- 保持现有行为\n";

export function setup({ risk = RISK, policy = POLICY, config = {} } = {}) {
  const base = { ...CONFIG, intent: { ...CONFIG.intent, plan: { maxLines: 5 } }, ...config };
  if (risk !== null) base.risk = risk;
  const repo = makeRepo({ project: { ".harness/config.json": base, ".harness/policy.json": policy } });
  repos.push(repo);
  return repo;
}

/** verify、review 之后尝试合并，返回合并结果。 */
export function landed(repo, branch) {
  fakeReviewer(repo, APPROVE);
  for (const step of ["verify", "review"]) {
    const result = repo.cli(step, "--branch", branch);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
  return repo.cli("merge", "--branch", branch);
}
