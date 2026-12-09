import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { GITHUB, extend, fakePlatform, output, setup as setupDelivery, withRemote } from "./delivery-shared.mjs";
import { APPROVE, fakeReviewer, sh } from "./helpers.mjs";
import { BRANCH, agentCommit, linkedTask, setup } from "./stop-shared.mjs";

const ACCEPTANCE = ".harness/acceptance/task-a.md";
const UNKNOWN = { ...APPROVE, requirementFit: { rating: "unknown", evidence: "本次 diff 只有文档，无法看出运行时行为" } };

function verify(repo, branch = BRANCH) {
  const result = repo.cli("verify", "--branch", branch);
  assert.equal(result.status, 0, result.stderr);
}

function review(repo, ...args) {
  const result = repo.cli("review", "--branch", BRANCH, "--json", ...args);
  assert.ok(result.stdout, result.stderr);
  return { ...result, record: JSON.parse(result.stdout) };
}

function lastPrompt(repo) {
  const text = readFileSync(join(repo.root, "..", "prompt.log"), "utf8");
  return text.split("\n=====\n").filter(Boolean).at(-1);
}

/** 第一轮：实现提交、验证、评审通过并合入主分支，返回通过时的提交。 */
function firstDelivery(repo, dir) {
  const head = agentCommit(repo, dir, { "src/a.js": "export const a = 1;\n", [ACCEPTANCE]: "## 应该发生\n\n- 看到弹窗\n" });
  verify(repo);
  fakeReviewer(repo, APPROVE);
  assert.equal(review(repo).record.verdict, "approve");
  const merged = repo.cli("merge", "--branch", BRANCH);
  assert.equal(merged.status, 0, merged.stderr);
  return head;
}

