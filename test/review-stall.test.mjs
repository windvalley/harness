import { strict as assert } from "node:assert";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { APPROVE, CONFIG, commit, fakeReviewer, git } from "./helpers.mjs";
import { BRANCH, agentCommit, ledger, linkedTask, setup, stop } from "./stop-shared.mjs";

const REJECT = {
  ...APPROVE,
  findings: [{ severity: "high", file: "src/a.js", summary: "缺少输入校验", scenario: "空输入时出错" }],
};

function status(repo) {
  const result = repo.cli("status", "--branch", BRANCH, "--json");
  return JSON.parse(result.stdout);
}

function verify(repo) {
  const result = repo.cli("verify", "--branch", BRANCH);
  assert.equal(result.status, 0, result.stderr);
}

function review(repo, ...args) {
  const result = repo.cli("review", "--branch", BRANCH, "--json", ...args);
  return { ...result, record: JSON.parse(result.stdout) };
}

test("分支达到连续拒绝阈值后又提交新修复，不能退回自动评审循环", () => {
  const repo = setup({ project: { ".harness/config.json": { ...CONFIG, review: { ...CONFIG.review, consecutiveRejects: 2 } } } });
  const dir = linkedTask(repo);
  const main = git(repo.root, "rev-parse", "main");
  fakeReviewer(repo, REJECT);

  agentCommit(repo, dir, { "src/a.js": "export const a = 1;\n" });
  verify(repo);
  assert.equal(review(repo).record.consecutiveRejects, 1);
  agentCommit(repo, dir, { "src/a.js": "export const a = 2;\n" });
  verify(repo);
  const last = review(repo).record;
  assert.equal(last.consecutiveRejects, 2);
  assert.ok(status(repo).codes.includes("review_stalled"));

  // 模拟 Agent 在等待人决定之前又提交了一轮修复，新的 HEAD 没有正式评审。
  const head = agentCommit(repo, dir, { "src/a.js": "export const a = 3;\n" });
  const beforeVerify = status(repo);
  const firstStop = stop(repo);
  const missingEvidence = review(repo, "--fresh");
  assert.equal(missingEvidence.status, 1);
  assert.equal(missingEvidence.record.code, "evidence_missing", "补评仍须先有当前提交的有效证据");
  verify(repo);
  const afterVerify = status(repo);
  const secondStop = stop(repo, { active: true });
  assert.deepEqual({
    beforeVerify: beforeVerify.codes,
    afterVerify: afterVerify.codes,
    firstDecision: firstStop?.decision ?? "allow",
    secondDecision: secondStop?.decision ?? "allow",
  }, {
    beforeVerify: ["evidence_missing", "review_stalled"],
    afterVerify: ["review_stalled"],
    firstDecision: "allow",
    secondDecision: "allow",
  });
  assert.match(firstStop.systemMessage, /当前提交.*不能豁免/);
  assert.equal(afterVerify.ready, false);
  assert.equal(afterVerify.reviewStall.reviewedCommit, last.reviewedCommit);
  assert.equal(afterVerify.reviewStall.canWaive, false);
  const detail = afterVerify.steps.find((step) => step.id === "review").detail;
  assert.ok(detail.includes(last.reviewedCommit.slice(0, 10)) && detail.includes(head.slice(0, 10)));
  assert.doesNotMatch(detail, /waive.*--yes/);

  const promptFile = join(repo.root, "..", "prompt.log");
  const prompts = readFileSync(promptFile, "utf8");
  const blocked = review(repo);
  assert.equal(blocked.status, 1);
  assert.equal(blocked.record.code, "review_stalled");
  assert.equal(readFileSync(promptFile, "utf8"), prompts, "普通 review 不调用评审者");

  for (const args of [[], ["--yes"]]) {
    const refused = repo.cli("review", "waive", "--branch", BRANCH, ...args);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /当前提交.*不能豁免/);
  }
  assert.equal(ledger(repo).filter((item) => item.event === "review.waive").length, 0);
  const merge = repo.cli("merge", "--branch", BRANCH);
  assert.notEqual(merge.status, 0);
  assert.match(merge.stderr, /当前提交.*不能豁免/);
  assert.equal(git(repo.root, "rev-parse", "main"), main);

  // 用户明确同意继续时才补评这一份提交；完成正式评审后才允许预览人工豁免。
  const next = review(repo, "--fresh");
  assert.equal(next.record.reviewedCommit, head);
  assert.equal(next.record.consecutiveRejects, 3);
  assert.equal(status(repo).reviewStall.canWaive, true);
  const preview = repo.cli("review", "waive", "--branch", BRANCH);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /连续评审未通过: 3 轮/);
  assert.ok(preview.stdout.includes(`提交: ${head}`), "摘要指明将被豁免的提交");
  assert.equal(ledger(repo).filter((item) => item.event === "review.waive").length, 0);

  const waived = repo.cli("review", "waive", "--branch", BRANCH, "--yes");
  assert.equal(waived.status, 0, waived.stderr);
  assert.equal(status(repo).ready, true);
  assert.equal(status(repo).reviewStall, undefined);
  assert.deepEqual(ledger(repo).filter((item) => item.event === "review.waive").map((item) => item.tree), [head]);
  const merged = repo.cli("merge", "--branch", BRANCH);
  assert.equal(merged.status, 0, merged.stderr);
  assert.equal(git(repo.root, "rev-parse", "main"), head);
});

