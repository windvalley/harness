import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { APPROVE, commit, fakeReviewer, git, makeRepo, write, writeReview } from "./helpers.mjs";
import { planChecks, reusableChecks, verifyConfigProblems } from "../src/verify/verify.mjs";
import { environmentDigests } from "../src/verify/environment.mjs";

let repos = [];

/** 主分支上改检查配置：模拟另一个已合入的任务改了 verify.json。 */
export function changeMainChecks(repo, checks) {
  const verifyJson = JSON.parse(readFileSync(join(repo.root, ".harness/verify.json"), "utf8"));
  verifyJson.checks = checks(verifyJson.checks);
  commit(repo.root, "chore(harness): 调整检查\n\n- 修改检查配置\n- 模拟其他任务合入", {
    ".harness/verify.json": `${JSON.stringify(verifyJson, null, 2)}\n`,
  });
}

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
export const verifyWith = (checks) => ({ version: 1, docOnly: { match: [], exclude: [] }, checks, fullSuiteTriggers: { paths: [] } });
export const evidenceOf = (repo, branch) =>
  JSON.parse(readFileSync(join(repo.env.HARNESS_DATA_DIR, "evidence", `${git(repo.root, "rev-parse", branch)}.json`), "utf8"));
