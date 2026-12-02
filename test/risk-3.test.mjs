import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { APPROVE, commit, fakeReviewer, git } from "./helpers.mjs";
import { CONTRACT_TEXT, QUOTE, RISK, WORKFLOW, acceptanceOf, code, contractOf, landed, setup } from "./risk-shared.mjs";

describe("风险分级", () => {
  test("没有命中任何信号的小改动自动放行", () => {
    const repo = setup();
    repo.branch("fix/small", { "src/a.js": code(3) });
    assert.match(repo.cli("status", "--branch", "fix/small").stdout, /\[ok\] risk: 没有命中需要人确认的风险信号/);
    const merged = landed(repo, "fix/small");
    assert.equal(merged.status, 0, merged.stderr);
  });
  test("命中敏感路径要人确认，确认后放行，确认绑定内容", () => {
    const repo = setup();
    repo.branch("feat/ci", { [WORKFLOW]: "name: ci\n" });
    const refused = landed(repo, "feat/ci");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /risk_unconfirmed/);
    assert.match(refused.stderr, /敏感路径 \.github\/workflows\/ci\.yml/);
    assert.match(refused.stderr, /harness confirm --branch feat\/ci/);
    assert.match(refused.stderr, /! \.harness\/bin\/harness confirm --branch feat\/ci --yes/, "给出填好分支名的完整 ! 命令");
    assert.doesNotMatch(refused.stderr, /--branch <分支>/, "不留占位符");
    const status = repo.cli("status", "--branch", "feat/ci").stdout;
    assert.match(status, /\[FAIL\] risk: .*敏感路径/);
    assert.match(status, /风险改动待确认/);
    const summary = repo.cli("confirm", "--branch", "feat/ci");
    assert.equal(summary.status, 0, summary.stderr);
    assert.match(summary.stdout, /风险分级: T2/);
    assert.match(summary.stdout, /敏感路径 \.github\/workflows\/ci\.yml/);
    assert.doesNotMatch(summary.stdout, /无需确认/);
    assert.equal(repo.cli("confirm", "--branch", "feat/ci", "--yes").status, 0);
    assert.match(repo.cli("status", "--branch", "feat/ci").stdout, /\[ok\] risk: .*已确认/);
    const merged = repo.cli("merge", "--branch", "feat/ci");
    assert.equal(merged.status, 0, merged.stderr);
    assert.match(merged.stderr, /风险改动已确认/);
  });
  test("删除敏感路径下的文件同样命中", () => {
    const repo = setup();
    commit(repo.root, "ci: 增加流水线\n\n- 初始流水线", { [WORKFLOW]: "name: ci\n" });
    git(repo.root, "checkout", "-q", "-b", "chore/rm-ci");
    git(repo.root, "rm", "-q", WORKFLOW);
    const bypass = { ...repo.env, HARNESS_MAIN_BYPASS: "1" };
    git(repo.root, "commit", "-q", "--no-verify", "-m", "chore: 删除流水线\n\n- 不再使用", bypass);
    git(repo.root, "checkout", "-q", "main");
    const refused = landed(repo, "chore/rm-ci");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /risk_unconfirmed/);
  });
  test("依赖清单变化要实施授权，锁文件不受代码行数排除影响", () => {
    const repo = setup();
    const branch = "feat/deps";
    repo.branch(branch, { "package-lock.json": "{}\n", [acceptanceOf(branch)]: "- 升级依赖\n", [contractOf(branch)]: CONTRACT_TEXT });
    const refused = landed(repo, branch);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /plan_unapproved/);
    assert.match(refused.stderr, /依赖清单变化 package-lock\.json/);
    assert.equal(repo.cli("approve", "--branch", branch, "--yes", "--note", QUOTE).status, 0);
    const merged = repo.cli("merge", "--branch", branch);
    assert.equal(merged.status, 0, merged.stderr);
  });
  test("T1 与 T2 取并集：确认不能替代授权，授权也不能替代确认", () => {
    const repo = setup();
    const branch = "feat/both";
    repo.branch(branch, { "src/big.js": code(10), [WORKFLOW]: "name: ci\n", [acceptanceOf(branch)]: "- 大改动\n", [contractOf(branch)]: CONTRACT_TEXT });
    const first = landed(repo, branch);
    assert.match(first.stderr, /plan_unapproved/);
    assert.equal(repo.cli("confirm", "--branch", branch, "--yes").status, 0);
    const second = repo.cli("merge", "--branch", branch);
    assert.notEqual(second.status, 0);
    assert.match(second.stderr, /plan_unapproved/, "确认之后仍然需要实施授权");
    assert.doesNotMatch(second.stderr, /另外还差人确认/, "已确认的不再重复提示");
    assert.equal(repo.cli("approve", "--branch", branch, "--yes", "--note", QUOTE).status, 0);
    const merged = repo.cli("merge", "--branch", branch);
    assert.equal(merged.status, 0, merged.stderr);
    assert.match(merged.stderr, /已有实施授权/);
    assert.match(merged.stderr, /风险改动已确认/);
  });
});
