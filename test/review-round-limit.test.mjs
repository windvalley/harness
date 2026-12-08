import { strict as assert } from "node:assert";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { GITHUB, extend, fakePlatform, remoteRef, setup as setupDelivery, withRemote } from "./delivery-shared.mjs";
import { APPROVE, CONFIG, fakeReviewer, git } from "./helpers.mjs";
import { BRANCH, agentCommit, linkedTask, setup, stop } from "./stop-shared.mjs";

const REJECT = {
  ...APPROVE,
  findings: [{ severity: "high", file: "src/a.js", summary: "缺少输入校验", scenario: "空输入时出错" }],
};

function setupLimit(consecutiveRejects, { config = {}, project = {} } = {}) {
  return setup({ project: {
    ".harness/config.json": { ...CONFIG, review: { ...CONFIG.review, consecutiveRejects }, ...config },
    ...project,
  } });
}

function status(repo) {
  const result = repo.cli("status", "--branch", BRANCH, "--json");
  assert.ok(result.stdout, result.stderr);
  const state = JSON.parse(result.stdout);
  assert.equal(result.status, state.ready ? 0 : 1, result.stderr);
  return state;
}

function verify(repo) {
  const result = repo.cli("verify", "--branch", BRANCH);
  assert.equal(result.status, 0, result.stderr);
}

function review(repo, ...args) {
  const result = repo.cli("review", "--branch", BRANCH, "--json", ...args);
  assert.ok(result.stdout, result.stderr);
  return { ...result, record: JSON.parse(result.stdout) };
}

test("关闭评审门禁后，缺少评审和已有正式拒绝均不影响 Stop 与合并", () => {
  const merge = { ...CONFIG.merge, requireReview: false };
  const repo = setup({ project: { ".harness/config.json": { ...CONFIG, merge } } });
  const dir = linkedTask(repo);
  const head = agentCommit(repo, dir, { "src/a.js": "export const a = 1;\n" });
  assert.deepEqual(status(repo).codes, ["evidence_missing"], "关闭评审不关闭验证");
  verify(repo);

  const missing = status(repo);
  assert.equal(missing.steps.find((step) => step.id === "review").state, "skip");
  assert.deepEqual(missing.codes, []);
  const next = stop(repo);
  assert.equal(next?.decision, "block");
  assert.match(next.reason, /下一步 harness merge --branch task\/a/);

  // 仍然可以主动评审，但已有拒绝也不能重新打开门禁。
  fakeReviewer(repo, REJECT);
  assert.equal(review(repo).record.verdict, "reject");
  assert.equal(status(repo).ready, true);
  const afterReject = stop(repo);
  assert.equal(afterReject?.decision, "block");
  assert.match(afterReject.reason, /下一步 harness merge --branch task\/a/);
  const merged = repo.cli("merge", "--branch", BRANCH);
  assert.equal(merged.status, 0, merged.stderr);
  assert.equal(git(repo.root, "rev-parse", "main"), head);
  assert.equal(stop(repo)?.decision, undefined);
});

test("达到评审轮次上限前拒绝交付，达到后不打断会话，合并时汇报拒绝原因", () => {
  const repo = setupLimit(2);
  const dir = linkedTask(repo);
  const main = git(repo.root, "rev-parse", "main");
  fakeReviewer(repo, REJECT);

  agentCommit(repo, dir, { "src/a.js": "export const a = 1;\n" });
  verify(repo);
  assert.equal(review(repo).record.consecutiveRejects, 1);
  assert.deepEqual(status(repo).codes, ["review_rejected"]);
  assert.match(stop(repo).reason, /按评审发现修复/);
  assert.match(repo.cli("merge", "--branch", BRANCH).stderr, /review_blocked/);
  assert.equal(git(repo.root, "rev-parse", "main"), main);

  const head = agentCommit(repo, dir, { "src/a.js": "export const a = 2;\n" });
  verify(repo);
  const last = review(repo);
  assert.equal(last.status, 1, "达到上限的正式评审仍然返回拒绝");
  assert.equal(last.record.verdict, "reject");
  assert.equal(last.record.consecutiveRejects, 2);
  assert.deepEqual(last.record.rejectionReasons, ["blocking_findings"]);
  assert.match(last.stderr, /达到.*上限/);
  const ready = status(repo);
  assert.equal(ready.ready, true);
  assert.match(ready.steps.find((step) => step.id === "review").detail, /最近一轮评审者：claude \/ sonnet/);
  const next = stop(repo, { active: true });
  assert.equal(next?.decision, "block");
  assert.match(next.reason, /下一步 harness merge --branch task\/a/);

  const promptFile = join(repo.root, "..", "prompt.log");
  const prompts = readFileSync(promptFile, "utf8");
  assert.equal(review(repo, "--fresh").record.code, "review_limit_reached");
  assert.equal(readFileSync(promptFile, "utf8"), prompts, "达到上限后不再次调用评审者");

  const merged = repo.cli("merge", "--branch", BRANCH);
  assert.equal(merged.status, 0, merged.stderr);
  assert.equal(git(repo.root, "rev-parse", "main"), head);
  assert.match(merged.stderr, /收尾汇报.*评审未通过/);
  assert.match(merged.stderr, /拒绝原因.*blocking_findings/);
  assert.match(merged.stderr, /src\/a\.js.*缺少输入校验/);
  assert.match(merged.stderr, /汇报时写一行代码评审的评审者: claude \/ sonnet/);
  assert.equal(stop(repo)?.decision, undefined);
});

