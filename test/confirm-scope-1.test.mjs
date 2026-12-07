import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { CONFIG, commit, fakeReviewer, git, makeRepo, writeReview } from "./helpers.mjs";
import { setup } from "./merge-shared.mjs";

let repos = [];
afterEach(() => {
  for (const repo of repos) repo.cleanup();
  repos = [];
});

function repoWithRisk() {
  const repo = setup({ project: { ".harness/config.json": { ...CONFIG, intent: { ...CONFIG.intent, plan: { maxLines: 5 } }, risk: { paths: [".github/workflows/**", "deploy/**"], deps: [] } } } });
  repos.push(repo);
  return repo;
}

const gatePolicy = () => `${JSON.stringify({ version: 1, presets: ["secrets"], disabled: [], rules: [] }, null, 2)}\n`;

function prepare(repo, branch) {
  fakeReviewer(repo, { verdict: "approve", requirementFit: { rating: "met", evidence: "ok" }, engineeringQuality: { rating: "good", evidence: "ok" }, findings: [] });
  for (const step of ["verify", "review"]) {
    const result = repo.cli(step, "--branch", branch);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
}

describe("确认绑定门禁内容而不是合并结果 tree", () => {
  test("确认后分支再提交非门禁文件，确认仍然有效", () => {
    const repo = repoWithRisk();
    repo.branch("task/gate", { "src/a.js": "a\n", ".harness/policy.json": gatePolicy() });
    assert.equal(repo.cli("confirm", "--branch", "task/gate", "--yes").status, 0);
    git(repo.root, "checkout", "-q", "task/gate");
    commit(repo.root, "fix(demo): 调整业务代码\n\n- 与门禁无关\n- 不改变确认对象", { "src/a.js": "b\n" });
    git(repo.root, "checkout", "-q", "main");
    prepare(repo, "task/gate");
    const merged = repo.cli("merge", "--branch", "task/gate");
    assert.equal(merged.status, 0, merged.stderr);
    assert.match(merged.stderr, /门禁改动已确认/);
  });

  test("主分支在无关目录前进后，分支的旧确认仍然有效", () => {
    const repo = repoWithRisk();
    repo.branch("task/gate", { "src/a.js": "a\n", ".harness/policy.json": gatePolicy() });
    assert.equal(repo.cli("confirm", "--branch", "task/gate", "--yes").status, 0);
    commit(repo.root, "docs(other): 其他任务\n\n- 无关目录\n- 已合入主分支", { "docs/other/note.md": "n\n" });
    prepare(repo, "task/gate");
    const merged = repo.cli("merge", "--branch", "task/gate");
    assert.equal(merged.status, 0, merged.stderr);
    assert.match(merged.stderr, /门禁改动已确认/);
  });

  test("确认后门禁文件内容再变，旧确认失效", () => {
    const repo = repoWithRisk();
    repo.branch("task/gate", { "src/a.js": "a\n", ".harness/policy.json": gatePolicy() });
    assert.equal(repo.cli("confirm", "--branch", "task/gate", "--yes").status, 0);
    git(repo.root, "checkout", "-q", "task/gate");
    commit(repo.root, "fix(gate): 再改规则\n\n- 关闭预设\n- 旧的确认应当失效", {
      ".harness/policy.json": `${JSON.stringify({ version: 1, presets: [], disabled: [], rules: [] }, null, 2)}\n`,
    });
    git(repo.root, "checkout", "-q", "main");
    prepare(repo, "task/gate");
    const refused = repo.cli("merge", "--branch", "task/gate");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /gate_change_unconfirmed/);
  });

  test("确认后交付设置变化，旧确认失效", () => {
    const repo = repoWithRisk();
    repo.branch("task/gate", { "src/a.js": "a\n", ".harness/policy.json": gatePolicy() });
    assert.equal(repo.cli("confirm", "--branch", "task/gate", "--yes").status, 0);
    git(repo.root, "checkout", "-q", "task/gate");
    const config = JSON.parse(readFileSync(join(repo.root, ".harness/config.json"), "utf8"));
    commit(repo.root, "chore(gate): 开启推送\n\n- 改变交付授权\n- 旧确认应失效", {
      ".harness/config.json": `${JSON.stringify({ ...config, delivery: { mode: "local", remote: "origin", push: true } }, null, 2)}\n`,
    });
    git(repo.root, "checkout", "-q", "main");
    prepare(repo, "task/gate");
    const refused = repo.cli("merge", "--branch", "task/gate");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /gate_change_unconfirmed/);
  });

  test("只改了分支带的验收清单时确认仍有效，status 不再报门禁待确认", () => {
    const repo = repoWithRisk();
    repo.branch("task/gate", { "src/a.js": "a\n", ".harness/policy.json": gatePolicy(), ".harness/acceptance/task-gate.md": "- 甲\n" });
    assert.equal(repo.cli("confirm", "--branch", "task/gate", "--yes").status, 0);
    git(repo.root, "checkout", "-q", "task/gate");
    commit(repo.root, "docs(demo): 细化验收\n\n- 与门禁无关\n- 确认仍然有效", { ".harness/acceptance/task-gate.md": "- 甲\n- 乙\n" });
    git(repo.root, "checkout", "-q", "main");
    prepare(repo, "task/gate");
    assert.match(repo.cli("status", "--branch", "task/gate").stdout, /门禁改动已确认/);
    const merged = repo.cli("merge", "--branch", "task/gate");
    assert.equal(merged.status, 0, merged.stderr);
  });

  test("确认摘要写明按门禁内容绑定，并说明合并结果 tree 不参与绑定", () => {
    const repo = repoWithRisk();
    repo.branch("task/gate", { "src/a.js": "a\n", ".harness/policy.json": gatePolicy() });
    const summary = repo.cli("confirm", "--branch", "task/gate");
    assert.match(summary.stdout, /门禁内容摘要: gate-[0-9a-f]{12}/);
    assert.match(summary.stdout, /无关文件变化不使确认失效/);
    assert.match(summary.stdout, /tree 仅展示，不参与确认绑定/);
  });
});
