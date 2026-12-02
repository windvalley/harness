import { describe, test } from "node:test";
import { ACCEPTANCE, VERIFY, attest, register, setup, task } from "./attestation-shared.mjs";
import { APPROVE, CONFIG, commit, fakeReviewer, git, makeRepo } from "./helpers.mjs";
import { writeFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { attestCheck } from "../src/verify/attestation.mjs";
import { verifyConfigProblems } from "../src/verify/verify.mjs";
describe("合并后验收", () => {
  test("首次接入阶段按分支自己的配置检查，提示不指向主分支", () => {
    const verify = {
      ...VERIFY,
      checks: VERIFY.checks.map((check) => (check.id === "integrated-smoke" ? { ...check, when: ["src/other/**"] } : check)),
    };
    const repo = makeRepo();
    register(repo);
    // 主分支退回首次接入状态：还没有 .harness/config.json。
    git(repo.root, "rm", "-q", ".harness/config.json");
    commit(repo.root, "chore(demo): 回到首次接入\n\n- 主分支还没有接入配置\n- 由接入分支提议", {});
    repo.branch("task/a", {
      "src/a.js": "a\n",
      ".harness/config.json": `${JSON.stringify(CONFIG, null, 2)}\n`,
      ".harness/verify.json": `${JSON.stringify(verify, null, 2)}\n`,
      ".harness/acceptance/task-a.md": ACCEPTANCE,
    });

    const plan = repo.cli("verify", "--plan", "--branch", "task/a");
    assert.notEqual(plan.status, 0, "章节有内容但本次没有命中检查，仍然要报错");
    assert.match(plan.stdout, /首次接入阶段配置从本分支读取/, "首次接入时分支配置才是判定来源");
    assert.doesNotMatch(plan.stdout, /门禁检查配置只从主分支读取/);
  });
  test("主分支后来修改检查定义，不影响已登记的任务证据", () => {
    const repo = setup();
    task(repo);
    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    fakeReviewer(repo, APPROVE);
    assert.equal(repo.cli("review", "--branch", "task/a").status, 0);
    assert.equal(repo.cli("merge", "--branch", "task/a").status, 0);
    assert.equal(attest(repo, "integrated-smoke", "integrated smoke passed\n").status, 0);
    assert.match(repo.cli("status", "--branch", "task/a").stdout, /交付与合并后验收均完成/);

    const changed = {
      ...VERIFY,
      checks: [VERIFY.checks[0], VERIFY.checks[1], { ...VERIFY.checks[2], howToVerify: "运行更新后的冒烟测试" }],
    };
    commit(repo.root, "chore(main): 更新检查说明\n\n- 主分支后来修改检查\n- 模拟其他任务合入", { ".harness/verify.json": `${JSON.stringify(changed, null, 2)}\n` });
    assert.match(repo.cli("status", "--branch", "task/a").stdout, /交付与合并后验收均完成/);
    assert.equal(attest(repo, "integrated-smoke", "integrated smoke passed\n").status, 0);
    assert.match(repo.cli("status", "--branch", "task/a").stdout, /交付与合并后验收均完成/);
  });
  test("post-merge 只允许 extended，非法阶段按配置错误报告", () => {
    const problems = verifyConfigProblems({
      checks: [
        { id: "bad-gate", tier: "gate", phase: "post-merge", when: ["src/**"], cmd: ["node", "-e", "process.exit(0)"] },
        { id: "bad-phase", tier: "extended", phase: "after-release", when: ["src/**"] },
      ],
    });
    assert.equal(problems.length, 2);
    assert.match(problems[0].reason, /必须使用 tier extended/);
    assert.match(problems[1].reason, /phase 只能是/);
  });
});
