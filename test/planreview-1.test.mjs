import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { fakeClaudes, fakeCodex, git, makeRepo, writeReviewers } from "./helpers.mjs";
import {
  DEFAULT_PLAN_ATTEMPT_TIMEOUT_SECONDS,
  DEFAULT_PLAN_TIMEOUT_SECONDS,
  parsePlanReview,
  DEFAULT_PLAN_MAX_QUERIES,
  PLAN_REVIEW_SCHEMA,
} from "../src/plan/planreview.mjs";
import { extractRefs, isSecretPath } from "../src/plan/refs.mjs";

let repos = [];
afterEach(() => {
  for (const repo of repos) repo.cleanup();
  repos = [];
});

const PLAN_FILES = {
  ".harness/acceptance/task-a.md": "- 验收条目 ACCEPT-TEXT\n",
  "docs/changes/a/spec.md": "SPEC-TEXT\n",
  "docs/changes/a/plan.md": "PLAN-TEXT\n",
};

const HIGH = { severity: "high", category: "failure-path", ref: "docs/changes/a/plan.md", summary: "没写超时", scenario: "评审进程挂起时没有退出路径", suggestion: "补超时处理" };
const LOW = { severity: "low", category: "other", ref: "docs/changes/a/spec.md", summary: "措辞含糊", scenario: "读者可能理解成两种含义" };
const REDUNDANCY = { severity: "low", category: "redundancy", ref: "docs/changes/a/spec.md", summary: "重复说明", scenario: "删除该段后其他方案文件仍保留相同的行为与授权信息" };

function setup(files = PLAN_FILES) {
  const repo = makeRepo();
  repos.push(repo);
  repo.branch("task/a", files);
  git(repo.root, "checkout", "-q", "task/a");
  return repo;
}

