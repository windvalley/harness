import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { commit, git, legacyPlanRecord, patchPlanRecord, write } from "./helpers.mjs";
import { ACCEPTANCE, BRANCH, CONTRACT, CONTRACT_TEXT, PLAN, QUOTE, bashHook, code, landed, linkedTask, setup, sha, writeHook } from "./plan-shared.mjs";

describe("先方案后实施", () => {
  test("首次授权缺少核心契约时拒绝，不写记录与账本；主分支上其他任务的契约不能借用", () => {
    const repo = setup();
    commit(repo.root, "docs(other): 已合入的其他任务契约\n\n- 属于别的任务", { "docs/changes/other/contract.md": CONTRACT_TEXT });
    repo.branch(BRANCH, { [PLAN]: "# 实施方案\n", [ACCEPTANCE]: "- 登录成功后进入首页\n" });
    const preview = repo.cli("approve", "--branch", BRANCH);
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /还不能记录授权：方案目录里没有核心授权契约 contract\.md/);
    assert.match(preview.stdout, /\.harness\/templates\/contract\.md/);
    assert.doesNotMatch(preview.stdout, /由 Agent 执行：harness approve/, "缺契约时不能提示直接记录授权");
    const refused = repo.cli("approve", "--branch", BRANCH, "--yes", "--note", QUOTE);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /没有核心授权契约 contract\.md/);
    assert.equal(existsSync(join(repo.env.HARNESS_DATA_DIR, "plan", "feat-login.json")), false, "拒绝时不写授权记录");
    const ledgerFile = join(repo.env.HARNESS_DATA_DIR, "ledger.jsonl");
    const approvals = existsSync(ledgerFile) ? readFileSync(ledgerFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((event) => event.event === "plan.approve") : [];
    assert.equal(approvals.length, 0, "拒绝时不追加账本");
    git(repo.root, "checkout", "-q", BRANCH);
    commit(repo.root, "docs(login): 补核心契约\n\n- 按模板写清边界", { [CONTRACT]: CONTRACT_TEXT });
    git(repo.root, "checkout", "-q", "main");
    assert.equal(repo.cli("approve", "--branch", BRANCH, "--yes", "--note", QUOTE).status, 0, "补上契约后可以记录");
  });
  test("契约任务授权后修订清单、行为说明与实施方案仍有效，status 与 merge 给出机械修订摘要", () => {
    const repo = setup();
    const linked = linkedTask(repo);
    const SPEC = "docs/changes/login/spec.md";
    commit(linked, "docs(login): 方案\n\n- 写明验收与实施路径", {
      [PLAN]: "# 实施方案\n\n## 实现顺序\n\n- 用组件 A\n\n## 授权后修订\n\n- 暂无。\n",
      [SPEC]: "# 行为说明\n\n## 这次不做\n\n- 不做记住我\n",
      [CONTRACT]: CONTRACT_TEXT,
      [ACCEPTANCE]: "## 应该发生\n\n- 登录成功后进入首页\n- 失败时提示重试\n",
    });
    assert.equal(repo.cli("approve", "--branch", BRANCH, "--yes", "--note", QUOTE).status, 0);
    assert.match(repo.cli("status", "--branch", BRANCH).stdout, /plan:revisions: 授权后没有修订/);
    commit(linked, "docs(login): 实施中细化方案\n\n- 拆分验收条目\n- 改用组件 B", {
      [ACCEPTANCE]: "## 应该发生\n\n- 登录成功后进入首页\n- 密码错误时提示重试，token=sk-live-abcdef123456 不出现在页面\n\n## 绝对不能发生\n\n- 失败后清空已有会话\n",
      [SPEC]: "# 行为说明\n\n## 这次不做\n\n- 不做记住我\n- 不做第三方登录\n",
      [PLAN]: "# 实施方案\n\n## 实现顺序\n\n- 实测后改用组件 B\n- 补失败路径测试\n\n## 授权后修订\n\n- 验收：拆分失败提示，加严；理由：原条目无法判定；证据：src/app.test.js\n",
      "src/app.js": code(10),
    });
    const status = repo.cli("status", "--branch", BRANCH).stdout;
    assert.match(status, /\[ok\] plan: 已有实施授权/, "契约没变，修订不使授权失效");
    assert.match(status, /plan:revisions: 授权后修订：验收清单 \+2 -1，行为说明 \+1 -0，实施方案 \+2 -1；已写修订理由/);
    assert.doesNotMatch(status, /sk-live-abcdef123456/);
    assert.equal(writeHook(repo, linked, "src/app.js").status, 0, "写入门禁同样放行");
    const merged = landed(repo, BRANCH);
    assert.equal(merged.status, 0, merged.stderr);
    const log = merged.stderr;
    assert.match(log, /授权后修订摘要（基线：授权时提交 [0-9a-f]{12}）/);
    assert.match(log, /验收清单 \.harness\/acceptance\/feat-login\.md/);
    assert.match(log, /删除: - 失败时提示重试/);
    assert.match(log, /新增: - 密码错误时提示重试/);
    assert.match(log, /「绝对不能发生」\n.*新增: - 失败后清空已有会话/);
    assert.match(log, /新增: - 不做第三方登录/);
    assert.match(log, /「实现顺序」新增 2 行、删除 1 行/);
    assert.match(log, /修订理由（实施方案「授权后修订」）:\n.*验收：拆分失败提示，加严/);
    assert.doesNotMatch(log, /sk-live-abcdef123456/, "摘要不能带出凭据原文");
  });
  test("授权时提交无法还原时如实说明，不报没有修订，也不阻断合并", () => {
    const repo = setup();
    repo.branch(BRANCH, { [PLAN]: "# 实施方案\n", [CONTRACT]: CONTRACT_TEXT, [ACCEPTANCE]: "- 甲\n", "src/big.js": code(10) });
    assert.equal(repo.cli("approve", "--branch", BRANCH, "--yes", "--note", QUOTE).status, 0);
    assert.equal(patchPlanRecord(repo, BRANCH, { branchCommit: "0".repeat(40) }).status, 0);
    const status = repo.cli("status", "--branch", BRANCH).stdout;
    assert.match(status, /\[ok\] plan: 已有实施授权/);
    assert.match(status, /无法还原授权时的版本（提交 000000000000），修订摘要不可用/);
    assert.doesNotMatch(status, /授权后没有修订/);
    const merged = landed(repo, BRANCH);
    assert.equal(merged.status, 0, merged.stderr);
    assert.match(merged.stderr, /无法还原授权时的版本/);
  });
  test("小改动直接合并，不需要授权记录", () => {
    const repo = setup();
    repo.branch("fix/small", { "src/a.js": code(3) });
    const status = repo.cli("status", "--branch", "fix/small");
    assert.match(status.stdout, /\[ok\] plan: 属于直接实施的范围/);
    const merged = landed(repo, "fix/small");
    assert.equal(merged.status, 0, merged.stderr);
  });
  test("超过阈值或改了库表、没有授权记录时拒绝合并，记录后放行并显示依据", () => {
    const repo = setup();
    repo.branch(BRANCH, { "src/big.js": code(10), "src/big.test.js": code(50), [CONTRACT]: CONTRACT_TEXT, [ACCEPTANCE]: "- 大改动\n" });
    const refused = landed(repo, BRANCH);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /plan_unapproved/);
    assert.match(refused.stderr, /代码改动 10 行，超过 5 行/, "测试文件不计入行数");
    assert.match(refused.stderr, /先向用户说明/);
    assert.match(repo.cli("status", "--branch", BRANCH).stdout, /待实施授权/);
    assert.equal(repo.cli("approve", "--branch", BRANCH, "--yes", "--note", QUOTE).status, 0);
    assert.match(repo.cli("status", "--branch", BRANCH).stdout, new RegExp(`已有实施授权.*依据：${QUOTE}`));
    const verified = repo.cli("verify", "--branch", BRANCH);
    assert.equal(verified.status, 0, verified.stderr);
    assert.doesNotMatch(verified.stderr, /RISK 要实施授权|RISK 实施授权已失效/);
    const merged = repo.cli("merge", "--branch", BRANCH);
    assert.equal(merged.status, 0, merged.stderr);
    assert.match(merged.stderr, new RegExp(`已有实施授权\\(依据: ${QUOTE}\\)`));
    repo.branch("feat/schema", { "db/migrations/0002_add_user.sql": "alter table t add c int;\n" });
    const schema = landed(repo, "feat/schema");
    assert.notEqual(schema.status, 0);
    assert.match(schema.stderr, /改了库表相关文件 db\/migrations\/0002_add_user\.sql/);
  });
  test("授权后改验收清单时，失效原因说明改了哪个章节、增删几条", () => {
    const repo = setup();
    repo.branch(BRANCH, { "src/big.js": code(10), [ACCEPTANCE]: "## 应该发生\n\n- 甲\n- 乙\n" });
    assert.equal(legacyPlanRecord(repo, BRANCH, { note: QUOTE }).status, 0, "旧记录仍绑定整份验收清单");
    git(repo.root, "checkout", "-q", BRANCH);
    commit(repo.root, "docs(login): 调整验收\n\n- 改掉一条验收\n- 补一条新验收", { [ACCEPTANCE]: "## 应该发生\n\n- 甲\n- 丙\n" });
    git(repo.root, "checkout", "-q", "main");
    const status = repo.cli("status", "--branch", BRANCH);
    assert.match(status.stdout, /合并前「应该发生 新增 1 条、删除 1 条」/, "要说出增删条数，不能让用户自己 diff");
    assert.match(status.stdout, /授权之后验收清单又改过/);
    const verify = repo.cli("verify", "--branch", BRANCH);
    assert.match(verify.stderr, /RISK 实施授权已失效: 授权之后验收清单又改过（合并前「应该发生 新增 1 条、删除 1 条」）/, "verify 也要显示失效，而不是只给静态提示");
  });
});
