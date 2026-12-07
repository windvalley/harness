import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { fakeReviewer, git, writeReview } from "./helpers.mjs";
import { extend, setup, task } from "./delivery-shared.mjs";

let repos = [];
afterEach(() => {
  for (const repo of repos) repo.cleanup();
  repos = [];
});

const RISKY = { risk: { paths: [".github/workflows/**", "deploy/**"], deps: [] } };
const UNSAFE = { verdict: "reject", requirementFit: { rating: "partial", evidence: "缺少失败路径" }, engineeringQuality: { rating: "poor", evidence: "边界未覆盖" }, findings: [] };

function riskyRepo() {
  const repo = setup({ config: RISKY });
  repos.push(repo);
  return repo;
}

function prepared(repo, branch) {
  fakeReviewer(repo, { verdict: "approve", requirementFit: { rating: "met", evidence: "ok" }, engineeringQuality: { rating: "good", evidence: "ok" }, findings: [] });
  for (const step of ["verify", "review"]) {
    const result = repo.cli(step, "--branch", branch);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
}

describe("风险确认绑定命中的敏感路径内容", () => {
  test("风险确认后主分支在无关目录前进，确认仍然有效", () => {
    const repo = riskyRepo();
    task(repo, "task/ci", { ".github/workflows/ci.yml": "name: ci\n", "src/a.js": "a\n" });
    prepared(repo, "task/ci");
    assert.match(repo.cli("merge", "--branch", "task/ci").stderr, /risk_unconfirmed/);
    assert.equal(repo.cli("confirm", "--branch", "task/ci", "--yes").status, 0);
    const docs = "docs/other/note.md";
    const head = repo.branch("task/docs", { [docs]: "n\n" });
    writeReview(repo, head, "approve");
    assert.equal(repo.cli("verify", "--branch", "task/docs").status, 0);
    assert.equal(repo.cli("merge", "--branch", "task/docs").status, 0);
    prepared(repo, "task/ci");
    const merged = repo.cli("merge", "--branch", "task/ci");
    assert.equal(merged.status, 0, merged.stderr);
    assert.match(merged.stderr, /风险改动已确认/);
  });

  test("风险确认后改动命中的敏感文件内容，旧确认失效", () => {
    const repo = riskyRepo();
    task(repo, "task/ci", { ".github/workflows/ci.yml": "name: ci\n", "src/a.js": "a\n" });
    prepared(repo, "task/ci");
    assert.equal(repo.cli("confirm", "--branch", "task/ci", "--yes").status, 0);
    extend(repo, "task/ci", { ".github/workflows/ci.yml": "name: ci\non: push\n" });
    prepared(repo, "task/ci");
    const refused = repo.cli("merge", "--branch", "task/ci");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /risk_unconfirmed/);
  });

  test("风险确认后分支新增命中另一个敏感路径，旧确认失效", () => {
    const repo = riskyRepo();
    task(repo, "task/ci", { ".github/workflows/ci.yml": "name: ci\n", "src/a.js": "a\n" });
    prepared(repo, "task/ci");
    assert.equal(repo.cli("confirm", "--branch", "task/ci", "--yes").status, 0);
    extend(repo, "task/ci", { "deploy/app.yaml": "kind: Deployment\n" });
    prepared(repo, "task/ci");
    const refused = repo.cli("merge", "--branch", "task/ci");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /risk_unconfirmed/);
    assert.match(refused.stderr, /deploy\/app\.yaml/);
  });

  test("风险确认后只改非敏感文件，确认仍然有效", () => {
    const repo = riskyRepo();
    task(repo, "task/ci", { ".github/workflows/ci.yml": "name: ci\n", "src/a.js": "a\n" });
    prepared(repo, "task/ci");
    assert.equal(repo.cli("confirm", "--branch", "task/ci", "--yes").status, 0);
    extend(repo, "task/ci", { "src/a.js": "b\n" });
    prepared(repo, "task/ci");
    const merged = repo.cli("merge", "--branch", "task/ci");
    assert.equal(merged.status, 0, merged.stderr);
  });

  test("风险确认摘要显示命中文件与内容摘要", () => {
    const repo = riskyRepo();
    task(repo, "task/ci", { ".github/workflows/ci.yml": "name: ci\n" });
    const summary = repo.cli("confirm", "--branch", "task/ci");
    assert.match(summary.stdout, /风险确认绑定: 命中 1 个敏感路径，内容摘要 risk-[0-9a-f]{12}/);
    assert.match(summary.stdout, /敏感路径变化后需要重新确认/);
  });

  test("风险未命中时确认只要求门禁确认，不额外要求风险确认", () => {
    const repo = setup();
    repos.push(repo);
    task(repo, "task/plain", { "src/a.js": "a\n" });
    const summary = repo.cli("confirm", "--branch", "task/plain");
    assert.equal(summary.status, 0, summary.stderr);
    assert.doesNotMatch(summary.stdout, /风险确认绑定/);
  });
});