describe("增量评审", () => {
  test("已合入且通过的评审之后只评新增改动，并继承既有需求符合度", () => {
    const repo = setup();
    const dir = linkedTask(repo);
    const reviewed = firstDelivery(repo, dir);

    agentCommit(repo, dir, { "docs/notes.md": "# 说明\n\n调整措辞。\n" });
    verify(repo);
    fakeReviewer(repo, UNKNOWN);
    const result = review(repo);
    assert.equal(result.record.verdict, "approve", "验收清单未变化时 unknown 由既有通过结论覆盖");
    assert.equal(result.record.requirementFit.rating, "met");
    assert.match(result.record.requirementFit.evidence, /继承提交/);
    assert.equal(result.record.incremental.inheritedCommit, reviewed);
    assert.equal(result.record.incremental.commits, 1);
    assert.equal(result.record.incremental.acceptanceUnchanged, true);

    const prompt = lastPrompt(repo);
    assert.match(prompt, /## 增量评审/);
    assert.match(prompt, /已合入部分的实现不在本次 diff 里/);
    assert.doesNotMatch(prompt, /src\/a\.js/, "diff 只含已合入之后的新增改动");
    assert.match(prompt, /验收清单在本次增量里没有变化/);

    const status = repo.cli("status", "--branch", BRANCH, "--json");
    const state = JSON.parse(status.stdout);
    assert.equal(state.ready, true);
    assert.match(state.steps.find((step) => step.id === "review").detail, /增量评审（基线/);
  });

  test("合入后验收清单有变化时按变化条目核对，unknown 不被继承", () => {
    const repo = setup();
    const dir = linkedTask(repo);
    firstDelivery(repo, dir);

    agentCommit(repo, dir, { "docs/notes.md": "# 说明\n", [ACCEPTANCE]: "## 应该发生\n\n- 看到弹窗\n- 新增一条运行时行为\n" });
    verify(repo);
    fakeReviewer(repo, UNKNOWN);
    const result = review(repo);
    assert.equal(result.record.verdict, "reject");
    assert.deepEqual(result.record.rejectionReasons, ["requirement_unknown"]);
    assert.equal(result.record.incremental.acceptanceUnchanged, false);
    const prompt = lastPrompt(repo);
    assert.match(prompt, /验收清单在本次增量里有变化/);
    assert.match(prompt, /新增: - 新增一条运行时行为/);
  });

  test("未合入的通过评审不触发增量，新增提交仍按完整 diff 评审", () => {
    const repo = setup();
    const dir = linkedTask(repo);
    agentCommit(repo, dir, { "src/a.js": "export const a = 1;\n" });
    verify(repo);
    fakeReviewer(repo, APPROVE);
    assert.equal(review(repo).record.verdict, "approve");

    agentCommit(repo, dir, { "src/a.js": "export const a = 2;\n" });
    verify(repo);
    const result = review(repo);
    assert.equal(result.record.incremental, undefined);
    const prompt = lastPrompt(repo);
    assert.doesNotMatch(prompt, /## 增量评审/);
    assert.match(prompt, /共 2 个提交/, "完整评审覆盖分支上的全部提交");
  });

  test("--fresh 强制全量重评，不继承既有结论", () => {
    const repo = setup();
    const dir = linkedTask(repo);
    firstDelivery(repo, dir);
    agentCommit(repo, dir, { "docs/notes.md": "# 说明\n" });
    verify(repo);

    fakeReviewer(repo, UNKNOWN);
    const result = review(repo, "--fresh");
    assert.equal(result.record.incremental, undefined);
    assert.equal(result.record.verdict, "reject", "全量重评时 unknown 不再被既有结论覆盖");
    const prompt = lastPrompt(repo);
    assert.doesNotMatch(prompt, /## 增量评审/);
  });

  test("平台以 squash 合入后同样识别已合入，按增量评审", () => {
    const repo = setupDelivery({ delivery: GITHUB });
    const remote = withRemote(repo);
    fakePlatform(repo);
    const head = repo.branch(BRANCH, { "src/a.js": "export const a = 1;\n" });
    verify(repo);
    fakeReviewer(repo, APPROVE);
    assert.equal(review(repo).record.verdict, "approve");
    const submitted = repo.cli("submit", "--branch", BRANCH);
    assert.equal(submitted.status, 0, output(submitted));

    // 平台 squash 合入：新克隆里 squash 分支再推送主分支，原提交不在主分支历史里。
    const dir = join(repo.root, "..");
    const clone = join(dir, "squash-clone");
    assert.equal(sh(dir, "git", ["clone", "-q", remote, clone]).status, 0);
    const id = ["-c", "user.name=platform", "-c", "user.email=platform@example.com", "-c", "commit.gpgsign=false"];
    assert.equal(sh(clone, "git", ["merge", "--squash", `origin/${BRANCH}`]).status, 0);
    assert.equal(sh(clone, "git", [...id, "commit", "-q", "-m", "feat: squash task/a (#1)"]).status, 0);
    assert.equal(sh(clone, "git", ["push", "-q", "origin", "main"]).status, 0);
    assert.equal(repo.cli("sync").status, 0);
    assert.notEqual(sh(repo.root, "git", ["merge-base", "--is-ancestor", head, "main"]).status, 0, "夹具：不是祖先关系");

    extend(repo, BRANCH, { "docs/notes.md": "# 说明\n" });
    verify(repo);
    fakeReviewer(repo, APPROVE);
    const result = review(repo);
    assert.equal(result.record.verdict, "approve");
    assert.equal(result.record.incremental.inheritedCommit, head);
    assert.match(lastPrompt(repo), /## 增量评审/);
    assert.doesNotMatch(lastPrompt(repo), /src\/a\.js/, "squash 合入后只看新增的文档提交");
    const state = repo.cli("status", "--branch", BRANCH, "--json");
    assert.equal(state.status, 0, state.stdout);
    assert.equal(JSON.parse(state.stdout).ready, true, "squash 合入后增量评审不会被 review_stale 误拦");
  });
});
