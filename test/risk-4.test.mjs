import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { APPROVE, commit, fakeReviewer, git } from "./helpers.mjs";
import { CONTRACT_TEXT, QUOTE, RISK, WORKFLOW, acceptanceOf, code, contractOf, landed, setup } from "./risk-shared.mjs";

describe("风险分级", () => {
  test("只有授权没有确认时，验证评审通过后仍报 risk_unconfirmed", () => {
    const repo = setup();
    const branch = "feat/both3";
    repo.branch(branch, { "src/big.js": code(10), [WORKFLOW]: "name: ci\n", [acceptanceOf(branch)]: "- 大改动\n", [contractOf(branch)]: CONTRACT_TEXT });
    landed(repo, branch);
    assert.equal(repo.cli("approve", "--branch", branch, "--yes", "--note", QUOTE).status, 0);
    const refused = repo.cli("merge", "--branch", branch);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /risk_unconfirmed/);
    assert.match(refused.stderr, /验证和评审门禁均已满足/);
  });
  test("同时缺授权和确认时一次说全，先授权后确认各自满足才放行", () => {
    const repo = setup();
    const branch = "feat/both2";
    repo.branch(branch, { "src/big.js": code(10), [WORKFLOW]: "name: ci\n", [acceptanceOf(branch)]: "- 大改动\n", [contractOf(branch)]: CONTRACT_TEXT });
    const refused = landed(repo, branch);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /plan_unapproved/);
    assert.match(refused.stderr, /另外还差人确认高风险改动.*harness confirm --branch feat\/both2/s, "授权被拒时同时说明还差确认");
    const status = repo.cli("status", "--branch", branch).stdout;
    assert.match(status, /待实施授权/);
    assert.match(status, /风险改动待确认/);
  });
  test("验证失败时不先请人确认风险改动", () => {
    const repo = setup();
    repo.branch("feat/ci-bad", { [WORKFLOW]: "name: ci\n" });
    fakeReviewer(repo, APPROVE);
    const refused = repo.cli("merge", "--branch", "feat/ci-bad", "--dry-run");
    assert.notEqual(refused.status, 0);
    assert.doesNotMatch(refused.stderr, /risk_unconfirmed/, "还没有评审记录时不该先问人");
  });
  test("risk.exclude 里的路径不算敏感，只改它们的分支自动放行", () => {
    const repo = setup({ risk: { ...RISK, exclude: ["deploy/**/*.md", "**/testdata/**"] } });
    repo.branch("docs/deploy", { "deploy/README.md": "说明\n", "pkg/testdata/Dockerfile": "FROM x\n" });
    const merged = landed(repo, "docs/deploy");
    assert.equal(merged.status, 0, merged.stderr);
    repo.branch("feat/deploy", { "deploy/run.sh": "echo\n", "deploy/README.md": "改\n" });
    const refused = landed(repo, "feat/deploy");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /risk_unconfirmed/);
    assert.match(refused.stderr, /deploy\/run\.sh/);
    assert.doesNotMatch(refused.stderr, /deploy\/README\.md/, "被排除的文件不进风险信号");
  });
  test("risk.exclude 写错形状时按需要人确认处理", () => {
    const repo = setup({ risk: { ...RISK, exclude: "deploy/**" } });
    repo.branch("feat/small", { "src/a.js": code(2) });
    const refused = landed(repo, "feat/small");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /风险配置无效/);
  });
});
