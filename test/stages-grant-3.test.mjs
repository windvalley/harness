import { describe, test } from "node:test";
import { C1, CONTRACT_TEXT, D2, D3, FILE, LEGACY_STAGES, PLAN, POLICY, QUOTE, STAGES, STAGE_TEXT, acc, approveStages, approvedLine, carrierFiles, carrierLanded, code, derive, grantFiles, json, landed, ledger, legacyCarrier, reviewSource, setup, sha, stageConfirmation, stageFiles, status, stop, touch } from "./stages-shared.mjs";
import { strict as assert } from "node:assert";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APPROVE, commit, fakeReviewer, git } from "./helpers.mjs";
describe("多阶段方案授权", () => {
  test("首次方案级授权要求每个阶段有核心契约，拒绝时点名阶段且不写记录", () => {
    const repo = setup();
    const partial = { stages: [STAGES.stages[0], ...LEGACY_STAGES.stages.slice(1)] };
    repo.branch(C1, carrierFiles({ [FILE]: json(partial) }));
    const refused = approveStages(repo, C1);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /阶段 s2、s3 没有核心授权契约/);
    assert.equal(grantFiles(repo).length, 0, "拒绝时不写方案级授权");
    assert.equal(ledger(repo).filter((event) => event.event === "plan.approve").length, 0);
  });
  test("没有阶段文件时，普通授权与 status 不出现阶段逻辑", () => {
    const repo = setup();
    repo.branch("feat/plain", { [acc("feat/plain")]: "- 普通任务\n", "docs/changes/plain/contract.md": CONTRACT_TEXT, "src/plain.js": code(10) });
    assert.equal(repo.cli("approve", "--branch", "feat/plain", "--yes", "--note", QUOTE).status, 0);
    const text = status(repo, "feat/plain");
    assert.match(text, approvedLine);
    assert.doesNotMatch(text, /stages:/);
    assert.equal(grantFiles(repo).length, 0);
    assert.equal(ledger(repo).filter((event) => event.event === "plan.approve" && event.stages).length, 0);
  });
  test("approve --stages 记录原话、阶段文件与各阶段清单哈希和携带阶段；按文件路径做键，重新授权覆盖并在账本留痕", () => {
    const repo = setup();
    repo.branch(C1, carrierFiles());
    const approved = approveStages(repo, C1);
    assert.equal(approved.status, 0, approved.stderr);
    assert.match(approved.stdout, /全部 3 个阶段/);
    assert.match(approved.stdout, /对应阶段 s1/);

    const files = grantFiles(repo);
    assert.equal(files.length, 1);
    const grant = JSON.parse(readFileSync(files[0], "utf8"));
    assert.equal(grant.file, FILE);
    assert.equal(grant.note, QUOTE);
    assert.equal(grant.stagesHash, sha(json(STAGES)));
    assert.deepEqual(grant.stages.map((stage) => [stage.id, stage.acceptanceHash]), [
      ["s1", sha(STAGE_TEXT.s1)],
      ["s2", sha(STAGE_TEXT.s2)],
      ["s3", sha(STAGE_TEXT.s3)],
    ]);
    assert.deepEqual(grant.carrier, { branch: C1, stage: "s1" });

    const text = status(repo, C1);
    assert.match(text, approvedLine);
    assert.match(text, /\[-\] stages: 方案 docs\/changes\/alpha\/stages\.json：本分支是阶段 s1，已合入 0\/3 个阶段，下一阶段 s2（响应）/);

    const again = repo.cli("approve", "--branch", C1, "--yes", "--note", "同意，重新授权", "--stages", FILE);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(grantFiles(repo).length, 1, "同一份方案只有一条当前记录");
    assert.equal(JSON.parse(readFileSync(files[0], "utf8")).note, "同意，重新授权");
    const events = ledger(repo).filter((event) => event.event === "plan.approve" && event.stages === FILE);
    assert.equal(events.length, 2, "每次授权都在账本留痕");
    assert.deepEqual([events[0].stage, events[0].role], ["s1", "carrier"]);
  });
  test("多阶段核心契约允许阶段验收细化，派生阶段仍绑定各自契约", () => {
    const repo = setup();
    const contracts = Object.fromEntries(STAGES.stages.map((item) => [item.id, `docs/changes/alpha/${item.id}-contract.md`]));
    const staged = { stages: STAGES.stages.map((item) => ({ ...item, contract: contracts[item.id] })) };
    repo.branch(C1, carrierFiles({
      [FILE]: json(staged),
      ...Object.fromEntries(Object.values(contracts).map((path) => [path, "# 核心契约\n\n- 保持权限边界\n"])),
    }));
    assert.equal(approveStages(repo, C1).status, 0);
    const carrierGrant = JSON.parse(readFileSync(join(repo.env.HARNESS_DATA_DIR, "plan", "feat-alpha-1.json"), "utf8"));
    assert.equal(carrierGrant.contractPath, contracts.s1, "首阶段绑定阶段文件指定的契约");
    assert.equal(carrierGrant.contractHash, sha("# 核心契约\n\n- 保持权限边界\n"));
    landed(repo, C1);

    repo.branch(D2, {
      ...stageFiles(D2, STAGE_TEXT.s2, "alpha2"),
      [contracts.s2]: "# 核心契约\n\n- 保持权限边界\n",
    });
    assert.equal(derive(repo, D2, "s2").status, 0);
    git(repo.root, "checkout", "-q", D2);
    commit(repo.root, "docs(alpha): 细化阶段验收\n\n- 保持核心契约不变", { [acc(D2)]: "- 阶段二验收\n- 失败时可以重试\n" });
    git(repo.root, "checkout", "-q", "main");
    assert.match(status(repo, D2), approvedLine);

    git(repo.root, "checkout", "-q", D2);
    commit(repo.root, "docs(alpha): 调整阶段契约\n\n- 需要重新确认", { [contracts.s2]: "# 核心契约\n\n- 改为扩大权限\n" });
    git(repo.root, "checkout", "-q", "main");
    assert.match(status(repo, D2), /核心授权契约在授权后改过/);
  });
});
