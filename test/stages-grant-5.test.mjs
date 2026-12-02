import { describe, test } from "node:test";
import { C1, CONTRACT_TEXT, D2, D3, FILE, LEGACY_STAGES, PLAN, POLICY, QUOTE, STAGES, STAGE_TEXT, acc, approveStages, approvedLine, carrierFiles, carrierLanded, code, derive, grantFiles, json, landed, ledger, legacyCarrier, reviewSource, setup, sha, stageConfirmation, stageFiles, status, stop, touch } from "./stages-shared.mjs";
import { strict as assert } from "node:assert";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APPROVE, commit, fakeReviewer, git } from "./helpers.mjs";
describe("多阶段方案授权", () => {
  test("阶段分支合并后被删除，按账本里的本地合并或远程推送记录认定已合入", () => {
    const repo = carrierLanded();
    git(repo.root, "branch", "-D", C1);
    repo.branch(D2, stageFiles(D2, STAGE_TEXT.s2, "beta"));
    const second = derive(repo, D2, "s2");
    assert.equal(second.status, 0, second.stderr);

    landed(repo, D2);
    git(repo.root, "branch", "-D", D2);
    // 远程交付只有推送记录，由平台合入：把本地合并记录换成推送记录。
    const file = join(repo.env.HARNESS_DATA_DIR, "ledger.jsonl");
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const rewritten = lines.map((event) => (event.event === "merge" && event.branch === D2 ? { at: event.at, event: "submit.push", branch: D2, head: event.head, remote: "origin" } : event));
    writeFileSync(file, `${rewritten.map((event) => JSON.stringify(event)).join("\n")}\n`);
    repo.branch(D3, stageFiles(D3, STAGE_TEXT.s3, "gamma"));
    const third = derive(repo, D3, "s3");
    assert.equal(third.status, 0, third.stderr);
  });
  test("携带分支授权后改了阶段文件要重新授权；阶段清单在契约范围内可继续细化", () => {
    const repo = setup();
    repo.branch(C1, carrierFiles());
    assert.equal(approveStages(repo, C1).status, 0);
    touch(repo, C1);
    assert.equal(reviewSource(repo, C1), "approved");
    assert.equal(stop(repo)?.decision, "block", "授权有效时缺验证要接着做");

    git(repo.root, "checkout", "-q", C1);
    const edited = { stages: [{ ...STAGES.stages[0], title: "基础（改）" }, ...STAGES.stages.slice(1)] };
    writeFileSync(join(repo.root, FILE), json(edited));
    git(repo.root, "commit", "-q", "-am", "docs(alpha): 调整阶段\n\n- 修改阶段标题");
    git(repo.root, "checkout", "-q", "main");
    let text = status(repo, C1);
    assert.match(text, /交付前待确认授权材料/);
    assert.match(text, /方案材料在授权后改过，需要向用户说明并重新授权/);
    fakeReviewer(repo, APPROVE);
    assert.equal(repo.cli("verify", "--branch", C1).status, 0);
    assert.equal(repo.cli("review", "--branch", C1).status, 0);
    const refused = repo.cli("merge", "--branch", C1);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /plan_reconfirm/);
    assert.notEqual(reviewSource(repo, C1), "approved");
    assert.match(stop(repo)?.systemMessage ?? "", /交付前需要你确认/, "失效后交付前要人确认，收尾检查提示用户");

    const preview = repo.cli("approve", "--branch", C1, "--stages", FILE, "--stage", "s1");
    assert.equal(preview.status, 0, preview.stderr);
    assert.ok(preview.stdout.includes(`由人在自己的终端执行：.harness/bin/harness approve --branch feat/alpha-1 --yes --note "<用户针对本次差异的新确认>" --confirm-contract ${stageConfirmation(edited.stages)} --stages docs/changes/alpha/stages.json --stage s1`));
    assert.match(text, /Agent 先运行 harness approve --branch feat\/alpha-1 --stages docs\/changes\/alpha\/stages\.json --stage s1 展示授权差异/);
    assert.doesNotMatch(text, /用户无需执行命令/);
    const rejectedReapproval = approveStages(repo, C1);
    assert.notEqual(rejectedReapproval.status, 0);
    const preserved = JSON.parse(readFileSync(grantFiles(repo)[0], "utf8"));
    assert.equal(preserved.stagesHash, sha(json(STAGES)), "未确认新契约前不能覆盖旧方案授权");
    assert.equal(approveStages(repo, C1, "--confirm-contract", stageConfirmation(edited.stages)).status, 0);
    assert.match(status(repo, C1), approvedLine);
    // 阶段清单属于验收细节，契约没变就不再打断；阶段文件本身仍是交付范围的承诺。
    git(repo.root, "checkout", "-q", C1);
    writeFileSync(join(repo.root, "docs/changes/alpha/s3.md"), "- 阶段三验收（改）\n");
    git(repo.root, "commit", "-q", "-am", "docs(alpha): 调整阶段三\n\n- 修改阶段三清单");
    git(repo.root, "checkout", "-q", "main");
    assert.match(status(repo, C1), approvedLine);
    assert.equal(reviewSource(repo, C1), "approved", "改的是其他阶段的清单，本分支清单、行为说明与方案都没变");

    git(repo.root, "checkout", "-q", C1);
    writeFileSync(join(repo.root, acc(C1)), "- 阶段一验收（细化）\n");
    git(repo.root, "commit", "-q", "-am", "docs(alpha): 细化阶段一\n\n- 修改本分支清单");
    git(repo.root, "checkout", "-q", "main");
    assert.match(status(repo, C1), approvedLine);
    assert.equal(reviewSource(repo, C1), "revised", "本分支清单在授权后有修订，评审要看到");

    git(repo.root, "checkout", "-q", C1);
    writeFileSync(join(repo.root, "docs/changes/alpha/contract.md"), "## 目标与主要方案\n\n- 改成别的交付顺序\n");
    git(repo.root, "commit", "-q", "-am", "docs(alpha): 改核心契约\n\n- 需要重新确认");
    git(repo.root, "checkout", "-q", "main");
    text = status(repo, C1);
    assert.match(text, /交付前待确认授权材料/);
    assert.match(text, /核心授权契约在授权后改过/);
  });
  test("只交换阶段顺序时指出顺序变化，不当成排版变化", () => {
    const repo = setup();
    repo.branch(C1, carrierFiles());
    assert.equal(approveStages(repo, C1).status, 0);

    git(repo.root, "checkout", "-q", C1);
    // 字段都不动，只把 s1 与 s2 的位置对调：阶段派生按数组顺序检查前序是否已合入。
    writeFileSync(join(repo.root, FILE), json({ stages: [STAGES.stages[1], STAGES.stages[0], STAGES.stages[2]] }));
    git(repo.root, "commit", "-q", "-am", "docs(alpha): 调整阶段顺序\n\n- 交换前两个阶段\n- 字段不变");
    git(repo.root, "checkout", "-q", "main");

    const text = status(repo, C1);
    assert.match(text, /阶段顺序由 s1 -> s2 -> s3 改为 s2 -> s1 -> s3/, "换序改变交付条件，不能报成无关改动");
    assert.doesNotMatch(text, /只有排版或无关字段变化/);
  });
});
