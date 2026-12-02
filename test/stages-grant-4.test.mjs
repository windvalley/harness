import { describe, test } from "node:test";
import { C1, CONTRACT_TEXT, D2, D3, FILE, LEGACY_STAGES, PLAN, POLICY, QUOTE, STAGES, STAGE_TEXT, acc, approveStages, approvedLine, carrierFiles, carrierLanded, code, derive, grantFiles, json, landed, ledger, legacyCarrier, reviewSource, setup, sha, stageConfirmation, stageFiles, status, stop, touch } from "./stages-shared.mjs";
import { strict as assert } from "node:assert";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APPROVE, commit, fakeReviewer, git } from "./helpers.mjs";
describe("多阶段方案授权", () => {
  test("approve --stages 拒绝阶段 id 重复、阶段文件或阶段清单未提交、路径不在约定里与未知阶段", () => {
    const repo = setup();
    const duplicate = { stages: [STAGES.stages[0], { ...STAGES.stages[1], id: "s1" }] };
    repo.branch("feat/dup", carrierFiles({ [FILE]: json(duplicate), [acc("feat/dup")]: STAGE_TEXT.s1 }));
    const dup = approveStages(repo, "feat/dup");
    assert.notEqual(dup.status, 0);
    assert.match(dup.stderr, /阶段 id 重复: s1/);

    const missing = carrierFiles({ [acc("feat/missing")]: STAGE_TEXT.s1 });
    delete missing["docs/changes/alpha/s3.md"];
    repo.branch("feat/missing", missing);
    const noAcceptance = approveStages(repo, "feat/missing");
    assert.notEqual(noAcceptance.status, 0);
    assert.match(noAcceptance.stderr, /阶段 s3 的验收清单 docs\/changes\/alpha\/s3\.md 还没有提交到分支/);

    repo.branch("feat/nofile", { [PLAN]: "# 方案\n", [acc("feat/nofile")]: STAGE_TEXT.s1 });
    const noFile = approveStages(repo, "feat/nofile");
    assert.notEqual(noFile.status, 0);
    assert.match(noFile.stderr, /阶段文件 docs\/changes\/alpha\/stages\.json 还没有提交到分支/);

    const outside = repo.cli("approve", "--branch", "feat/dup", "--yes", "--note", QUOTE, "--stages", "docs/stages.json");
    assert.notEqual(outside.status, 0);
    assert.match(outside.stderr, /intent\.plan\.stages/);

    repo.branch(C1, carrierFiles());
    const unknown = approveStages(repo, C1, "--stage", "s9");
    assert.notEqual(unknown.status, 0);
    assert.match(unknown.stderr, /没有阶段 s9/);
    assert.equal(grantFiles(repo).length, 0, "拒绝时不写记录");
  });
  test("建议分支名不符合当前命名规则时只提示，不拒绝", () => {
    const rule = { id: "branch-name", kind: "branch-name", pattern: "^(feat|fix|docs)/[a-z0-9-]+$", reason: "分支用类型前缀", fix: "改用 feat/<任务>" };
    const repo = setup({ ...POLICY, rules: [rule] });
    const named = { stages: [STAGES.stages[0], { ...STAGES.stages[1], branch: "Alpha_Two" }, STAGES.stages[2]] };
    repo.branch(C1, carrierFiles({ [FILE]: json(named) }));
    const approved = approveStages(repo, C1);
    assert.equal(approved.status, 0, approved.stderr);
    assert.match(approved.stderr, /阶段 s2 的建议分支名 Alpha_Two 不符合当前分支命名规则/);
  });
  test("approve --from-stages 不接受 --note，照搬原话并注明阶段；拒绝主分支阶段文件不一致、清单不一致与前序阶段未合入；改名后仍可派生", () => {
    const repo = setup();
    repo.branch(C1, carrierFiles());
    assert.equal(approveStages(repo, C1).status, 0);
    repo.branch("feat/early", stageFiles("feat/early", STAGE_TEXT.s2, "early"));
    const early = derive(repo, "feat/early", "s2");
    assert.notEqual(early.status, 0);
    assert.match(early.stderr, /主分支上的阶段文件 docs\/changes\/alpha\/stages\.json 与方案授权时不一致或不存在/);
    landed(repo, C1);

    repo.branch(D2, stageFiles(D2, STAGE_TEXT.s2, "beta"));
    const withNote = derive(repo, D2, "s2", "--note", "同意");
    assert.notEqual(withNote.status, 0);
    assert.match(withNote.stderr, /--from-stages 不接受 --note/);

    repo.branch(D3, stageFiles(D3, STAGE_TEXT.s3, "gamma"));
    const tooEarly = derive(repo, D3, "s3");
    assert.notEqual(tooEarly.status, 0);
    assert.match(tooEarly.stderr, /前序阶段 s2 还没有合入主分支/);

    // 阶段有核心契约时，本分支把阶段清单细化后仍可继承授权。
    repo.branch("feat/alpha-2b", stageFiles("feat/alpha-2b", "- 改过的阶段二\n", "delta"));
    const changed = derive(repo, "feat/alpha-2b", "s2");
    assert.equal(changed.status, 0, changed.stderr);

    const renamed = "fix/alpha-two";
    repo.branch(renamed, stageFiles(renamed, STAGE_TEXT.s2, "epsilon"));
    const derived = derive(repo, renamed, "s2");
    assert.equal(derived.status, 0, derived.stderr);
    assert.match(derived.stdout, new RegExp(`已按方案 docs/changes/alpha/stages\\.json 的授权记录 ${renamed} 的阶段 s2 授权（依据：${QUOTE}；验收清单 \\.harness/acceptance/fix-alpha-two\\.md）`));
    assert.match(status(repo, renamed), new RegExp(`已有实施授权.*依据：${QUOTE}`));
    const event = ledger(repo).filter((item) => item.event === "plan.approve").at(-1);
    assert.deepEqual([event.branch, event.stages, event.stage, event.role], [renamed, FILE, "s2", "derived"]);

    landed(repo, renamed);
    const third = derive(repo, D3, "s3");
    assert.equal(third.status, 0, third.stderr);
  });
});