test("同一提交被拒达到上限，新提交仍待人工决定，正式通过后恢复普通流程", () => {
  const repo = setup();
  const dir = linkedTask(repo);
  fakeReviewer(repo, REJECT);
  agentCommit(repo, dir, { "src/a.js": "export const a = 1;\n" });
  verify(repo);
  assert.equal(review(repo).record.sameCommitRejects, 1);
  assert.equal(review(repo, "--fresh").record.sameCommitRejects, 2);
  assert.equal(review(repo, "--fresh").record.sameCommitRejects, 3);
  assert.ok(status(repo).codes.includes("review_stalled"));

  agentCommit(repo, dir, { "src/a.js": "export const a = 2;\n" });
  verify(repo);
  const pending = status(repo);
  assert.ok(pending.codes.includes("review_stalled"));
  assert.equal(pending.reviewStall.sameCommit, 3);
  assert.equal(pending.reviewStall.canWaive, false);

  fakeReviewer(repo, APPROVE);
  assert.equal(review(repo, "--exploratory").record.outcome, "exploratory");
  assert.ok(status(repo).codes.includes("review_stalled"), "探索性评审不会清除停滞");
  const resumed = review(repo, "--fresh");
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(resumed.record.consecutiveRejects, 0);
  assert.equal(resumed.record.sameCommitRejects, 0);
  assert.equal(status(repo).ready, true);
  assert.match(stop(repo).reason, /还没有合并/);

  agentCommit(repo, dir, { "src/a.js": "export const a = 3;\n" });
  verify(repo);
  assert.ok(status(repo).codes.includes("review_missing"));
  assert.match(stop(repo).reason, /下一步 harness review --branch task\/a/);
  fakeReviewer(repo, REJECT);
  assert.equal(review(repo).record.consecutiveRejects, 1);
});

