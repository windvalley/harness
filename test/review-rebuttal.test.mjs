import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { APPROVE, CONFIG, commit, fakeReviewer, git, makeRepo } from "./helpers.mjs";
import { parseRebuttal, REBUTTAL_MAX_CHARS } from "../src/review/rebuttal.mjs";
import { reviewBranch } from "../src/review/review.mjs";

let repos = [];
afterEach(() => {
  for (const repo of repos) repo.cleanup();
  repos = [];
});
const setup = (options = {}) => {
  const repo = makeRepo(options);
  repos.push(repo);
  return repo;
};

// 与 repo.cli() 使用同一套隔离数据目录和密钥。
async function withRepoEnv(repo, task) {
  const saved = Object.fromEntries(Object.keys(repo.env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, repo.env);
  try {
    return await task();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const REJECT = {
  ...APPROVE,
  verdict: "reject",
  findings: [
    { severity: "high", file: "src/a.js", summary: "删除成员组没有校验运维空间", scenario: "同时删除两个空间的同名成员组时越权清理" },
    { severity: "medium", file: "src/b.js", summary: "命名不一致", scenario: "阅读时容易误解" },
  ],
};

function stubReviewer(structured, prompts = []) {
  return ({ prompt }) => {
    prompts.push(prompt);
    return { structured, costUsd: 0, backend: "command", reviewer: { name: "stub", client: "command" } };
  };
}

function rebuttalFile(repo, entries) {
  const path = join(repo.root, "..", "rebuttal.json");
  writeFileSync(path, JSON.stringify({ rebuttals: entries }, null, 2));
  return path;
}

async function rejectOnce(repo, branch) {
  const reviewer = stubReviewer(REJECT);
  return withRepoEnv(repo, () => reviewBranch({ cwd: repo.root, branch, reviewer, log: () => {} }));
}

describe("实现方申辩", () => {
  test("上一轮阻断发现带编号，按编号写申辩后评审材料带上申辩与引用文件", async () => {
    const repo = setup();
    repo.branch("task/a", { "src/a.js": "export const a = 1;\n" });
    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    const first = await rejectOnce(repo, "task/a");
    assert.equal(first.verdict, "reject");
    const key = first.findings.find((item) => item.severity === "high").findingKey;
    assert.match(key, /^f-[0-9a-f]{16}$/);

    const path = rebuttalFile(repo, [{
      findingKey: key,
      reason: "成员组只属于一个运维空间，不存在跨空间同名组",
      evidence: "src/a.js 的调用方先按 space_id 过滤，表结构里 group_id 唯一",
      references: ["src/a.js"],
    }]);
    const prompts = [];
    const reviewer = stubReviewer(APPROVE, prompts);
    const record = await withRepoEnv(repo, () => reviewBranch({ cwd: repo.root, branch: "task/a", reviewer, log: () => {}, fresh: true, rebuttalPath: path }));
    assert.equal(record.verdict, "approve");
    assert.deepEqual(record.rebuttal.reviewedCommit, first.reviewedCommit);
    assert.equal(prompts.length, 1);
    const prompt = prompts[0];
    assert.match(prompt, /## 实现方申辩/);
    assert.match(prompt, new RegExp(`发现 ${key}`));
    assert.match(prompt, /申辩理由: 成员组只属于一个运维空间/);
    assert.match(prompt, /申辩引用: src\/a\.js/);
    assert.match(prompt, /#### src\/a\.js/);
    assert.match(prompt, /export const a = 1/);
    assert.match(prompt, /不是证据，也不能当作放行依据/);
    assert.match(prompt, /rebuttalNote/);
  });

  test("申辩没让评审者改变结论时保留原发现，并在记录里留下复核位置", async () => {
    const repo = setup();
    repo.branch("task/a", { "src/a.js": "export const a = 1;\n" });
    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    const first = await rejectOnce(repo, "task/a");
    const high = first.findings.find((item) => item.severity === "high");
    const path = rebuttalFile(repo, [{ findingKey: high.findingKey, reason: "不该成立", evidence: "没有依据" }]);
    const kept = {
      ...APPROVE,
      verdict: "reject",
      findings: [{ severity: "high", file: high.file, summary: high.summary, scenario: high.scenario, rebuttalNote: "申辩没有给出数据约束依据，场景仍然可达" }],
    };
    const reviewer = stubReviewer(kept);
    const record = await withRepoEnv(repo, () => reviewBranch({ cwd: repo.root, branch: "task/a", reviewer, log: () => {}, fresh: true, rebuttalPath: path }));
    assert.equal(record.verdict, "reject");
    assert.equal(record.findings.length, 1);
    assert.equal(record.findings[0].findingKey, high.findingKey);
    assert.equal(record.findings[0].rebuttalNote, "申辩没有给出数据约束依据，场景仍然可达");
    assert.equal(record.findings[0].rounds, 2);
    const status = repo.cli("status", "--branch", "task/a", "--json");
    const summary = JSON.parse(status.stdout);
    assert.ok(summary.reviewRejects >= 1);
  });

  test("申辩复核后不再报告的发现标为已复核，不进入待复核清单", async () => {
    const repo = setup();
    repo.branch("task/a", { "src/a.js": "export const a = 1;\n" });
    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    const first = await rejectOnce(repo, "task/a");
    const high = first.findings.find((item) => item.severity === "high");
    const medium = first.findings.find((item) => item.severity === "medium");
    const path = rebuttalFile(repo, [{ findingKey: high.findingKey, reason: "已有唯一约束", evidence: "表结构唯一索引" }]);
    const reviewer = stubReviewer(APPROVE);
    const record = await withRepoEnv(repo, () => reviewBranch({ cwd: repo.root, branch: "task/a", reviewer, log: () => {}, fresh: true, rebuttalPath: path }));
    assert.equal(record.verdict, "approve");
    const accepted = record.findingHistory.find((item) => item.findingKey === high.findingKey);
    assert.equal(accepted.status, "rebuttal_accepted");
    // 没被申辩的旧发现仍然待复核，不随复核通过一起消失。
    assert.deepEqual(record.findingHistory.filter((item) => item.status === "pending_recheck").map((item) => item.findingKey), [medium.findingKey]);
    const status = JSON.parse(repo.cli("status", "--branch", "task/a", "--json").stdout);
    assert.ok(status.steps.some((step) => step.id === "review:rebuttal" && step.state === "info"));
  });

  test("申辩只针对上一轮阻断发现，新问题仍计为拒绝", async () => {
    const repo = setup();
    repo.branch("task/a", { "src/a.js": "export const a = 1;\n" });
    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    const first = await rejectOnce(repo, "task/a");
    const high = first.findings.find((item) => item.severity === "high");
    const path = rebuttalFile(repo, [{ findingKey: high.findingKey, reason: "已核对", evidence: "唯一约束" }]);
    const fresh_ = {
      ...APPROVE,
      verdict: "reject",
      findings: [{ severity: "critical", file: "src/c.js", summary: "新发现的越权", scenario: "直接调用接口时越权" }],
    };
    const reviewer = stubReviewer(fresh_);
    const record = await withRepoEnv(repo, () => reviewBranch({ cwd: repo.root, branch: "task/a", reviewer, log: () => {}, fresh: true, rebuttalPath: path }));
    assert.equal(record.verdict, "reject");
    assert.ok(record.rejectionReasons.includes("rebuttal_scope_mismatch"));
  });

  test("没有上一轮拒绝、编号对不上或引用文件不存在时拒绝申辩，不调用评审者", async () => {
    const repo = setup();
    repo.branch("task/a", { "src/a.js": "export const a = 1;\n" });
    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    let calls = 0;
    const reviewer = (options) => {
      calls += 1;
      return stubReviewer(APPROVE)(options);
    };
    const missing = rebuttalFile(repo, [{ findingKey: `f-${"1".repeat(16)}`, reason: "r", evidence: "e" }]);
    await assert.rejects(withRepoEnv(repo, () => reviewBranch({ cwd: repo.root, branch: "task/a", reviewer, log: () => {}, rebuttalPath: missing })), /没有上一轮正式评审/);
    assert.equal(calls, 0);

    await rejectOnce(repo, "task/a");
    const unknown = rebuttalFile(repo, [{ findingKey: `f-${"2".repeat(16)}`, reason: "r", evidence: "e" }]);
    await assert.rejects(withRepoEnv(repo, () => reviewBranch({ cwd: repo.root, branch: "task/a", reviewer, log: () => {}, fresh: true, rebuttalPath: unknown })), (error) => {
      assert.equal(error.code, "rebuttal_unknown_finding");
      assert.match(error.message, /可用的编号/);
      assert.equal(error.preflight, true);
      return true;
    });
    assert.equal(calls, 0);

    const first = await rejectOnce(repo, "task/a");
    const high = first.findings.find((item) => item.severity === "high");
    const badRef = rebuttalFile(repo, [{ findingKey: high.findingKey, reason: "r", evidence: "e", references: ["src/missing.js"] }]);
    await assert.rejects(withRepoEnv(repo, () => reviewBranch({ cwd: repo.root, branch: "task/a", reviewer, log: () => {}, fresh: true, rebuttalPath: badRef })), /不存在/);
    assert.equal(calls, 0);
  });

  test("申辩文件做结构校验，不认识的字段与密钥类引用直接拒绝", () => {
    const key = `f-${"a".repeat(16)}`;
    assert.throws(() => parseRebuttal(""), /空的/);
    assert.throws(() => parseRebuttal("[]"), /顶层必须是对象/);
    assert.throws(() => parseRebuttal(JSON.stringify({ rebuttals: [] })), /非空数组/);
    assert.throws(() => parseRebuttal(JSON.stringify({ rebuttals: [{ findingKey: key, reason: "r", evidence: "e", extra: 1 }] })), /不认识的字段 extra/);
    assert.throws(() => parseRebuttal(JSON.stringify({ rebuttals: [{ findingKey: "nope", reason: "r", evidence: "e" }] })), /findingKey/);
    assert.throws(() => parseRebuttal(JSON.stringify({ rebuttals: [{ findingKey: key, reason: " ", evidence: "e" }] })), /reason/);
    assert.throws(() => parseRebuttal(JSON.stringify({ rebuttals: [{ findingKey: key, reason: "r", evidence: "e", references: ["/etc/passwd"] }] })), /相对路径/);
    assert.throws(() => parseRebuttal(JSON.stringify({ rebuttals: [{ findingKey: key, reason: "r", evidence: "e", references: ["../secret.txt"] }] })), /相对路径/);
    assert.throws(() => parseRebuttal(JSON.stringify({ rebuttals: [{ findingKey: key, reason: "r", evidence: "e", references: [".env.local"] }] })), /密钥或凭据/);
    const entries = Array.from({ length: 21 }, (_, i) => ({ findingKey: `f-${String(i).padStart(16, "0")}`, reason: "r", evidence: "e" }));
    assert.throws(() => parseRebuttal(JSON.stringify({ rebuttals: entries })), /超过 20 条/);
    assert.throws(() => parseRebuttal("x".repeat(REBUTTAL_MAX_CHARS + 1)), /字符上限/);
    const parsed = parseRebuttal(JSON.stringify({ rebuttals: [{ findingKey: key, reason: " r ", evidence: " e ", references: ["src/a.js"] }] }));
    assert.deepEqual(parsed.entries[0], { findingKey: key, reason: "r", evidence: "e", references: ["src/a.js"] });
  });

  test("同一提交已有记录时附新申辩要求 --fresh，避免旧记录冒充复核结果", async () => {
    const repo = setup();
    repo.branch("task/a", { "src/a.js": "export const a = 1;\n" });
    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    const first = await rejectOnce(repo, "task/a");
    const high = first.findings.find((item) => item.severity === "high");
    const path = rebuttalFile(repo, [{ findingKey: high.findingKey, reason: "r", evidence: "e" }]);
    // 同一提交用 --fresh 复核这份申辩，评审者维持原发现；随后不加 --fresh 再附同一份申辩应被复用。
    const kept = { ...REJECT, findings: [high] };
    const reviewer = stubReviewer(kept);
    const reviewed = await withRepoEnv(repo, () => reviewBranch({ cwd: repo.root, branch: "task/a", reviewer, log: () => {}, fresh: true, rebuttalPath: path }));
    assert.equal(reviewed.verdict, "reject");
    const reused = await withRepoEnv(repo, () => reviewBranch({ cwd: repo.root, branch: "task/a", reviewer, log: () => {}, rebuttalPath: path }));
    assert.equal(reused.reviewedCommit, reviewed.reviewedCommit);

    // 换一份内容不同的申辩时，旧记录不含它，必须重评。
    const other = rebuttalFile(repo, [{ findingKey: high.findingKey, reason: "另一个理由", evidence: "另一份依据" }]);
    await assert.rejects(withRepoEnv(repo, () => reviewBranch({ cwd: repo.root, branch: "task/a", reviewer, log: () => {}, rebuttalPath: other })), (error) => {
      assert.equal(error.code, "rebuttal_not_reviewed");
      return true;
    });
  });
});
