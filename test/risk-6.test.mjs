import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { APPROVE, CONFIG, fakeReviewer, git, makeRepo } from "./helpers.mjs";
import { CONTRACT_TEXT, RISK, WORKFLOW, acceptanceOf, code, contractOf, landed, ledgerEvents, register, setup } from "./risk-shared.mjs";

describe("风险分级", () => {
  test("init 给新项目的默认：先观察不拦截，依赖只认声明依赖的清单，不含锁文件与 package.json", () => {
    const repo = makeRepo({
      install: false,
      project: { ".harness/config.json": null, ".harness/policy.json": null, ".harness/verify.json": null },
    });
    register(repo);
    const init = repo.rawCli("init");
    assert.equal(init.status, 0, init.stderr + init.stdout);
    const { risk } = JSON.parse(readFileSync(join(repo.root, ".harness/config.json"), "utf8"));
    assert.equal(risk.mode, "observe");
    assert.ok(risk.paths.includes(".github/workflows/**"));
    assert.ok(risk.deps.includes("**/go.mod"));
    assert.ok(risk.deps.includes("**/requirements*.txt"));
    for (const name of ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "go.sum", "Cargo.lock", "package.json"]) {
      assert.ok(!risk.deps.some((glob) => glob.endsWith(`/${name}`) || glob === name), `${name} 不该在默认依赖清单里`);
    }
  });
  test("没有 risk 配置的项目行为不变", () => {
    const repo = setup({ risk: null });
    repo.branch("feat/ci", { [WORKFLOW]: "name: ci\n", "package-lock.json": "{}\n" });
    const merged = landed(repo, "feat/ci");
    assert.equal(merged.status, 0, merged.stderr);
  });
  test("不依赖 plan-first 预设与 confirmOnGateChange", () => {
    const repo = setup({
      policy: { version: 1, presets: ["secrets", "git-safety", "gate-self"], disabled: [], rules: [] },
      config: { governance: { confirmOnGateChange: false, gatePaths: [] } },
    });
    repo.branch("feat/ci", { [WORKFLOW]: "name: ci\n" });
    const refused = landed(repo, "feat/ci");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /risk_unconfirmed/);
  });
  test("分支放宽不了自己的档位：判定读主分支配置，摘要列出风险配置的改动", () => {
    const repo = setup();
    const relaxed = { ...CONFIG, intent: { ...CONFIG.intent, plan: { maxLines: 5 } }, risk: { paths: [], deps: [] } };
    repo.branch("feat/relax", { ".harness/config.json": `${JSON.stringify(relaxed, null, 2)}\n`, [WORKFLOW]: "name: ci\n" });
    const refused = landed(repo, "feat/relax");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /gate_change_unconfirmed/);
    const summary = repo.cli("confirm", "--branch", "feat/relax").stdout;
    assert.match(summary, /风险配置有改动/);
    assert.match(summary, /敏感路径 \.github\/workflows\/ci\.yml/, "仍按主分支的配置判定为 T2");
    assert.equal(repo.cli("confirm", "--branch", "feat/relax", "--yes").status, 0);
    assert.equal(repo.cli("merge", "--branch", "feat/relax").status, 0);
  });
  test("风险配置写错形状时按需要确认处理", () => {
    const repo = setup({ risk: { paths: ".github/**", deps: [] } });
    repo.branch("feat/small", { "src/a.js": code(2) });
    const refused = landed(repo, "feat/small");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /risk_unconfirmed/);
    assert.match(refused.stderr, /风险配置无效/);
  });
});
