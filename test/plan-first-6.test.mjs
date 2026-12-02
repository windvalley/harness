import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { commit, git, legacyPlanRecord, makeRepo, patchPlanRecord, write } from "./helpers.mjs";
import { ACCEPTANCE, BRANCH, CONTRACT, CONTRACT_TEXT, PLAN, QUOTE, code, landed, register, setup, sha } from "./plan-shared.mjs";

describe("先方案后实施", () => {
  test("已授权后只删除本来不可执行的必需证据声明不算契约变化，改真声明仍要人确认", () => {
    const repo = setup();
    const contract = "docs/changes/login/contract.md";
    const authorized = "## 目标与主要方案\n\n- 登录成功后进入首页\n\n## 必需证据\n\n<!-- harness:evidence id=\"manual-check\" phase=\"pre-merge\" -->\n<!-- harness:evidence id=\"browser-ui\" phase=\"pre-merge\" -->\n";
    const cleaned = "## 目标与主要方案\n\n- 登录成功后进入首页\n\n## 必需证据\n\n<!-- harness:evidence id=\"manual-check\" phase=\"pre-merge\" -->\n";
    // 历史提交里先有一条不可执行声明，随后删掉；当前契约是删除后的版本，可以正常授权。
    repo.branch(BRANCH, { [PLAN]: "# 实施方案\n", [contract]: authorized, [ACCEPTANCE]: "- 登录成功后进入首页\n" });
    git(repo.root, "checkout", "-q", BRANCH);
    commit(repo.root, "docs(login): 删掉不可执行的声明\n\n- 与 verify.json 对齐", { [contract]: cleaned });
    git(repo.root, "checkout", "-q", "main");
    assert.equal(repo.cli("approve", "--branch", BRANCH, "--yes", "--note", QUOTE).status, 0);
    // 把授权记录改成“授权时契约还含那条不可执行声明”，模拟旧版本没有预检时留下的记录。
    const authorizedCommit = git(repo.root, "rev-parse", `${BRANCH}~1`);
    assert.equal(patchPlanRecord(repo, BRANCH, { branchCommit: authorizedCommit, contractHash: sha(authorized) }).status, 0);
    const text = repo.cli("status", "--branch", BRANCH).stdout;
    assert.match(text, /\[ok\] plan: 已有实施授权/, "机械修订不使授权失效");
    assert.match(text, /plan:mechanical: 授权后删除的必需证据声明本来就不可执行（browser-ui\(pre-merge\)）/);
    git(repo.root, "checkout", "-q", BRANCH);
    const tightened = cleaned.replace("## 目标与主要方案\n\n- 登录成功后进入首页\n", "## 目标与主要方案\n\n- 登录成功后进入首页\n- 失败时留在原页面\n");
    commit(repo.root, "docs(login): 调整目标\n\n- 补充失败行为", { [contract]: tightened });
    git(repo.root, "checkout", "-q", "main");
    assert.match(repo.cli("status", "--branch", BRANCH).stdout, /\[!!\] plan: 核心授权契约在授权后改过/, "正文变化仍要人确认");
  });
  test("账本记下授权的原话与清单指纹，记录被覆盖后仍可核对", () => {
    const repo = setup();
    repo.branch(BRANCH, { "src/big.js": code(10), [ACCEPTANCE]: "## 应该发生\n\n- 甲\n" });
    assert.equal(legacyPlanRecord(repo, BRANCH, { note: QUOTE }).status, 0);
    git(repo.root, "checkout", "-q", BRANCH);
    commit(repo.root, "docs(login): 改验收\n\n- 追加一条验收\n- 说明改动原因", { [ACCEPTANCE]: "## 应该发生\n\n- 甲\n- 乙\n" });
    git(repo.root, "checkout", "-q", "main");
    const preview = repo.cli("approve", "--branch", BRANCH);
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, new RegExp(`--confirm-contract ${sha("## 应该发生\n\n- 甲\n- 乙\n")}`));
    const staleStatus = repo.cli("status", "--branch", BRANCH);
    assert.match(staleStatus.stdout, /由人在自己的终端执行预览给出的 --confirm-contract 命令/);
    assert.doesNotMatch(staleStatus.stdout, /用户无需执行命令/);
    assert.equal(repo.cli("approve", "--branch", BRANCH, "--yes", "--note", "确认改成两条", "--confirm-contract", sha("## 应该发生\n\n- 甲\n- 乙\n")).status, 0);
    const ledger = readFileSync(join(repo.env.HARNESS_DATA_DIR, "ledger.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((event) => event.event === "plan.approve");
    assert.equal(ledger.length, 2);
    assert.equal(ledger[0].note, QUOTE, "旧授权被覆盖后，账本里仍要留下当时的原话");
    assert.match(ledger[0].acceptanceHash, /^[0-9a-f]{16}$/);
    assert.notEqual(ledger[0].acceptanceHash, ledger[1].acceptanceHash, "两次授权的清单指纹要能区分");
  });
  test("授权原话里的凭据在写入记录与账本前就被遮掉", () => {
    const repo = setup();
    repo.branch(BRANCH, { "src/big.js": code(10), [CONTRACT]: CONTRACT_TEXT, [ACCEPTANCE]: "## 应该发生\n\n- 甲\n" });
    const said = "确认：API_KEY=sk-live-abcdef123456 和 --token ghp-deadbeef 都可以跑";
    assert.equal(repo.cli("approve", "--branch", BRANCH, "--yes", "--note", said).status, 0);
    const record = JSON.parse(readFileSync(join(repo.env.HARNESS_DATA_DIR, "plan", "feat-login.json"), "utf8"));
    assert.doesNotMatch(record.note, /sk-live-abcdef123456/, "授权记录不能留下明文凭据");
    assert.doesNotMatch(record.note, /ghp-deadbeef/);
    assert.match(record.note, /确认：/);
    assert.match(record.note, /都可以跑/, "遮掉的只是凭据值，授权措辞要保留");
    const ledger = readFileSync(join(repo.env.HARNESS_DATA_DIR, "ledger.jsonl"), "utf8");
    assert.doesNotMatch(ledger, /sk-live-abcdef123456/);
    assert.doesNotMatch(ledger, /ghp-deadbeef/);
  });
  test("再次授权覆盖记录后，整份账本仍不含凭据", () => {
    const repo = setup();
    repo.branch(BRANCH, { "src/big.js": code(10), [ACCEPTANCE]: "## 应该发生\n\n- 甲\n" });
    const first = "先按这个跑，token=sk-first-abcdef123456";
    assert.equal(legacyPlanRecord(repo, BRANCH, { note: first }).status, 0);
    git(repo.root, "checkout", "-q", BRANCH);
    commit(repo.root, "docs(login): 补一条验收\n\n- 追加一条\n- 说明原因", { [ACCEPTANCE]: "## 应该发生\n\n- 甲\n- 乙\n" });
    git(repo.root, "checkout", "-q", "main");
    const second = "确认，password=hunter2-secret 这次也一样";
    assert.equal(repo.cli("approve", "--branch", BRANCH, "--yes", "--note", second, "--confirm-contract", sha("## 应该发生\n\n- 甲\n- 乙\n")).status, 0);
    const ledger = readFileSync(join(repo.env.HARNESS_DATA_DIR, "ledger.jsonl"), "utf8");
    assert.doesNotMatch(ledger, /sk-first-abcdef123456/, "被覆盖的那次授权同样不能留明文");
    assert.doesNotMatch(ledger, /hunter2-secret/);
    const approvals = ledger.split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((event) => event.event === "plan.approve");
    assert.equal(approvals.length, 2, "两次授权都要留在账本里，措辞与指纹仍可追溯");
    assert.ok(approvals.every((event) => /^[0-9a-f]{16}$/.test(event.acceptanceHash)));
  });
  test("未启用 plan-first 的项目不受影响", () => {
    const repo = makeRepo();
    register(repo);
    repo.branch("feat/big", { "src/big.js": code(800) });
    const merged = landed(repo, "feat/big");
    assert.equal(merged.status, 0, merged.stderr);
  });
  test("升级会刷新 AGENTS.md 的托管块，块外内容保留", () => {
    const repo = setup();
    write(repo.root, "AGENTS.md", "# 项目规范\n\n自己的规则\n\n<!-- harness:start -->\n旧内容\n<!-- harness:end -->\n");
    assert.equal(repo.cli("upgrade").status, 0);
    const text = readFileSync(join(repo.root, "AGENTS.md"), "utf8");
    assert.match(text, /自己的规则/);
    assert.doesNotMatch(text, /旧内容/);
    assert.match(text, /先判断任务分级/);
    assert.match(text, /用户表达开始实施的意思才算授权/);
    assert.match(text, /已授权的任务连续推进到交付/);
    assert.match(text, /每一轮以工具调用推进/);
    assert.match(text, /回应客户端的进度提醒后继续调用工具，不结束这一轮/);
    assert.match(text, /先红后绿/);
  });
});
