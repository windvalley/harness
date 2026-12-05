import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { BRANCH, agentCommit, bashCall, hook, linkedTask, setup, stop, toolCall, writeCall } from "./stop-shared.mjs";
import { CONFIG, commit, commitWith, git, sh, write, writeReview } from "./helpers.mjs";

describe("收尾检查", () => {
  test("只差人工确认门禁改动时放行；上报阻塞后放行，之后又有提交时重新核对", () => {
    const repo = setup();
    const dir = linkedTask(repo);
    const policy = { version: 1, presets: ["secrets"], disabled: [], rules: [] };
    agentCommit(repo, dir, { ".harness/policy.json": `${JSON.stringify(policy, null, 2)}\n`, "src/a.js": "a\n" });
    assert.equal(repo.cli("verify", "--branch", BRANCH).status, 0);
    writeReview(repo, git(repo.root, "rev-parse", BRANCH), "approve");
    assert.match(repo.cli("status", "--branch", BRANCH).stdout, /门禁改动待确认/);
    assert.match(stop(repo)?.systemMessage, /门禁改动待确认/, "剩下的是人工确认，放行并提示");
    assert.equal(stop(repo), null, "相同人工事项不重复提示");

    const escalated = linkedTask(repo, "task/b");
    agentCommit(repo, escalated, { "src/b.js": "b\n" });
    assert.equal(stop(repo)?.decision, "block");
    const opened = sh(repo.root, join(repo.root, ".harness/bin/harness"), ["escalate", "open"], repo.env, JSON.stringify({
      situation: "评审后端不可用",
      attempted: "重试三次",
      blocker: "评审进程报错",
      options: [{ id: "a", summary: "等恢复后重跑" }, { id: "b", summary: "改用 codex 后端" }],
      defaultAction: "a",
      context: { branch: "task/b" },
    }));
    assert.equal(opened.status, 0, opened.stderr);
    assert.match(stop(repo, { active: true })?.systemMessage, /task\/b：已上报阻塞，等待人工答复/, "已上报，放行并提示");
    assert.equal(stop(repo, { active: true }), null);

    agentCommit(repo, escalated, { "src/b2.js": "b2\n" });
    assert.equal(stop(repo, { active: true })?.decision, "block", "上报之后又提交了，旧上报不再算数");
  });
  test("验证环境阻塞沿用 status 下一步，不要求环境修复必须提交", () => {
    const repo = setup({ project: { ".harness/verify.json": { version: 1, checks: [
      { id: "missing", tier: "gate", when: ["src/**"], cmd: ["harness-missing-stop-command-xyz"] },
    ], docOnly: { match: [], exclude: [] } } } });
    const dir = linkedTask(repo);
    agentCommit(repo, dir, { "src/a.js": "a\n" });
    assert.equal(repo.cli("verify", "--branch", BRANCH).status, 1);
    const pending = stop(repo);
    assert.equal(pending?.decision, "block");
    assert.match(pending.reason, /下一步 安装缺少的工具并核对 PATH/);
    assert.doesNotMatch(pending.reason, /修好失败的检查并提交/);
  });
  test("上报绑定 SHA，回填相同提交时间的新提交也会使旧上报过期", () => {
    const repo = setup();
    const dir = linkedTask(repo);
    const earlier = "2020-01-01T00:00:00Z";
    toolCall(repo, writeCall(join(dir, "src/a.js")));
    commitWith(dir, { ...repo.env, GIT_AUTHOR_DATE: earlier, GIT_COMMITTER_DATE: earlier }, "feat(demo): 初次提交\n\n- 增加示例\n- 固定时间", { "src/a.js": "a\n" });
    const opened = sh(repo.root, join(repo.root, ".harness/bin/harness"), ["escalate", "open"], repo.env, JSON.stringify({
      situation: "评审工具不可用", attempted: "检查安装", blocker: "无法启动",
      options: [{ id: "a", summary: "等恢复" }, { id: "b", summary: "修复工具" }], defaultAction: "a", context: { branch: BRANCH },
    }));
    assert.equal(opened.status, 0, opened.stderr);
    assert.match(stop(repo)?.systemMessage, /等待人工答复/, "对应原 SHA 的上报允许等待");
    assert.equal(stop(repo), null);
    commitWith(dir, { ...repo.env, GIT_AUTHOR_DATE: earlier, GIT_COMMITTER_DATE: earlier }, "feat(demo): 后续提交\n\n- 增加另一文件\n- 保持旧时间", { "src/b.js": "b\n" });
    assert.equal(stop(repo)?.decision, "block", "新 SHA 必须重新核对，不比较 Git 时间");
  });
  test("旧上报没有 head 时保守视为过期，不按时间放行", () => {
    const repo = setup();
    const dir = linkedTask(repo);
    agentCommit(repo, dir, { "src/a.js": "a\n" });
    const opened = sh(repo.root, join(repo.root, ".harness/bin/harness"), ["escalate", "open"], repo.env, JSON.stringify({
      situation: "验证工具不可用", attempted: "检查安装", blocker: "无法启动",
      options: [{ id: "a", summary: "等恢复" }, { id: "b", summary: "修复工具" }], defaultAction: "a", context: { branch: BRANCH },
    }));
    assert.equal(opened.status, 0, opened.stderr);
    const record = JSON.parse(opened.stdout);
    delete record.context.head;
    writeFileSync(join(repo.env.HARNESS_DATA_DIR, "escalations", `${record.id}.json`), JSON.stringify(record));
    assert.equal(stop(repo)?.decision, "block");
  });
  test("技术消除上报不会填补验证和评审门禁，也不会继续放行收尾", () => {
    const repo = setup();
    const dir = linkedTask(repo);
    agentCommit(repo, dir, { "src/a.js": "a\n" });
    const result = sh(repo.root, process.execPath, ["--input-type=module", "-e", `
      import * as escalation from ${JSON.stringify(join(new URL("..", import.meta.url).pathname, "src/escalate/escalate.mjs"))};
      const record = escalation.openEscalation(process.cwd(), {
        situation: "工具缺失", attempted: "检查安装", blocker: "无法启动",
        options: [{ id: "a", summary: "等恢复" }, { id: "b", summary: "修复工具" }], defaultAction: "a", context: { branch: "${BRANCH}" },
      });
      escalation.resolveEscalation(process.cwd(), record.id, { reason: "工具已恢复", evidence: "tool-probe:passed" });
    `], repo.env);
    assert.equal(result.status, 0, result.stderr);
    const pending = stop(repo);
    assert.equal(pending?.decision, "block");
    assert.match(pending.reason, /缺验证证据、缺独立评审/);
    const merge = repo.cli("merge", "--branch", BRANCH);
    assert.notEqual(merge.status, 0);
    assert.match(merge.stderr, /review_missing/);
  });
  test("先方案后实施：只交了方案、等用户同意时放行；记录授权后开始实施就要推进到交付", () => {
    const config = { ...CONFIG, intent: { ...CONFIG.intent, plan: { maxLines: 5 } } };
    const policy = { version: 1, presets: ["secrets", "git-safety", "gate-self", "plan-first"], disabled: [], rules: [] };
    const repo = setup({ project: { ".harness/config.json": config, ".harness/policy.json": policy } });
    const dir = linkedTask(repo, "feat/login");
    agentCommit(repo, dir, {
      "docs/changes/login/plan.md": "# 实施方案\n",
      "docs/changes/login/contract.md": "## 目标与主要方案\n\n- 登录成功后进入首页\n",
      ".harness/acceptance/feat-login.md": "- 登录成功后进入首页\n",
    }, "docs(login): 交付方案\n\n- 验收清单\n- 实施方案");
    assert.match(stop(repo)?.systemMessage, /方案已交，等你同意实施/, "方案交出后停下等授权");
    assert.equal(stop(repo), null);

    toolCall(repo, bashCall(`.harness/bin/harness approve --branch feat/login --yes --note "可以，开始实施"`));
    assert.equal(repo.cli("approve", "--branch", "feat/login", "--yes", "--note", "可以，开始实施").status, 0);
    agentCommit(repo, dir, { "src/login.js": "export const login = 1;\n" });
    const blocked = stop(repo);
    assert.equal(blocked?.decision, "block");
    assert.match(blocked.reason, /feat\/login：还差 缺验证证据、缺独立评审/);
  });
  test("合并后有外部验收时继续跟踪，登记后放行", () => {
    const verify = {
      version: 1,
      docOnly: { match: ["docs/**", "**/*.md"], exclude: [] },
      checks: [
        { id: "unit", tier: "gate", when: ["src/**"], cmd: ["node", "-e", "process.exit(0)"] },
        { id: "integrated", tier: "extended", phase: "post-merge", when: ["src/**"], reason: "需要主 Worktree 集成状态", howToVerify: "运行主 Worktree 冒烟测试" },
      ],
      fullSuiteTriggers: { paths: [] },
    };
    const repo = setup({ project: { ".harness/verify.json": verify } });
    const dir = linkedTask(repo);
    agentCommit(repo, dir, { "src/a.js": "export const a = 1;\n" });
    assert.equal(repo.cli("verify", "--branch", BRANCH).status, 0);
    writeReview(repo, git(repo.root, "rev-parse", BRANCH), "approve");
    assert.equal(repo.cli("merge", "--branch", BRANCH).status, 0);
    const pending = stop(repo, { active: true });
    assert.equal(pending?.decision, "block");
    assert.match(pending.reason, /合并后验收待完成：integrated/);
    assert.match(pending.reason, /harness attest --branch task\/a --check integrated/);
    const report = join(repo.root, "..", "integrated.md");
    writeFileSync(report, "integrated passed\n");
    const attested = repo.cli("attest", "--branch", BRANCH, "--check", "integrated", "--command", "run integrated", "--report", report);
    assert.equal(attested.status, 0, attested.stderr);
    assert.equal(stop(repo, { active: true }), null);
  });
});
