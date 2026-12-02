import { describe, test } from "node:test";
import { ACCEPTANCE, VERIFY, attest, register, setup, task } from "./attestation-shared.mjs";
import { APPROVE, CONFIG, commit, fakeReviewer, git, makeRepo } from "./helpers.mjs";
import { writeFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { attestCheck } from "../src/verify/attestation.mjs";
import { verifyConfigProblems } from "../src/verify/verify.mjs";
describe("合并后验收", () => {
  test("本地合并前不强制外部部署证据，合并后跟踪到登记完成", () => {
    const repo = setup();
    task(repo);
    const early = attest(repo, "integrated-smoke");
    assert.notEqual(early.status, 0);
    assert.match(early.stderr, /合入 main/);

    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    fakeReviewer(repo, APPROVE);
    assert.equal(repo.cli("review", "--branch", "task/a").status, 0);
    const merged = repo.cli("merge", "--branch", "task/a");
    assert.equal(merged.status, 0, merged.stderr);
    assert.equal(JSON.parse(merged.stdout).postMergeChecks[0].id, "integrated-smoke");

    const pending = repo.cli("status", "--branch", "task/a");
    assert.match(pending.stdout, /合并后验收.*integrated-smoke/s);
    assert.match(pending.stdout, /已合入主分支/);
    assert.equal(attest(repo, "integrated-smoke", "integrated smoke passed\n").status, 0);
    const complete = repo.cli("status", "--branch", "task/a");
    assert.match(complete.stdout, /交付与合并后验收均完成/);
  });
  test("非快进合并的外部证据绑定实际主分支集成结果", () => {
    const repo = setup();
    const branchHead = task(repo);
    commit(repo.root, "feat(main): 推进主分支\n\n- 增加另一处改动\n- 制造三方合并", { "src/main.js": "main\n" });
    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    fakeReviewer(repo, APPROVE);
    assert.equal(repo.cli("review", "--branch", "task/a").status, 0);
    const merged = repo.cli("merge", "--branch", "task/a");
    assert.equal(merged.status, 0, merged.stderr);
    const integrationHead = git(repo.root, "rev-parse", "main");
    assert.notEqual(integrationHead, branchHead);
    const report = join(repo.root, "..", "integrated-report.md");
    writeFileSync(report, "passed\n");
    const record = attestCheck({ cwd: repo.root, branch: "task/a", checkId: "integrated-smoke", command: "run integrated", report });
    assert.equal(record.branchHead, branchHead);
    assert.equal(record.head, integrationHead);
    assert.equal(record.tree, git(repo.root, "rev-parse", "main^{tree}"));
  });
  test("合并后清单没有对应检查时验证失败，不允许静默跳过", () => {
    const repo = makeRepo();
    register(repo);
    repo.branch("task/a", {
      "src/a.js": "a\n",
      ".harness/acceptance/task-a.md": ACCEPTANCE,
    });
    const plan = repo.cli("verify", "--plan", "--branch", "task/a");
    assert.notEqual(plan.status, 0);
    assert.match(plan.stdout, /acceptance:post-merge/);
    assert.match(plan.stdout, /门禁检查配置只从主分支读取，改在任务分支不会生效/, "改法要指出现有实现读的是主分支");
    // 改法要能照着做：三条路径各自给出命令级动作，而不是只描述目标。
    assert.match(plan.stdout, /harness attest 登记/);
    assert.match(plan.stdout, /harness confirm/);
    const result = repo.cli("verify", "--branch", "task/a");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /合并后验收.*没有对应.*post-merge/s);
  });
  test("已有合并后义务时提示不能靠删除章节取消义务", () => {
    const repo = setup();
    task(repo);
    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    fakeReviewer(repo, APPROVE);
    assert.equal(repo.cli("review", "--branch", "task/a").status, 0);
    assert.equal(repo.cli("merge", "--branch", "task/a").status, 0);

    // 合入后追加一次只改验收清单的提交：这次没有命中 post-merge 检查，但义务已经写在账上。
    git(repo.root, "checkout", "-q", "task/a");
    commit(repo.root, "docs(demo): 调整合并后验收\n\n- 补充环境说明\n- 条目本身不变", {
      ".harness/acceptance/task-a.md": ACCEPTANCE.replace("主 Worktree 集成后的冒烟测试通过。", "主 Worktree 集成后的冒烟测试通过，环境见报告。"),
    });
    git(repo.root, "checkout", "-q", "main");

    const result = repo.cli("verify", "--branch", "task/a");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /这条分支已经有合并后验收义务，删除章节不会取消它/);
    assert.doesNotMatch(result.stderr, /确认不需要后置验收：删除「合并后验收」章节/, "已有义务时不能再建议删除");
  });
});
