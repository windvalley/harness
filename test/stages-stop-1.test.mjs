import { describe, test } from "node:test";
import { C1, D2, D3, FILE, STAGES, STAGE_TEXT, acc, approveStages, carrierFiles, carrierLanded, code, derive, grantFiles, json, landed, ledger, setup, stageFiles, status, stop, touch } from "./stages-shared.mjs";
import { strict as assert } from "node:assert";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "./helpers.mjs";
describe("多阶段方案的收尾检查", () => {
  test("阶段合入后下一阶段没有分支时给出续跑欠项；下一阶段有未交付分支时提示接着完成；全部合入后放行", () => {
    const repo = setup();
    repo.branch(C1, carrierFiles());
    assert.equal(approveStages(repo, C1).status, 0);
    touch(repo, C1);
    landed(repo, C1);

    let owed = stop(repo);
    assert.equal(owed?.decision, "block");
    assert.match(owed.reason, /feat\/alpha-1：方案 docs\/changes\/alpha\/stages\.json 还有后续阶段 s2（响应）没有开始/);
    assert.match(owed.reason, /从 main 创建分支 feat\/alpha-2/);
    assert.match(owed.reason, /把 docs\/changes\/alpha\/s2\.md 复制为该分支的验收清单 \.harness\/acceptance\/feat-alpha-2\.md 并复制核心授权契约 docs\/changes\/alpha\/contract\.md，提交后/);
    assert.match(owed.reason, /harness approve --branch feat\/alpha-2 --yes --from-stages docs\/changes\/alpha\/stages\.json --stage s2/);
    assert.match(status(repo, C1), /\[-\] stages: 方案 docs\/changes\/alpha\/stages\.json：本分支是阶段 s1，已合入 1\/3 个阶段，下一阶段 s2（响应）/);

    repo.branch(D2, stageFiles(D2, STAGE_TEXT.s2, "beta"));
    assert.equal(derive(repo, D2, "s2").status, 0);
    owed = stop(repo);
    assert.equal(owed?.decision, "block");
    assert.match(owed.reason, /下一阶段 s2 在分支 feat\/alpha-2 上还没有交付；下一步 接着完成分支 feat\/alpha-2：harness status --branch feat\/alpha-2/);

    landed(repo, D2);
    owed = stop(repo);
    assert.equal(owed?.decision, "block");
    assert.match(owed.reason, /还有后续阶段 s3（降噪）没有开始/);

    repo.branch(D3, stageFiles(D3, STAGE_TEXT.s3, "gamma"));
    assert.equal(derive(repo, D3, "s3").status, 0);
    landed(repo, D3);
    assert.equal(stop(repo), null, "全部阶段合入后放行");
    assert.match(status(repo, C1), /已合入 3\/3 个阶段，全部阶段已合入/);
  });
  test("方案级授权失效时不生成续跑欠项，放行并提示需要用户重新授权；与其他分支的欠项一起列出", () => {
    const repo = carrierLanded();
    touch(repo, C1);
    const [file] = grantFiles(repo);
    const original = readFileSync(file, "utf8");
    rmSync(file);
    const released = stop(repo);
    assert.equal(released?.decision, undefined, "要人重新授权，不拦");
    assert.match(released.systemMessage, /feat\/alpha-1/);
    assert.match(released.systemMessage, /阶段授权记录无效/);
    assert.match(released.systemMessage, /需要用户重新授权/);
    assert.equal(stop(repo), null, "同一提示不重复");

    const other = "session-other";
    touch(repo, C1, other);
    repo.branch("feat/other", { "src/other.js": code(2, "o") });
    touch(repo, "feat/other", other);
    const both = stop(repo, other);
    assert.equal(both?.decision, "block");
    assert.match(both.reason, /feat\/other：还差/);
    assert.match(both.reason, /另外需要用户处理：.*feat\/alpha-1.*需要用户重新授权/);

    writeFileSync(file, original);
    repo.branch("docs/alpha-tweak", { [FILE]: json({ stages: [...STAGES.stages, { id: "s4", title: "分析", branch: "feat/alpha-4", acceptance: "docs/changes/alpha/s3.md" }] }) });
    landed(repo, "docs/alpha-tweak");
    const third = "session-third";
    touch(repo, C1, third);
    const changed = stop(repo, third);
    assert.equal(changed?.decision, undefined);
    assert.match(changed.systemMessage, /主分支上的阶段文件与授权时不一致/);
  });
  test("提示问题消除后再出现时重新提示", () => {
    const repo = carrierLanded();
    touch(repo, C1);
    const [file] = grantFiles(repo);
    const original = readFileSync(file, "utf8");
    rmSync(file);
    assert.match(stop(repo)?.systemMessage ?? "", /需要用户重新授权/);
    assert.equal(stop(repo), null);
    writeFileSync(file, original);
    assert.equal(stop(repo)?.decision, "block", "授权恢复后回到下一阶段的欠项");
    rmSync(file);
    assert.match(stop(repo)?.systemMessage ?? "", /需要用户重新授权/, "同一问题再次出现时重新提示");
  });
});