test("review.consecutiveRejects 设为 0 时不设置拒绝上限，评审拒绝持续阻塞交付", () => {
  const repo = setupLimit(0);
  const dir = linkedTask(repo);
  fakeReviewer(repo, REJECT);

  agentCommit(repo, dir, { "src/a.js": "export const a = 1;\n" });
  verify(repo);
  assert.equal(review(repo).record.consecutiveRejects, 1);
  for (let round = 2; round <= 7; round += 1) {
    const result = review(repo, "--fresh");
    assert.equal(result.status, 1);
    assert.equal(result.record.verdict, "reject");
    assert.equal(result.record.consecutiveRejects, round);
  }

  const current = status(repo);
  assert.deepEqual(current.codes, ["review_rejected"]);
  assert.equal(current.reviewLimit, undefined);
  assert.equal(current.reviewRejects, 7);
  const refused = repo.cli("merge", "--branch", BRANCH);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /review_blocked/);
});

test("关闭验证证据门禁不会关闭评审门禁，也不会卡住正式评审预检", () => {
  const merge = { ...CONFIG.merge, requireEvidence: false };
  const repo = setup({ project: { ".harness/config.json": { ...CONFIG, merge } } });
  const head = repo.branch(BRANCH, { "src/a.js": "export const a = 1;\n" });
  assert.deepEqual(status(repo).codes, ["review_missing"]);
  assert.match(repo.cli("merge", "--branch", BRANCH).stderr, /review_missing/);

  fakeReviewer(repo, APPROVE);
  assert.equal(review(repo).record.verdict, "approve");
  assert.equal(status(repo).ready, true);
  const merged = repo.cli("merge", "--branch", BRANCH);
  assert.equal(merged.status, 0, merged.stderr);
  assert.equal(git(repo.root, "rev-parse", "main"), head);
});

test("达到上限后的新提交不补评，但验证与风险确认仍生效", () => {
  const repo = setupLimit(1, {
    config: { risk: { mode: "enforce", paths: ["deploy/**"] } },
    project: { ".harness/verify.json": { version: 1, checks: [{
      id: "unit", tier: "gate", when: ["src/**"],
      cmd: ["node", "-e", "process.exit(Number(require('node:fs').readFileSync('src/a.js', 'utf8').includes('BROKEN')))"],
    }] } },
  });
  const dir = linkedTask(repo);
  const main = git(repo.root, "rev-parse", "main");
  fakeReviewer(repo, REJECT);
  const reviewedCommit = agentCommit(repo, dir, { "src/a.js": "export const a = 1;\n" });
  verify(repo);
  assert.equal(review(repo).record.consecutiveRejects, 1);

  const broken = agentCommit(repo, dir, { "src/a.js": "BROKEN\n", "deploy/settings.json": "{}\n" });
  const missing = status(repo);
  assert.ok(missing.codes.includes("evidence_missing"));
  assert.equal(missing.reviewLimit.reviewedCommit, reviewedCommit);
  assert.equal(missing.reviewLimit.branchCommit, broken);
  assert.match(stop(repo).reason, /下一步 harness verify --branch task\/a/);
  const refused = repo.cli("merge", "--branch", BRANCH);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /verify_failed/);
  assert.doesNotMatch(refused.stderr, /risk_unconfirmed/);
  assert.equal(git(repo.root, "rev-parse", "main"), main);

  const head = agentCommit(repo, dir, { "src/a.js": "export const a = 3;\n" });
  verify(repo);
  assert.deepEqual(status(repo).codes, ["risk_unconfirmed"]);
  const risk = repo.cli("merge", "--branch", BRANCH);
  assert.notEqual(risk.status, 0);
  assert.match(risk.stderr, /risk_unconfirmed/);
  assert.equal(git(repo.root, "rev-parse", "main"), main);

  const confirmed = repo.cli("confirm", "--branch", BRANCH, "--yes");
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.equal(status(repo).ready, true);
  const merged = repo.cli("merge", "--branch", BRANCH);
  assert.equal(merged.status, 0, merged.stderr);
  assert.equal(git(repo.root, "rev-parse", "main"), head);
  assert.ok(merged.stderr.includes(`当前提交 ${head.slice(0, 10)} 尚未评审`));
});

