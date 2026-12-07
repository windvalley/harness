import { describe, test } from "node:test";
import { C1, CONTRACT_TEXT, D2, D3, FILE, LEGACY_STAGES, PLAN, POLICY, QUOTE, STAGES, STAGE_TEXT, acc, approveStages, approvedLine, carrierFiles, carrierLanded, code, derive, grantFiles, json, landed, ledger, legacyCarrier, reviewSource, setup, sha, stageConfirmation, stageFiles, status, stop, touch } from "./stages-shared.mjs";
import { strict as assert } from "node:assert";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APPROVE, commit, fakeReviewer, git } from "./helpers.mjs";
describe("多阶段方案授权", () => {
  test("在开头插入新阶段时只报告新增，不误报顺序变化", () => {
    const repo = setup();
    repo.branch(C1, carrierFiles());
    assert.equal(approveStages(repo, C1).status, 0);

    git(repo.root, "checkout", "-q", C1);
    const inserted = {
      stages: [
        { id: "s0", title: "准备", branch: "feat/alpha-0", acceptance: "docs/changes/alpha/s0.md" },
        ...STAGES.stages,
      ],
    };
    writeFileSync(join(repo.root, FILE), json(inserted));
    writeFileSync(join(repo.root, "docs/changes/alpha/s0.md"), "- 阶段零验收\n");
    git(repo.root, "add", "-A");
    git(repo.root, "commit", "-q", "-m", "docs(alpha): 增加前置阶段\n\n- 新增 s0\n- 其余顺序不变");
    git(repo.root, "checkout", "-q", "main");

    const text = status(repo, C1);
    assert.match(text, /新增阶段 s0/);
    assert.doesNotMatch(text, /阶段顺序由/, "共有阶段的相对顺序没变");
  });
  test("派生分支的清单改动、来源记录缺失或被改动时判为未授权，改回后恢复", () => {
    const repo = legacyCarrier();
    repo.branch(D2, stageFiles(D2, STAGE_TEXT.s2, "beta"));
    assert.equal(derive(repo, D2, "s2").status, 0);
    assert.match(status(repo, D2), approvedLine);
    assert.equal(reviewSource(repo, D2), "approved");

    git(repo.root, "checkout", "-q", D2);
    writeFileSync(join(repo.root, acc(D2)), "- 阶段二验收（改）\n");
    git(repo.root, "commit", "-q", "-am", "docs(alpha): 调整清单\n\n- 修改本分支清单");
    git(repo.root, "checkout", "-q", "main");
    assert.match(status(repo, D2), /交付前待确认授权材料/);
    git(repo.root, "checkout", "-q", D2);
    writeFileSync(join(repo.root, acc(D2)), STAGE_TEXT.s2);
    git(repo.root, "commit", "-q", "-am", "docs(alpha): 改回清单\n\n- 恢复本分支清单");
    git(repo.root, "checkout", "-q", "main");
    assert.match(status(repo, D2), approvedLine, "改回授权过的内容后恢复");

    const [file] = grantFiles(repo);
    const original = readFileSync(file, "utf8");
    writeFileSync(file, original.replace(/"approvedAt": "[^"]+"/, '"approvedAt": "2000-01-01T00:00:00.000Z"'));
    let text = status(repo, D2);
    assert.match(text, /交付前待确认授权材料/);
    assert.match(text, /阶段授权记录无效/);
    rmSync(file);
    text = status(repo, D2);
    assert.match(text, /交付前待确认授权材料/);
    assert.match(text, /阶段授权记录无效/);
    writeFileSync(file, original);
    assert.match(status(repo, D2), approvedLine);
  });
  test("重新授权只改一个阶段：改动阶段的派生授权失效，未改阶段的保持有效；改回原内容后恢复；旧携带分支失效；不依赖授权时间", () => {
    const repo = legacyCarrier();
    repo.branch(D2, stageFiles(D2, STAGE_TEXT.s2, "beta"));
    assert.equal(derive(repo, D2, "s2").status, 0);

    const revise = (branch, files, stage, note) => {
      repo.branch(branch, {
        [PLAN]: `# 实施方案（${branch}）\n`,
        "docs/changes/alpha/contract.md": CONTRACT_TEXT,
        [`src/${branch.replace(/[^0-9A-Za-z._-]+/g, "-")}.js`]: code(10),
        ...files,
        [acc(branch)]: `- ${branch}\n`,
      });
      const result = repo.cli("approve", "--branch", branch, "--yes", "--note", note, "--stages", FILE, "--stage", stage);
      assert.equal(result.status, 0, result.stderr);
    };

    revise("docs/revise-a", { "docs/changes/alpha/s3.md": "- 阶段三验收（修订）\n" }, "s3", "同意修订阶段三");
    assert.match(status(repo, D2), approvedLine, "只改了阶段三，阶段二的派生授权不受影响");
    assert.match(status(repo, "docs/revise-a"), approvedLine);

    revise("docs/revise-b", { "docs/changes/alpha/s2.md": "- 阶段二验收（修订）\n" }, "s2", "同意修订阶段二");
    let text = status(repo, D2);
    assert.match(text, /交付前待确认授权材料/);
    assert.match(text, /阶段 s2 的验收清单与方案授权不一致/);
    text = status(repo, "docs/revise-a");
    assert.match(text, /交付前待确认授权材料/);
    assert.match(text, /已在分支 docs\/revise-b 重新授权/);

    revise("docs/revise-c", {}, "s2", "同意恢复阶段二");
    assert.match(status(repo, D2), approvedLine, "阶段二改回授权过的内容后恢复");
  });
});
