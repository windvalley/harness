import { describe, test } from "node:test";
import { ACCEPTANCE, VERIFY, attest, attestationRecords, evidence, extend, pendingObligations, setup, task } from "./attestation-shared.mjs";
import { APPROVE, commit, fakeReviewer, git } from "./helpers.mjs";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { acceptanceDigest, describeAcceptanceChange, splitAcceptance } from "../src/lib/acceptance.mjs";
describe("外部证据登记", () => {
  test("extended 检查登记后进入正式证据和评审输入，不再显示未执行", () => {
    const repo = setup();
    const head = task(repo);
    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    assert.equal(evidence(repo, head).notExecuted[0].id, "browser");

    const registered = attest(repo);
    assert.equal(registered.status, 0, registered.stderr);
    const verified = repo.cli("verify", "--branch", "task/a");
    assert.equal(verified.status, 0, verified.stderr);
    assert.match(verified.stderr, /ATTESTED browser/);
    assert.doesNotMatch(verified.stderr, /NOT_EXECUTED browser/);
    const record = evidence(repo, head);
    assert.equal(record.attested[0].id, "browser");
    assert.match(record.attested[0].report.excerpt, /224\/224 passed/);
    assert.equal(record.postMerge[0].id, "integrated-smoke");

    fakeReviewer(repo, APPROVE);
    const reviewed = repo.cli("review", "--branch", "task/a");
    assert.equal(reviewed.status, 0, reviewed.stderr);
    const prompt = readFileSync(join(repo.root, "..", "prompt.log"), "utf8");
    assert.match(prompt, /外部证据 browser/);
    assert.match(prompt, /224\/224 passed/);
    assert.match(prompt, /合并后验收.*不作为本次需求符合度判定/s);
    const preMerge = prompt.split("## 合并后验收")[0];
    assert.doesNotMatch(preMerge, /主 Worktree 集成后的冒烟测试通过/);
  });
  test("证据绑定检查覆盖文件的内容，文档提交可复用，源码变化后失效", () => {
    const repo = setup();
    task(repo);
    assert.equal(attest(repo).status, 0);
    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);

    const docsHead = extend(repo, { "docs/note.md": "note\n" });
    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    assert.equal(evidence(repo, docsHead).attested[0].id, "browser");

    const sourceHead = extend(repo, { "src/a.js": "changed\n" }, "fix(demo): 修改源码\n\n- 改变检查覆盖文件\n- 外部证据应失效");
    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    assert.equal(evidence(repo, sourceHead).attested.length, 0);
    assert.match(evidence(repo, sourceHead).notExecuted[0].reason, /证据已过期/);
  });
  test("主分支只改外部检查范围时，合并重算并把过期登记降为未执行", () => {
    const repo = setup({
      ...VERIFY,
      checks: [{ ...VERIFY.checks[0], when: ["src/task.js"] }, VERIFY.checks[1]],
    });
    const head = repo.branch("task/a", { "src/task.js": "task\n" });
    assert.equal(attest(repo).status, 0);
    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    assert.equal(evidence(repo, head).attested[0].id, "browser");
    fakeReviewer(repo, APPROVE);
    assert.equal(repo.cli("review", "--branch", "task/a").status, 0);

    commit(repo.root, "feat(main): 更新共享实现\n\n- 只影响外部检查范围\n- 保持任务单元检查范围不变", { "src/shared.js": "shared\n" });
    const status = repo.cli("status", "--branch", "task/a");
    assert.match(status.stdout, /外部证据需重新核对.*browser/);
    assert.doesNotMatch(status.stdout, /已登记 1 项外部证据/);
    const merged = repo.cli("merge", "--branch", "task/a");
    assert.equal(merged.status, 0, merged.stderr);
    const record = evidence(repo, head);
    assert.equal(record.status, "passed", "外部证据过期不阻断 gate");
    assert.equal(record.attested.length, 0, "不能沿用未覆盖当前集成结果的外部证据");
    assert.equal(record.notExecuted[0].id, "browser");
    assert.match(record.notExecuted[0].reason, /证据已过期/);
    assert.equal(record.checks[0].reused, true, "未受影响的 gate 继续复用");
    assert.match(merged.stderr, /外部证据 browser 已过期.*未执行/);
  });
  test("主分支无关变化时，合并保留可复用的外部证据", () => {
    const repo = setup({
      ...VERIFY,
      checks: [{ ...VERIFY.checks[0], when: ["src/task.js"] }, VERIFY.checks[1]],
    });
    const head = repo.branch("task/a", { "src/task.js": "task\n" });
    assert.equal(attest(repo).status, 0);
    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    const original = evidence(repo, head);
    fakeReviewer(repo, APPROVE);
    assert.equal(repo.cli("review", "--branch", "task/a").status, 0);

    commit(repo.root, "docs(main): 补充无关文档\n\n- 不修改检查覆盖文件\n- 保留已有验证证据", { "docs/main.md": "note\n" });
    const merged = repo.cli("merge", "--branch", "task/a");
    assert.equal(merged.status, 0, merged.stderr);
    const record = evidence(repo, head);
    assert.equal(record.attested[0].id, "browser");
    assert.equal(record.signature, original.signature, "无需重算未受影响的证据");
    assert.match(merged.stderr, /复用已验证证据/);
    assert.doesNotMatch(merged.stderr, /外部证据 browser 已过期/);
  });
  test("只接受已配置 extended 检查的真实报告", () => {
    const repo = setup();
    task(repo);
    const unknown = attest(repo, "unknown");
    assert.notEqual(unknown.status, 0);
    assert.match(unknown.stderr, /不存在.*extended 检查/);
    const gate = attest(repo, "unit");
    assert.notEqual(gate.status, 0);
    assert.match(gate.stderr, /不存在.*extended 检查/);
    const missing = repo.cli("attest", "--branch", "task/a", "--check", "browser", "--command", "run browser", "--report", join(repo.root, "..", "missing.md"));
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /报告不存在/);
  });
  test("任务分支私有的检查不能登记：门禁判定读主分支配置", () => {
    const repo = setup();
    // 分支自己加一个 extended 检查；主分支没有它，verify 不会消费，登记了也没有任何消费者。
    const branchVerify = {
      ...VERIFY,
      checks: [...VERIFY.checks, { id: "branch-only", tier: "extended", when: ["src/**"], reason: "分支自加", howToVerify: "跑一下" }],
    };
    repo.branch("task/a", {
      "src/a.js": "a\n",
      ".harness/verify.json": `${JSON.stringify(branchVerify, null, 2)}\n`,
      ".harness/acceptance/task-a.md": ACCEPTANCE,
    });
    const report = join(repo.root, "..", "branch-only-report.md");
    writeFileSync(report, "passed\n");
    const denied = repo.cli("attest", "--branch", "task/a", "--check", "branch-only", "--command", "run branch only", "--report", report);
    assert.notEqual(denied.status, 0);
    assert.match(denied.stderr, /不存在.*extended 检查/);
    assert.match(denied.stderr, /门禁配置只从主分支读取/);
  });
  test("登记用主分支的检查定义，任务分支改了定义不算数", () => {
    const repo = setup();
    const changed = {
      ...VERIFY,
      checks: VERIFY.checks.map((check) => (check.id === "browser" ? { ...check, howToVerify: "分支上改过的验收方式" } : check)),
    };
    repo.branch("task/a", {
      "src/a.js": "a\n",
      ".harness/verify.json": `${JSON.stringify(changed, null, 2)}\n`,
      ".harness/acceptance/task-a.md": ACCEPTANCE,
    });
    const registered = attest(repo);
    assert.equal(registered.status, 0, registered.stderr);
    const verified = repo.cli("verify", "--branch", "task/a");
    assert.equal(verified.status, 0, verified.stderr);
    assert.match(verified.stderr, /ATTESTED browser/, "用主分支定义登记，verify 才认这份证据");
    assert.doesNotMatch(verified.stderr, /NOT_EXECUTED browser/);
  });
  test("主分支后来删掉合并后检查，仍可凭历史定义关闭已有义务", () => {
    const repo = setup();
    task(repo);
    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    fakeReviewer(repo, APPROVE);
    assert.equal(repo.cli("review", "--branch", "task/a").status, 0);
    assert.equal(repo.cli("merge", "--branch", "task/a").status, 0);
    assert.match(repo.cli("status", "--branch", "task/a").stdout, /合并后验收待完成/);

    // 另一个任务从主分支删掉这项检查：义务仍然待办，登记不能被“主分支没有该检查”卡死。
    const without = { ...VERIFY, checks: VERIFY.checks.filter((check) => check.id !== "integrated-smoke") };
    commit(repo.root, "chore(harness): 移除旧的合并后检查\n\n- 该检查已被新的部署验证替代\n- 义务仍需登记", {
      ".harness/verify.json": `${JSON.stringify(without, null, 2)}\n`,
    });
    const closed = attest(repo, "integrated-smoke", "部署环境冒烟通过\n");
    assert.equal(closed.status, 0, closed.stderr);
    assert.match(repo.cli("status", "--branch", "task/a").stdout, /交付与合并后验收均完成/);
  });
});