test("只累计实际完成的正式拒绝，--fresh 算新一轮，正式通过清零", () => {
  const repo = setupLimit(3, { config: { stop: { idleBlocks: 1 } } });
  const dir = linkedTask(repo);
  agentCommit(repo, dir, { "src/a.js": "export const a = 1;\n" });
  fakeReviewer(repo, REJECT);
  const promptFile = join(repo.root, "..", "prompt.log");
  assert.equal(review(repo, "--fresh").record.code, "evidence_missing");
  assert.equal(existsSync(promptFile), false, "预检失败没有调用评审者");
  verify(repo);

  const first = review(repo).record;
  assert.equal(first.consecutiveRejects, 1);
  assert.match(stop(repo)?.reason, /按评审发现修复/);
  const prompts = readFileSync(promptFile, "utf8");
  const reused = review(repo).record;
  assert.deepEqual(reused, first);
  assert.equal(readFileSync(promptFile, "utf8"), prompts);
  assert.equal(review(repo, "--fresh").record.consecutiveRejects, 2);
  assert.match(stop(repo, { active: true })?.reason ?? "", /按评审发现修复/, "同一提交的新评审轮次也是进展");

  fakeReviewer(repo, APPROVE);
  const exploratory = review(repo, "--exploratory").record;
  assert.equal(exploratory.verdict, "approve");
  assert.equal(exploratory.consecutiveRejects, undefined);
  assert.equal(review(repo).record.consecutiveRejects, 2, "探索性通过不清零");
  assert.deepEqual(status(repo).codes, ["review_rejected"]);
  assert.equal(status(repo).reviewRejects, 2);
  const released = stop(repo, { active: true });
  assert.equal(released?.decision, undefined);
  assert.match(released?.systemMessage ?? "", /连续拦截 1 次/, "探索性评审和缓存复用不算进展");

  assert.equal(review(repo, "--fresh").record.consecutiveRejects, 0);
  assert.equal(status(repo).ready, true);
  fakeReviewer(repo, REJECT);
  assert.equal(review(repo, "--fresh").record.consecutiveRejects, 1);
  assert.deepEqual(status(repo).codes, ["review_rejected"]);
});

test("同一任务分支的完整引用和短名共享正式评审轮次", () => {
  const repo = setupLimit(2);
  const head = repo.branch(BRANCH, { "src/a.js": "export const a = 1;\n" });
  verify(repo);
  fakeReviewer(repo, REJECT);

  const first = repo.cli("review", "--branch", `refs/heads/${BRANCH}`, "--json");
  assert.equal(first.status, 1, first.stderr);
  assert.equal(JSON.parse(first.stdout).consecutiveRejects, 1);
  assert.equal(review(repo, "--fresh").record.consecutiveRejects, 2);

  const fullStatus = repo.cli("status", "--branch", `refs/heads/${BRANCH}`, "--json");
  assert.equal(fullStatus.status, 0, fullStatus.stderr);
  assert.equal(JSON.parse(fullStatus.stdout).reviewLimit.count, 2);
  const merged = repo.cli("merge", "--branch", BRANCH);
  assert.equal(merged.status, 0, merged.stderr);
  assert.equal(git(repo.root, "rev-parse", "main"), head);
});

