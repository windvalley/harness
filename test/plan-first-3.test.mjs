import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { commit, git, legacyPlanRecord, patchPlanRecord, write } from "./helpers.mjs";
import { ACCEPTANCE, BRANCH, CONTRACT, CONTRACT_TEXT, PLAN, QUOTE, bashHook, code, landed, linkedTask, setup, sha, writeHook } from "./plan-shared.mjs";

describe("先方案后实施", () => {
  test("已授权任务更换实现路径和更新计划后按原验收直接交付", () => {
    const repo = setup();
    const linked = linkedTask(repo);
    commit(linked, "docs(login): 方案\n\n- 写明验收与实施路径", { [PLAN]: "# 方案\n\n用组件 A。\n", [CONTRACT]: CONTRACT_TEXT, [ACCEPTANCE]: "- 登录成功后进入首页\n" });
    assert.equal(repo.cli("approve", "--branch", BRANCH, "--yes", "--note", QUOTE).status, 0);
    commit(linked, "feat(login): 完成登录\n\n- 复用组件 B\n- 按同一验收交付", { [PLAN]: "# 方案\n\n实测后改用组件 B。\n", "src/app.js": code(10) });
    const result = landed(repo, BRANCH);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /已有实施授权/);
  });
  test("核心契约允许实施细节持续修订，核心变化须由人绑定新 hash 确认", () => {
    const repo = setup();
    const linked = linkedTask(repo);
    const contract = "docs/changes/login/contract.md";
    commit(linked, "docs(login): 核心契约与实施方案\n\n- 明确授权边界", {
      [PLAN]: "# 实施方案\n\n使用组件 A。\n",
      [contract]: "## 目标与主要方案\n\n- 用卡片展示入口\n\n## 验收底线\n\n- 保留现有权限\n",
      [ACCEPTANCE]: "- 登录成功后进入首页\n",
    });
    assert.equal(repo.cli("approve", "--branch", BRANCH, "--yes", "--note", QUOTE).status, 0);
    commit(linked, "feat(login): 细化实现与验收\n\n- 不改变核心契约", {
      [PLAN]: "# 实施方案\n\n改用组件 B，已补充执行进度。\n",
      [ACCEPTANCE]: "- 登录成功后进入首页\n- 加载失败时可以重试\n",
    });
    assert.match(repo.cli("status", "--branch", BRANCH).stdout, /已有实施授权/);
    assert.equal(repo.cli("amend", "--branch", BRANCH, "--reason", "组件 B 已验证，补充失败恢复验收").status, 0);
    const changed = "## 目标与主要方案\n\n- 改回表格展示入口\n\n## 验收底线\n\n- 保留现有权限\n";
    commit(linked, "docs(login): 调整主要方案\n\n- 需要新的用户确认", { [contract]: changed });
    const staleStatus = repo.cli("status", "--branch", BRANCH);
    assert.match(staleStatus.stdout, /核心授权契约在授权后改过/);
    assert.match(staleStatus.stdout, /实施可以继续，合并前需要人确认/);
    assert.match(staleStatus.stdout, /Agent 先运行 harness approve --branch feat\/login 展示授权差异；由人在自己的终端执行预览给出的 --confirm-contract 命令/);
    assert.doesNotMatch(staleStatus.stdout, /用户无需执行命令/);
    assert.equal(writeHook(repo, linked, "src/app.js").status, 0, "契约变化只拦交付，不冻结实施");
    const preview = repo.cli("approve", "--branch", BRANCH);
    assert.equal(preview.status, 0, preview.stderr);
    assert.ok(preview.stdout.includes(`由人在自己的终端执行：.harness/bin/harness approve --branch feat/login --yes --note "<用户针对本次差异的新确认>" --confirm-contract ${sha(changed)}`));
    const handoff = repo.cli("status", "--handoff", "--branch", BRANCH);
    assert.match(handoff.stdout, /Agent 先运行 harness approve --branch feat\/login 展示授权差异/);
    const blockedMerge = repo.cli("merge", "--branch", BRANCH);
    assert.notEqual(blockedMerge.status, 0);
    assert.match(blockedMerge.stderr, /plan_reconfirm/);
    assert.match(blockedMerge.stderr, /Agent 先运行 harness approve --branch feat\/login 展示授权差异/);
    assert.match(blockedMerge.stderr, /确认后，Agent 可直接继续执行：harness merge --branch feat\/login/);
    assert.doesNotMatch(blockedMerge.stderr, /用户无需执行命令/);
    const unconfirmed = repo.cli("approve", "--branch", BRANCH, "--yes", "--note", "确认新方案");
    assert.notEqual(unconfirmed.status, 0);
    assert.match(unconfirmed.stderr, /--confirm-contract/);
    assert.match(unconfirmed.stderr, /由人在自己的终端执行：\.harness\/bin\/harness approve --branch feat\/login --yes --note/);
    const denied = bashHook(repo, linked, `.harness/bin/harness approve --branch ${BRANCH} --yes --note "确认新方案" --confirm-contract ${sha(changed)}`);
    assert.equal(denied.status, 2);
    assert.match(denied.stderr, /contract-reapproval-human-only/);
    assert.equal(repo.cli("approve", "--branch", BRANCH, "--yes", "--note", "确认新方案", "--confirm-contract", sha(changed)).status, 0);
    assert.match(repo.cli("status", "--branch", BRANCH).stdout, /已有实施授权/);
  });
  test("已授权后改动工作区契约，实施照常放行；没有授权时仍然拦下代码写入", () => {
    const repo = setup();
    const linked = linkedTask(repo);
    const contract = "docs/changes/login/contract.md";
    const original = "# 核心契约\n\n- 保持权限边界\n";
    commit(linked, "docs(login): 核心契约\n\n- 明确权限边界", { [PLAN]: "# 实施方案\n", [contract]: original, [ACCEPTANCE]: "- 保持原行为\n" });
    assert.equal(repo.cli("approve", "--branch", BRANCH, "--yes", "--note", QUOTE).status, 0);
    // 契约变化只影响交付前的人工确认，实施阶段不再冻结；权威判定在 status 与 merge 的 plan_reconfirm。
    write(linked, contract, "# 核心契约\n\n- 改为扩大权限\n");
    assert.equal(writeHook(repo, linked, "src/app.js").status, 0, "已授权后改契约不冻结实施");
    write(linked, contract, original);
    assert.equal(writeHook(repo, linked, "src/app.js").status, 0);
    const fresh = setup();
    const freshLinked = linkedTask(fresh);
    write(freshLinked, PLAN, "# 实施方案\n");
    write(freshLinked, "docs/changes/login/contract.md", original);
    write(freshLinked, ACCEPTANCE, "- 保持原行为\n");
    // 方案写的契约材料还没提交、也没有授权记录：属于“等用户同意”，写代码仍被拦。
    assert.equal(writeHook(fresh, freshLinked, "src/app.js").status, 2);
  });
  test("授权差异列出必需证据 ID 与阶段变化，不误报为纯排版", () => {
    const repo = setup();
    repo.branch(BRANCH, {
      "src/big.js": code(10),
      [ACCEPTANCE]: '## 应该发生\n\n- 甲\n\n<!-- harness:evidence id="browser" phase="pre-merge" -->\n',
    });
    assert.equal(legacyPlanRecord(repo, BRANCH, { note: QUOTE }).status, 0);
    git(repo.root, "checkout", "-q", BRANCH);
    commit(repo.root, "docs(login): 调整必需证据\n\n- 更换检查并后置", {
      [ACCEPTANCE]: '## 应该发生\n\n- 甲\n\n<!-- harness:evidence id="smoke" phase="post-merge" -->\n',
    });
    git(repo.root, "checkout", "-q", "main");
    const text = repo.cli("status", "--branch", BRANCH).stdout;
    assert.match(text, /删除必需证据 browser\(pre-merge\)/);
    assert.match(text, /新增必需证据 smoke\(post-merge\)/);
    assert.doesNotMatch(text, /（没有内容行变化（只有空行、标题或排版变化））/);
  });
  test("旧任务新增核心契约也须由人确认，不能静默改变授权来源", () => {
    const repo = setup();
    const contract = "docs/changes/login/contract.md";
    repo.branch(BRANCH, { [PLAN]: "# 实施方案\n", [CONTRACT]: "# 核心契约\n\n- 保持原行为\n", [ACCEPTANCE]: "- 保持原行为\n" });
    assert.equal(repo.cli("approve", "--branch", BRANCH, "--yes", "--note", QUOTE).status, 0);
    assert.equal(legacyPlanRecord(repo, BRANCH).status, 0, "改写成本次授权前就已存在的旧记录");
    git(repo.root, "checkout", "-q", BRANCH);
    // 旧记录授权时没有绑定契约；之后契约发生变化，同样要人针对新内容确认。
    const revised = "# 核心契约\n\n- 保持原行为\n- 明确唯一授权来源\n";
    commit(repo.root, "docs(login): 修改核心契约\n\n- 明确唯一授权来源", { [contract]: revised });
    git(repo.root, "checkout", "-q", "main");
    assert.notEqual(repo.cli("approve", "--branch", BRANCH, "--yes", "--note", "确认契约").status, 0);
    assert.equal(repo.cli("approve", "--branch", BRANCH, "--yes", "--note", "确认契约", "--confirm-contract", sha(revised)).status, 0);
  });
  test("写了实施方案后，记录授权前只能写方案文件；记录后放行，契约范围内继续修改", () => {
    const repo = setup();
    const linked = linkedTask(repo);
    assert.equal(writeHook(repo, linked, "src/app.js").status, 0, "还没写方案时按直接实施处理");
    write(linked, PLAN, "# 实施方案\n");
    write(linked, CONTRACT, CONTRACT_TEXT);
    write(linked, ACCEPTANCE, "- 登录成功后进入首页\n");
    const denied = writeHook(repo, linked, "src/app.js");
    assert.equal(denied.status, 2);
    assert.match(denied.stderr, /plan-before-code/);
    assert.match(denied.stderr, /用户还没有同意实施时.*停下等待/);
    assert.match(denied.stderr, /harness approve --branch <任务分支> --yes --note/);
    assert.equal(writeHook(repo, linked, "src/app.test.js").status, 2, "测试同样要等授权");
    assert.equal(writeHook(repo, linked, "docs/changes/login/spec.md").status, 0);
    assert.equal(writeHook(repo, linked, ACCEPTANCE).status, 0);
    const early = repo.cli("approve", "--branch", BRANCH, "--yes", "--note", QUOTE);
    assert.notEqual(early.status, 0, "方案没提交到分支时不能记录授权");
    assert.match(early.stderr, /先把方案提交到任务分支/);
    commit(linked, "docs(login): 方案\n\n- 验收清单与实施方案", {});
    const summary = repo.cli("approve", "--branch", BRANCH);
    assert.equal(summary.status, 0, summary.stderr);
    assert.match(summary.stdout, /docs\/changes\/login\/plan\.md/);
    assert.match(summary.stdout, /登录成功后进入首页/);
    assert.match(summary.stdout, /还没有记录用户的实施授权/);
    assert.match(summary.stdout, /用户在对话中明确同意实施该方案后，由 Agent 执行：harness approve --branch feat\/login --yes --note/);
    const approved = repo.cli("approve", "--branch", BRANCH, "--yes", "--note", QUOTE);
    assert.equal(approved.status, 0, approved.stderr);
    assert.match(repo.cli("approve", "--branch", BRANCH).stdout, new RegExp(`已记录实施授权（依据：${QUOTE}`));
    assert.equal(writeHook(repo, linked, "src/app.js").status, 0, "记录授权后可以写测试与实现");
    write(linked, ACCEPTANCE, "- 登录成功后进入首页\n- 新加一条\n");
    assert.equal(writeHook(repo, linked, "src/app.js").status, 0, "契约没变，验收细化不再要求重新授权");
    write(linked, CONTRACT, "## 目标与主要方案\n\n- 改成列表展示入口\n");
    assert.equal(writeHook(repo, linked, "src/app.js").status, 0, "契约变了也不冻结实施，交付前才要人确认");
  });
  test("用户同意后由 Agent 记录授权，不需要用户执行命令，但必须照录原话", () => {
    const repo = setup();
    const linked = linkedTask(repo);
    commit(linked, "docs(login): 方案\n\n- 核心契约与验收清单", { [PLAN]: "# 实施方案\n", [CONTRACT]: CONTRACT_TEXT, [ACCEPTANCE]: "- 登录成功后进入首页\n" });
    const agent = bashHook(repo, linked, `.harness/bin/harness approve --branch ${BRANCH} --yes --note "${QUOTE}"`);
    assert.equal(agent.status, 0, `Agent 可以记录授权: ${agent.stderr}`);
    for (const args of [["--yes"], ["--yes", "--note", "  "]]) {
      const refused = repo.cli("approve", "--branch", BRANCH, ...args);
      assert.notEqual(refused.status, 0, "没写依据时不记录");
      assert.match(refused.stderr, /--note/);
    }
    assert.match(repo.cli("status", "--branch", BRANCH).stdout, /待实施授权/);
  });
});