test("已交付后复用分支名，不继承旧任务的评审停滞与阻断发现", () => {
  const repo = setup({ project: { ".harness/config.json": { ...CONFIG, review: { ...CONFIG.review, consecutiveRejects: 1 } } } });
  fakeReviewer(repo, REJECT);
  repo.branch(BRANCH, { "src/a.js": "export const a = 1;\n" });
  verify(repo);
  assert.equal(review(repo).record.consecutiveRejects, 1);
  assert.ok(status(repo).codes.includes("review_stalled"));
  assert.equal(repo.cli("review", "waive", "--branch", BRANCH).status, 0);
  assert.equal(repo.cli("review", "waive", "--branch", BRANCH, "--yes").status, 0);
  const merged = repo.cli("merge", "--branch", BRANCH);
  assert.equal(merged.status, 0, merged.stderr);
  git(repo.root, "branch", "-d", BRANCH);
  repo.branch(BRANCH, { "src/a.js": "export const a = 2;\n" });
  verify(repo);
  assert.ok(status(repo).codes.includes("review_missing"));
  assert.equal(status(repo).reviewStall, undefined);
  const next = review(repo).record;
  assert.equal(next.consecutiveRejects, 1);
  assert.equal(next.findings[0].rounds, 1);
  assert.match(status(repo).steps.find((step) => step.id === "review").detail, /近几轮阻断数 1；/);
});

test("无效签名的历史与当前评审不能成为豁免依据", () => {
  const repo = setup({ project: { ".harness/config.json": { ...CONFIG, review: { ...CONFIG.review, consecutiveRejects: 1 } } } });
  const head = repo.branch(BRANCH, { "src/a.js": "export const a = 1;\n" });
  fakeReviewer(repo, REJECT);
  verify(repo);
  assert.equal(review(repo).record.consecutiveRejects, 1);
  const data = repo.env.HARNESS_DATA_DIR;
  const invalidate = (file) => {
    const record = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...record, consecutiveRejects: record.consecutiveRejects + 1 }));
  };
  invalidate(join(data, "review", `${head}.json`));
  const stalled = status(repo);
  assert.ok(stalled.codes.includes("review_stalled"), "有效历史仍可作为人工交接的依据");
  assert.equal(stalled.reviewStall.canWaive, false);
  const preview = repo.cli("review", "waive", "--branch", BRANCH);
  assert.equal(preview.status, 1);
  assert.match(preview.stderr, /签名不匹配/);
  assert.equal(repo.cli("review", "waive", "--branch", BRANCH, "--yes").status, 1);

  const history = join(data, "review-history");
  for (const file of readdirSync(history)) invalidate(join(history, file));
  assert.ok(status(repo).codes.includes("review_missing"), "不信任签名无效的历史状态");
  assert.equal(status(repo).reviewStall, undefined);
  assert.equal(repo.cli("review", "waive", "--branch", BRANCH, "--yes").status, 1);
  assert.notEqual(repo.cli("merge", "--branch", BRANCH).status, 0);
  assert.equal(ledger(repo).filter((item) => item.event === "review.waive").length, 0);
  assert.equal(review(repo).record.consecutiveRejects, 1, "重评从有效历史重新计数");
});

test("主分支前进仍使人工豁免失效，不能把等待人工决定当成可交付", () => {
  const repo = setup({ project: { ".harness/config.json": { ...CONFIG, review: { ...CONFIG.review, consecutiveRejects: 1 } } } });
  const dir = linkedTask(repo);
  fakeReviewer(repo, REJECT);
  agentCommit(repo, dir, { "src/a.js": "export const a = 1;\n" });
  verify(repo);
  review(repo);
  assert.equal(repo.cli("review", "waive", "--branch", BRANCH).status, 0);
  assert.equal(repo.cli("review", "waive", "--branch", BRANCH, "--yes").status, 0);
  assert.equal(status(repo).ready, true);
  const main = commit(repo.root, "docs: 主分支前进\n\n- 补充说明", { "main.txt": "main\n" });
  const stale = status(repo);
  assert.equal(stale.ready, false);
  assert.ok(stale.codes.includes("review_waiver_stale"));
  const stopped = stop(repo);
  assert.equal(stopped.decision ?? "allow", "allow");
  assert.match(stopped.systemMessage, /人工豁免已经失效/);
  const refused = repo.cli("merge", "--branch", BRANCH);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /review_waiver_stale/);
  assert.equal(git(repo.root, "rev-parse", "main"), main);
});