/** 记录参数、提示与工作目录的假 claude；touch 指定时模拟评审者改了工作区里的文件。 */
function fakePlanClaude(repo, { structured, touch, events = [], repoToolUses = 0 } = {}) {
  const bin = join(repo.root, "..", "fake-plan-claude.mjs");
  const log = join(repo.root, "..", "plan-call.json");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
const prompt = readFileSync(0, "utf8");
writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), prompt, cwd: process.cwd() }));
${touch ? `writeFileSync(${JSON.stringify(touch)}, "changed\\n");` : ""}
const result = { is_error: false, total_cost_usd: 0.02, structured_output: ${JSON.stringify(structured ?? { findings: [] })}, modelUsage: { sonnet: {} } };
if (process.argv.includes("stream-json")) {
  if (process.argv.includes("Read,Grep,Glob,Bash")) {
    for (let i = 0; i < ${repoToolUses}; i++) {
      process.stdout.write(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", id: "q" + i, input: {} }] } }) + "\\n");
    }
  }
  for (const event of ${JSON.stringify(events)}) process.stdout.write(JSON.stringify(event) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", ...result }) + "\\n");
} else process.stdout.write(JSON.stringify(result));
`,
  );
  chmodSync(bin, 0o755);
  repo.env.HARNESS_REVIEWER_BIN = bin;
  return () => JSON.parse(readFileSync(log, "utf8"));
}

function ledger(repo) {
  const file = join(repo.env.HARNESS_DATA_DIR, "ledger.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}

describe("方案评审", () => {
  test("默认总时限为 20 分钟，单次上限为 10 分钟，读仓库最多 15 次", () => {
    assert.equal(DEFAULT_PLAN_TIMEOUT_SECONDS, 1200);
    assert.equal(DEFAULT_PLAN_ATTEMPT_TIMEOUT_SECONDS, 600);
    assert.equal(DEFAULT_PLAN_MAX_QUERIES, 15);
  });
  test("parsePlanReview 只认完整的发现结构，没有 verdict 字段", () => {
    assert.ok(!("verdict" in PLAN_REVIEW_SCHEMA.properties));
    assert.ok(PLAN_REVIEW_SCHEMA.properties.findings.items.properties.category.enum.includes("redundancy"));
    assert.doesNotThrow(() => parsePlanReview({ findings: [HIGH, LOW, REDUNDANCY] }));
    assert.throws(() => parsePlanReview(null));
    assert.throws(() => parsePlanReview({}), /findings/);
    assert.throws(() => parsePlanReview({ findings: [{ ...HIGH, severity: "urgent" }] }), /severity/);
    assert.throws(() => parsePlanReview({ findings: [{ ...HIGH, category: "mood" }] }), /category/);
    assert.throws(() => parsePlanReview({ findings: [{ ...HIGH, scenario: " " }] }), /scenario/);
  });
  test("提示含三份方案文件，claude 评审者能读仓库但没有写入类工具", () => {
    const repo = setup();
    const call = fakePlanClaude(repo);
    const result = repo.cli("review-plan", "--branch", "task/a");
    assert.equal(result.status, 0, result.stderr);
    const { args, prompt } = call();
    for (const text of ["ACCEPT-TEXT", "SPEC-TEXT", "PLAN-TEXT"]) assert.match(prompt, new RegExp(text));
    const at = (flag) => args[args.indexOf(flag) + 1];
    assert.equal(at("--tools"), "Read,Grep,Glob,Bash");
    assert.equal(at("--permission-mode"), "dontAsk");
    assert.doesNotMatch(at("--tools"), /Edit|Write|NotebookEdit/);
    assert.doesNotMatch(at("--allowedTools"), /Edit|Write|NotebookEdit/);
    const denied = args.slice(args.indexOf("--disallowedTools") + 1);
    assert.ok(denied.some((rule) => /\.env/.test(rule)), "应按文件名屏蔽 .env");
    assert.ok(denied.some((rule) => /\.pem|id_rsa|credentials/.test(rule)), "应按文件名屏蔽密钥类文件");
    const schema = JSON.parse(at("--json-schema"));
    assert.ok(schema.properties.findings && !schema.properties.verdict);
    assert.match(at("--system-prompt"), /方案/);
    assert.match(at("--system-prompt"), /冗余/);
    assert.match(result.stderr, /读仓库/);
  });
  test("high 及以上逐条展示，其余只给数量，--all 才全部展示", () => {
    const repo = setup();
    fakePlanClaude(repo, { structured: { findings: [HIGH, LOW] } });
    const result = repo.cli("review-plan", "--branch", "task/a");
    assert.equal(result.status, 0);
    assert.match(result.stderr, /\[high\].*没写超时/);
    assert.doesNotMatch(result.stderr, /措辞含糊/);
    assert.match(result.stderr, /另有 1 条.*low/);
    const all = repo.cli("review-plan", "--branch", "task/a", "--all");
    assert.match(all.stderr, /措辞含糊/);
  });
  test("不写评审与证据记录，只追加 plan.review 账本事件", () => {
    const repo = setup();
    fakePlanClaude(repo, { structured: { findings: [HIGH, LOW] } });
    assert.equal(repo.cli("review-plan", "--branch", "task/a").status, 0);
    const head = git(repo.root, "rev-parse", "HEAD");
    assert.ok(!existsSync(join(repo.env.HARNESS_DATA_DIR, "review", `${head}.json`)));
    assert.ok(!existsSync(join(repo.env.HARNESS_DATA_DIR, "evidence", `${head}.json`)));
    const events = ledger(repo).filter((item) => item.event === "plan.review");
    assert.equal(events.length, 1);
    assert.equal(events[0].branch, "task/a");
    assert.equal(events[0].findings.high, 1);
    assert.equal(events[0].findings.low, 1);
    assert.equal(events[0].readsRepo, true);
  });
  test("前一个评审者输出不合格时换下一个", () => {
    const repo = setup();
    writeReviewers(repo, {
      preferDifferentModel: false,
      reviewers: [
        { name: "first", client: "claude", model: "bad-model" },
        { name: "second", client: "claude", model: "good-model" },
      ],
    });
    const claudes = fakeClaudes(repo, {
      "bad-model": { mode: "ok", structured: { verdict: "approve" } },
      "good-model": { mode: "ok", structured: { findings: [HIGH] } },
    });
    const result = repo.cli("review-plan", "--branch", "task/a");
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(claudes.calls().map((call) => call.model), ["bad-model", "good-model"]);
    assert.match(result.stderr, /没写超时/);
  });
  test("首个评审者无输出时报告等待，单次超时后在总时限内回退", () => {
    const repo = setup();
    writeReviewers(repo, { reviewers: [
      { name: "slow", client: "command", command: ["sh", "-c", "sleep 60 & wait"] },
      { name: "backup", client: "command", command: [process.execPath, "-e", 'console.log(JSON.stringify({findings: []}))'] },
    ] });
    const result = repo.cli("review-plan", "--branch", "task/a", "--timeout-seconds", "6", "--attempt-timeout-seconds", "10");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /slow.*已运行.*剩余.*尚无过程输出/);
    assert.match(result.stderr, /slow.*单次评审超时/);
    assert.match(result.stderr, /方案评审完成: backup/);
    assert.equal(ledger(repo).find((item) => item.event === "plan.review").reviewer, "backup");
  });
  test("完成行写明客户端、模型、effort 和是否由备选完成，没配 effort 写客户端默认", () => {
    const repo = setup();
    repo.env.ANTHROPIC_BASE_URL = "";
    writeReviewers(repo, {
      preferDifferentModel: false,
      reviewers: [
        { name: "first", client: "claude", model: "bad-model", effort: "max" },
        { name: "second", client: "claude", model: "good-model" },
      ],
    });
    fakeClaudes(repo, {
      "bad-model": { mode: "ok", structured: { verdict: "approve" } },
      "good-model": { mode: "ok", structured: { findings: [] } },
    });
    const result = repo.cli("review-plan", "--branch", "task/a");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /方案评审完成: second \/ claude \/ good-model \/ effort 客户端默认，由备选完成，可读仓库/);

    writeReviewers(repo, { reviewers: [{ name: "only", client: "claude", model: "good-model", effort: "max" }] });
    const single = repo.cli("review-plan", "--branch", "task/a");
    assert.match(single.stderr, /方案评审完成: only \/ claude \/ good-model \/ effort max，可读仓库/);
    assert.doesNotMatch(single.stderr, /由备选完成/);
  });
  test("codex 没配模型时完成行不留空模型位", () => {
    const repo = setup();
    repo.env.ANTHROPIC_BASE_URL = "";
    fakeCodex(repo, { findings: [] });
    writeReviewers(repo, { reviewers: [{ name: "codex", client: "codex" }] });
    const result = repo.cli("review-plan", "--branch", "task/a");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /方案评审完成: codex \/ effort 客户端默认，可读仓库/);
    assert.doesNotMatch(result.stderr, /codex\(codex, \)/);
  });
  test("明确失败时立即切换到备选，不等待单次时限", () => {
    const repo = setup();
    writeReviewers(repo, { reviewers: [
      { name: "first", client: "command", command: [process.execPath, "-e", "process.stderr.write('failed'); process.exit(1)"] },
      { name: "backup", client: "command", command: [process.execPath, "-e", "console.log(JSON.stringify({findings: []}))"] },
    ] });
    const result = repo.cli("review-plan", "--branch", "task/a", "--timeout-seconds", "6", "--attempt-timeout-seconds", "5");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /first 失败，换下一个/);
    assert.doesNotMatch(result.stderr, /单次评审超时/);
    assert.match(result.stderr, /方案评审完成: backup/);
  });
  test("只为一次回退预留时间，不按全部候选者均分", () => {
    const repo = setup();
    const failingCommand = [process.execPath, "-e", "process.exit(1)"];
    writeReviewers(repo, { reviewers: [
      { name: "first", client: "command", command: failingCommand },
      { name: "second", client: "command", command: failingCommand },
      { name: "third", client: "command", command: failingCommand },
    ] });
    const result = repo.cli("review-plan", "--branch", "task/a", "--timeout-seconds", "6", "--attempt-timeout-seconds", "10");
    assert.equal(result.status, 1);
    const starts = result.stderr.split("\n").filter((line) => line.includes("开始评审者"));
    assert.equal(starts.length, 3);
    assert.match(starts[0], /本次时限 3 秒/);
    assert.match(starts[1], /本次时限 6 秒/);
    assert.match(starts[2], /本次时限 6 秒/);
  });
  test("总时限耗尽时给出明确原因，且不写成功事件", () => {
    const repo = setup();
    writeReviewers(repo, { reviewers: [
      { name: "slow", client: "command", command: ["sh", "-c", "exec sleep 60"] },
    ] });
    const result = repo.cli("review-plan", "--branch", "task/a", "--timeout-seconds", "1");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /方案评审总时限耗尽/);
    assert.ok(!ledger(repo).some((item) => item.event === "plan.review"));
  });
  test("Claude 的流式事件显示阶段，结论取自 result，过程内容不输出", () => {
    const repo = setup();
    const call = fakePlanClaude(repo, { structured: { findings: [HIGH] }, events: [
      { type: "system", subtype: "init" },
      { type: "stream_event", event: { type: "message_start" } },
      { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", id: "r1", input: { file_path: "PRIVATE-PATH" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "r1", content: "PRIVATE-CONTENT" }] } },
      { type: "system", subtype: "api_retry", error: "PRIVATE-ERROR" },
    ] });
    const result = repo.cli("review-plan", "--branch", "task/a");
    assert.equal(result.status, 0, result.stderr);
    assert.ok(call().args.includes("stream-json"));
    assert.match(result.stderr, /评审会话已初始化[\s\S]*收到首个模型响应[\s\S]*仓库查询开始（Read）[\s\S]*仓库查询结束（Read）[\s\S]*模型请求重试[\s\S]*方案评审完成/);
    assert.doesNotMatch(result.stderr, /PRIVATE-/);
    assert.match(result.stderr, /没写超时/);
  });
});
