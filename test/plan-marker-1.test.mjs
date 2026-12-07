import { strict as assert } from "node:assert";
import { afterEach, describe, test } from "node:test";
import { CONFIG, commit, fakeReviewer, git, writeReview } from "./helpers.mjs";
import { setup } from "./merge-shared.mjs";

let repos = [];
afterEach(() => {
  for (const repo of repos) repo.cleanup();
  repos = [];
});

const PLAN_POLICY = { version: 1, presets: ["secrets", "git-safety", "gate-self", "plan-first"], disabled: [], rules: [] };
const QUOTE = "可以，开始实施";
const CONTRACT_TEXT = "## 目标与主要方案\n\n- 登录成功后进入首页\n\n## 验收底线\n\n- 保留现有会话\n";
const code = (lines) => `${Array.from({ length: lines }, (_, i) => `export const v${i} = ${i};`).join("\n")}\n`;

function planRepo() {
  const repo = setup({ project: { ".harness/config.json": { ...CONFIG, intent: { ...CONFIG.intent, plan: { maxLines: 5 } } }, ".harness/policy.json": PLAN_POLICY } });
  repos.push(repo);
  return repo;
}

function prepare(repo, branch) {
  fakeReviewer(repo, { verdict: "approve", requirementFit: { rating: "met", evidence: "ok" }, engineeringQuality: { rating: "good", evidence: "ok" }, findings: [] });
  for (const step of ["verify", "review"]) {
    const result = repo.cli(step, "--branch", branch);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
}

describe("任务分级按核心契约判定", () => {
  test("只写实施方案的小改动属于直接实施，不要求实施授权", () => {
    const repo = planRepo();
    repo.branch("task/plan", { "docs/changes/login/plan.md": "# 实施方案\n", "src/a.js": "a\n" });
    assert.match(repo.cli("status", "--branch", "task/plan").stdout, /\[ok\] plan: 属于直接实施的范围/);
    prepare(repo, "task/plan");
    const merged = repo.cli("merge", "--branch", "task/plan");
    assert.equal(merged.status, 0, merged.stderr);
  });

  test("写了核心契约就要实施授权，只写实施方案不需要", () => {
    const repo = planRepo();
    repo.branch("task/contract", {
      "docs/changes/login/contract.md": CONTRACT_TEXT,
      ".harness/acceptance/task-contract.md": "- 登录成功后进入首页\n",
      "src/a.js": "a\n",
    });
    const status = repo.cli("status", "--branch", "task/contract").stdout;
    assert.match(status, /\[FAIL\] plan: 分支写了核心授权契约 docs\/changes\/login\/contract\.md/);
    assert.match(status, /待实施授权/);
    prepare(repo, "task/contract");
    const refused = repo.cli("merge", "--branch", "task/contract");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /plan_unapproved/);
    assert.match(refused.stderr, /分支写了核心授权契约/);
    assert.equal(repo.cli("approve", "--branch", "task/contract", "--yes", "--note", QUOTE).status, 0);
    const merged = repo.cli("merge", "--branch", "task/contract");
    assert.equal(merged.status, 0, merged.stderr);
  });

  test("删除既有核心契约同样按先方案后实施处理，不能靠删除绕过授权", () => {
    const repo = planRepo();
    const contract = "docs/changes/login/contract.md";
    commit(repo.root, "docs(login): 先有契约\n\n- 契约已在主分支\n- 作为删除的起点", { [contract]: CONTRACT_TEXT });
    git(repo.root, "checkout", "-q", "-b", "task/drop");
    git(repo.root, "rm", "-q", contract);
    const bypass = { ...repo.env, HARNESS_MAIN_BYPASS: "1" };
    git(repo.root, "commit", "-q", "--no-verify", "-m", "docs(login): 删除契约\n\n- 删除核心契约\n- 不应降为直接实施", bypass);
    git(repo.root, "checkout", "-q", "main");
    const head = git(repo.root, "rev-parse", "task/drop");
    writeReview(repo, head, "approve");
    const status = repo.cli("status", "--branch", "task/drop").stdout;
    assert.match(status, /分支删除或改名了核心授权契约/);
    const refused = repo.cli("merge", "--branch", "task/drop");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /plan_unapproved/);
  });

  test("分支里新增后又删除的核心契约，顶端看不到也按先方案后实施处理", () => {
    const repo = planRepo();
    const contract = "docs/changes/login/contract.md";
    git(repo.root, "checkout", "-q", "-b", "task/transient");
    const bypass = { ...repo.env, HARNESS_MAIN_BYPASS: "1" };
    commit(repo.root, "docs(login): 临时写契约\n\n- 写一份契约\n- 之后删掉", { [contract]: CONTRACT_TEXT });
    git(repo.root, "rm", "-q", contract);
    git(repo.root, "commit", "-q", "--no-verify", "-m", "docs(login): 撤回契约\n\n- 删除临时契约\n- 不应降为直接实施", bypass);
    git(repo.root, "checkout", "-q", "main");
    writeReview(repo, git(repo.root, "rev-parse", "task/transient"), "approve");
    const status = repo.cli("status", "--branch", "task/transient").stdout;
    assert.match(status, /分支删除或改名了核心授权契约/);
  });

  test("改名核心契约同样按先方案后实施处理", () => {
    const repo = planRepo();
    const contract = "docs/changes/login/contract.md";
    commit(repo.root, "docs(login): 先有契约\n\n- 契约已在主分支\n- 作为改名的起点", { [contract]: CONTRACT_TEXT });
    git(repo.root, "checkout", "-q", "-b", "task/rename");
    git(repo.root, "mv", contract, "docs/changes/login/contract-old.md");
    const bypass = { ...repo.env, HARNESS_MAIN_BYPASS: "1" };
    git(repo.root, "commit", "-q", "--no-verify", "-m", "docs(login): 改名契约\n\n- 改名核心契约\n- 同样按方案任务处理", bypass);
    git(repo.root, "checkout", "-q", "main");
    writeReview(repo, git(repo.root, "rev-parse", "task/rename"), "approve");
    const status = repo.cli("status", "--branch", "task/rename").stdout;
    assert.match(status, /分支删除或改名了核心授权契约|分支写了核心授权契约/);
    const refused = repo.cli("merge", "--branch", "task/rename");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /plan_unapproved/);
  });

  test("超过阈值仍按代码行数判定，纯空白与改名不计入", () => {
    const repo = planRepo();
    repo.branch("task/space", { "src/a.js": code(5) });
    git(repo.root, "checkout", "-q", "task/space");
    commit(repo.root, "feat(demo): 原样改名\n\n- 只改文件名\n- 不该计入行数", { "src/original.js": "export const a = 1;\n" });
    git(repo.root, "mv", "src/original.js", "src/renamed.js");
    const bypass = { ...repo.env, HARNESS_MAIN_BYPASS: "1" };
    git(repo.root, "commit", "-q", "--no-verify", "-m", "refactor(demo): 改名\n\n- 原样改名\n- 不改内容", bypass);
    git(repo.root, "checkout", "-q", "main");
    const status = repo.cli("status", "--branch", "task/space").stdout;
    // 5 行代码加 1 行文件，改名按 0 行算；阈值 5 已在基线分支单独验证，这里看不算改名。
    assert.match(status, /代码改动 6 行/);
  });

  test("写了自定义方案标记时，标记命中按方案标记处理", () => {
    const repo = setup({
      project: {
        ".harness/config.json": { ...CONFIG, intent: { ...CONFIG.intent, plan: { maxLines: 5, markers: ["design/**/brief.md"] } } },
        ".harness/policy.json": PLAN_POLICY,
      },
    });
    repos.push(repo);
    repo.branch("task/design", { "design/api/brief.md": "# 方案\n", "src/a.js": "a\n" });
    const status = repo.cli("status", "--branch", "task/design").stdout;
    assert.match(status, /分支写了先方案后实施的方案标记 design\/api\/brief\.md/);
  });
});