test("评审上限必须同时有有效的正式记录和历史签名", () => {
  const repo = setupLimit(1);
  const head = repo.branch(BRANCH, { "src/a.js": "export const a = 1;\n" });
  verify(repo);
  fakeReviewer(repo, REJECT);
  assert.equal(review(repo).record.consecutiveRejects, 1);
  assert.equal(status(repo).ready, true);

  const history = join(repo.env.HARNESS_DATA_DIR, "review-history");
  const [name] = readdirSync(history);
  const record = join(repo.env.HARNESS_DATA_DIR, "review", `${head}.json`);
  for (const [path, code] of [[record, "review_missing"], [join(history, name), "review_rejected"]]) {
    const signed = readFileSync(path, "utf8");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(signed), consecutiveRejects: 99 }));
    assert.deepEqual(status(repo).codes, [code]);
    const merged = repo.cli("merge", "--branch", BRANCH);
    assert.notEqual(merged.status, 0);
    assert.match(merged.stderr, /review_missing|review_blocked/);
    writeFileSync(path, signed);
  }
});

for (const landed of [false, true]) {
  test(landed ? "已合入的同名任务不继承评审上限" : "改写分支丢弃旧提交后不继承评审上限", () => {
    const repo = setupLimit(1);
    const main = git(repo.root, "rev-parse", "main");
    const reviewed = repo.branch(BRANCH, { "src/a.js": "export const a = 1;\n" });
    verify(repo);
    fakeReviewer(repo, REJECT);
    assert.equal(review(repo).record.consecutiveRejects, 1);

    if (landed) {
      const merged = repo.cli("merge", "--branch", BRANCH);
      assert.equal(merged.status, 0, merged.stderr);
      assert.equal(git(repo.root, "rev-parse", "main"), reviewed);
      git(repo.root, "branch", "-d", BRANCH);
    } else {
      git(repo.root, "update-ref", `refs/heads/${BRANCH}`, main, reviewed);
    }
    if (landed) repo.branch(BRANCH, { "src/a.js": "export const a = 2;\n" });
    else extend(repo, BRANCH, { "src/a.js": "export const a = 2;\n" });
    verify(repo);
    assert.deepEqual(status(repo).codes, ["review_missing"]);
    const next = review(repo).record;
    assert.equal(next.consecutiveRejects, 1);
    assert.equal(next.findings[0].rounds, 1);
  });
}

test("远程交付关闭评审后不需要评审记录，平台描述也不声称通过评审", () => {
  const repo = setupDelivery({ delivery: GITHUB, config: { merge: { ...CONFIG.merge, requireReview: false } } });
  const remote = withRemote(repo);
  const platform = fakePlatform(repo);
  const head = repo.branch(BRANCH, { "src/a.js": "export const a = 1;\n" });
  verify(repo);
  assert.equal(status(repo).ready, true);

  const submitted = repo.cli("submit", "--branch", BRANCH);
  assert.equal(submitted.status, 0, submitted.stderr);
  assert.equal(remoteRef(remote, `refs/heads/${BRANCH}`), head);
  assert.match(platform.items()[0].body, /独立评审: 门禁已关闭/);
});

test("远程交付达到评审上限后可提交，拒绝发现只用于本地收尾汇报", () => {
  const repo = setupDelivery({ delivery: GITHUB, config: { review: { ...CONFIG.review, consecutiveRejects: 2 } } });
  const remote = withRemote(repo);
  const platform = fakePlatform(repo);
  const head = repo.branch(BRANCH, { "src/a.js": "export const a = 1;\n" });
  verify(repo);
  fakeReviewer(repo, REJECT);
  assert.equal(review(repo).record.consecutiveRejects, 1);
  const refused = repo.cli("submit", "--branch", BRANCH);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /review_blocked/);
  assert.equal(remoteRef(remote, `refs/heads/${BRANCH}`), null);
  assert.equal(platform.items().length, 0);

  assert.equal(review(repo, "--fresh").record.consecutiveRejects, 2);
  assert.equal(status(repo).ready, true);
  const submitted = repo.cli("submit", "--branch", BRANCH);
  assert.equal(submitted.status, 0, submitted.stderr);
  assert.equal(remoteRef(remote, `refs/heads/${BRANCH}`), head);
  assert.match(submitted.stderr, /收尾汇报.*连续 2 轮评审未通过/);
  assert.match(submitted.stderr, /拒绝原因.*blocking_findings/);
  assert.match(submitted.stderr, /src\/a\.js.*缺少输入校验/);
  assert.match(submitted.stderr, /汇报时写一行代码评审的评审者: claude \/ sonnet/);
  assert.match(platform.items()[0].body, /独立评审: 连续 2 轮评审未通过/);
  assert.doesNotMatch(platform.items()[0].body, /缺少输入校验|空输入时出错/);
});
