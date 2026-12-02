import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { commit, git, legacyPlanRecord, makeRepo, patchPlanRecord, write } from "./helpers.mjs";
import { ACCEPTANCE, BRANCH, CONTRACT, CONTRACT_TEXT, PLAN, QUOTE, code, landed, register, setup, sha } from "./plan-shared.mjs";

describe("先方案后实施", () => {
  test("只有排版变化时说清楚没有条目增删", () => {
    const repo = setup();
    repo.branch(BRANCH, { "src/big.js": code(10), [ACCEPTANCE]: "## 应该发生\n\n- 甲\n" });
    assert.equal(legacyPlanRecord(repo, BRANCH, { note: QUOTE }).status, 0);
    git(repo.root, "checkout", "-q", BRANCH);
    commit(repo.root, "docs(login): 调整排版\n\n- 只加空行\n- 不改条目", { [ACCEPTANCE]: "## 应该发生\n\n\n- 甲\n" });
    git(repo.root, "checkout", "-q", "main");
    assert.match(repo.cli("status", "--branch", BRANCH).stdout, /没有内容行变化（只有空行、标题或排版变化）/);
  });
  test("授权后把条目移进「绝对不能发生」时说明两个章节", () => {
    const repo = setup();
    repo.branch(BRANCH, { "src/big.js": code(10), [ACCEPTANCE]: "## 应该发生\n\n- 甲\n- 会话自动续期\n" });
    assert.equal(legacyPlanRecord(repo, BRANCH, { note: QUOTE }).status, 0);
    git(repo.root, "checkout", "-q", BRANCH);
    commit(repo.root, "docs(login): 反转一条验收\n\n- 从应该发生移到绝对不能发生\n- 需求已经变化", {
      [ACCEPTANCE]: "## 应该发生\n\n- 甲\n\n## 绝对不能发生\n\n- 会话自动续期\n",
    });
    git(repo.root, "checkout", "-q", "main");
    const stdout = repo.cli("status", "--branch", BRANCH).stdout;
    assert.match(stdout, /应该发生 删除 1 条/, "需求被反转，不能报成排版变化");
    assert.match(stdout, /绝对不能发生 新增 1 条/);
  });
  test("删除验收清单后说明清单缺失，不退化成通用授权提示", () => {
    const repo = setup();
    repo.branch(BRANCH, { "src/big.js": code(10), [ACCEPTANCE]: "## 应该发生\n\n- 甲\n" });
    assert.equal(legacyPlanRecord(repo, BRANCH, { note: QUOTE }).status, 0);
    git(repo.root, "checkout", "-q", BRANCH);
    git(repo.root, "rm", "-q", ACCEPTANCE);
    commit(repo.root, "docs(login): 删除验收清单\n\n- 清单需要重写\n- 先看提示", {});
    git(repo.root, "checkout", "-q", "main");
    const line = repo.cli("verify", "--branch", BRANCH).stderr.split("\n").find((item) => item.includes("实施授权已失效")) ?? "";
    assert.match(line, /缺少验收清单/, "已有授权但清单没了，与从未授权是两件事");
    const staleStatus = repo.cli("status", "--branch", BRANCH);
    assert.match(staleStatus.stdout, /先恢复或重写并提交验收清单/);
    assert.doesNotMatch(staleStatus.stdout, /预览给出的 --confirm-contract/);
    const blockedMerge = repo.cli("merge", "--branch", BRANCH);
    assert.match(blockedMerge.stderr, /先恢复或重写并提交验收清单/);
    assert.doesNotMatch(blockedMerge.stderr, /完成重新确认/);
  });
  test("旧授权记录没有章节摘要时，按授权时的提交还原清单再比对", () => {
    const repo = setup();
    repo.branch(BRANCH, { "src/big.js": code(10), [ACCEPTANCE]: "## 应该发生\n\n- 甲\n- 乙\n" });
    // 旧版本写下的记录没有章节摘要，也没有核心契约。
    assert.equal(legacyPlanRecord(repo, BRANCH, { note: QUOTE, omitDigest: true }).status, 0);
    git(repo.root, "checkout", "-q", BRANCH);
    commit(repo.root, "docs(login): 改一条验收\n\n- 改掉乙\n- 换成丙", { [ACCEPTANCE]: "## 应该发生\n\n- 甲\n- 丙\n" });
    git(repo.root, "checkout", "-q", "main");
    assert.match(repo.cli("status", "--branch", BRANCH).stdout, /应该发生 新增 1 条、删除 1 条/);
  });
  test("approve 摘要列出合并后检查及本次改动是否命中", () => {
    const verify = {
      version: 1,
      docOnly: { match: ["docs/**", "**/*.md"], exclude: [] },
      checks: [
        { id: "unit", tier: "gate", when: ["src/**"], cmd: ["node", "-e", "process.exit(0)"] },
        { id: "login-smoke", tier: "extended", phase: "post-merge", when: ["src/other/**"], reason: "需要合入后环境", howToVerify: "部署后实测" },
      ],
      fullSuiteTriggers: { paths: [] },
    };
    const repo = makeRepo({ project: { ".harness/verify.json": verify } });
    register(repo);
    repo.branch(BRANCH, { "src/big.js": code(10), [ACCEPTANCE]: "- 大改动\n" });
    const summary = repo.cli("approve", "--branch", BRANCH);
    assert.equal(summary.status, 0, summary.stderr);
    assert.match(summary.stdout, /login-smoke: 本次改动没有命中/, "交付时才发现会白干一轮，登记授权时就要看到");
  });
  test("首次记录授权前就拒绝不可执行的必需证据声明，契约提交后不必再改", () => {
    const repo = setup();
    const contract = "docs/changes/login/contract.md";
    const sample = "## 目标与主要方案\n\n- 登录成功后进入首页\n\n## 必需证据\n\n<!-- harness:evidence id=\"browser-ui\" phase=\"pre-merge\" -->\n";
    repo.branch(BRANCH, { [PLAN]: "# 实施方案\n", [contract]: sample, [ACCEPTANCE]: "- 登录成功后进入首页\n" });
    const preview = repo.cli("approve", "--branch", BRANCH);
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /必需证据声明不可执行/);
    assert.match(preview.stdout, /browser-ui: 必需证据 browser-ui 不是 verify\.json 里的 extended 检查/);
    const refused = repo.cli("approve", "--branch", BRANCH, "--yes", "--note", QUOTE);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /必需证据声明不可执行/);
    assert.equal(existsSync(join(repo.env.HARNESS_DATA_DIR, "plan", "feat-login.json")), false, "拒绝时不写授权记录");
    const fixed = "## 目标与主要方案\n\n- 登录成功后进入首页\n\n## 必需证据\n\n<!-- harness:evidence id=\"manual-check\" phase=\"pre-merge\" -->\n";
    git(repo.root, "checkout", "-q", BRANCH);
    commit(repo.root, "docs(login): 改正证据声明\n\n- 用真实检查替代示例", { [contract]: fixed });
    git(repo.root, "checkout", "-q", "main");
    assert.equal(repo.cli("approve", "--branch", BRANCH, "--yes", "--note", QUOTE).status, 0, "改成真实 extended 检查后可以记录");
  });
});
