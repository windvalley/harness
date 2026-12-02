import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { BRANCH, SESSION, agentCommit, bashCall, ledger, linkedTask, setup, stop, toolCall, writeCall } from "./stop-shared.mjs";
import { APPROVE, CONFIG, commit, commitWith, fakeReviewer, git, write, writeReview } from "./helpers.mjs";

describe("收尾检查", () => {
  test("有进展后拦截次数清零，重新计数", () => {
    const repo = setup();
    const dir = linkedTask(repo);
    agentCommit(repo, dir, { "src/a.js": "export const a = 1;\n" });
    assert.equal(stop(repo)?.decision, "block");
    assert.equal(stop(repo, { active: true })?.decision, "block");
    agentCommit(repo, dir, { "src/b.js": "export const b = 1;\n" });
    for (let i = 1; i <= 3; i++) assert.equal(stop(repo, { active: true })?.decision, "block", `新提交后第 ${i} 次仍拦`);
    const released = stop(repo, { active: true });
    assert.equal(released?.decision, undefined);
    assert.match(released.systemMessage, /连续拦截 3 次/);
  });

  for (const value of [0, -1, 1.5, "2", null]) {
    test(`stop.idleBlocks 为 ${JSON.stringify(value)} 时按 3 处理，放行提示注明已回退`, () => {
      const repo = setup({ project: { ".harness/config.json": { ...CONFIG, stop: { idleBlocks: value } } } });
      const dir = linkedTask(repo);
      agentCommit(repo, dir, { "src/a.js": "export const a = 1;\n" });
      for (let i = 1; i <= 3; i++) assert.equal(stop(repo, { active: i > 1 })?.decision, "block", `第 ${i} 次拦`);
      const released = stop(repo, { active: true });
      assert.equal(released?.decision, undefined);
      assert.match(released.systemMessage, /stop\.idleBlocks 配置无效，已按 3 处理/);
    });
  }
  test("stop 本身不是对象时同样按 3 处理，放行提示注明已回退", () => {
    const repo = setup({ project: { ".harness/config.json": { ...CONFIG, stop: 5 } } });
    const dir = linkedTask(repo);
    agentCommit(repo, dir, { "src/a.js": "export const a = 1;\n" });
    for (let i = 1; i <= 3; i++) assert.equal(stop(repo, { active: i > 1 })?.decision, "block", `第 ${i} 次拦`);
    const released = stop(repo, { active: true });
    assert.equal(released?.decision, undefined);
    assert.match(released.systemMessage, /stop\.idleBlocks 配置无效，已按 3 处理/);
  });

  for (const blocks of [undefined, "x", 0]) {
    test(`旧版或损坏的会话记录（blocks 为 ${JSON.stringify(blocks)}）按已拦过一次计数`, () => {
      const repo = setup();
      const dir = linkedTask(repo);
      agentCommit(repo, dir, { "src/a.js": "export const a = 1;\n" });
      assert.equal(stop(repo)?.decision, "block");
      const key = createHash("sha256").update(`claude:${SESSION}`).digest("hex").slice(0, 32);
      const file = join(repo.env.HARNESS_DATA_DIR, "sessions", `${key}.json`);
      const state = JSON.parse(readFileSync(file, "utf8"));
      assert.equal(state.lastBlock.blocks, 1);
      if (blocks === undefined) delete state.lastBlock.blocks;
      else state.lastBlock.blocks = blocks;
      writeFileSync(file, `${JSON.stringify(state)}\n`);
      assert.equal(stop(repo, { active: true })?.decision, "block", "第 2 次仍拦");
      assert.equal(stop(repo, { active: true })?.decision, "block", "第 3 次仍拦");
      const released = stop(repo, { active: true });
      assert.equal(released?.decision, undefined);
      assert.match(released.systemMessage, /连续拦截 3 次/);
      assert.equal(ledger(repo).find((event) => event.event === "stop.unresolved").blocks, 3);
    });
  }
  test("缺验证或缺评审时，提示写明验收未完成先继续实现，并要求每轮以工具调用推进", () => {
    const repo = setup();
    const dir = linkedTask(repo);
    agentCommit(repo, dir, { "src/a.js": "export const a = 1;\n" });
    const first = stop(repo);
    assert.match(first.reason, /验收清单还有未实现的条目时，先继续实现并提交，实现完成后再运行 harness verify/);
    assert.match(first.reason, /每一轮以工具调用推进/);
    assert.match(first.reason, /回应客户端的进度提醒后继续调用工具/);

    assert.equal(repo.cli("verify", "--branch", BRANCH).status, 0);
    const second = stop(repo, { active: true });
    assert.match(second.reason, /下一步 harness review --branch task\/a/);
    assert.match(second.reason, /验收清单还有未实现的条目时，先继续实现并提交/);

    writeReview(repo, git(repo.root, "rev-parse", BRANCH), "approve");
    const third = stop(repo, { active: true });
    assert.match(third.reason, /门禁已经齐备，还没有合并/);
    assert.doesNotMatch(third.reason, /验收清单还有未实现的条目时/, "门禁齐备后不再提示继续实现");
    assert.match(third.reason, /每一轮以工具调用推进/);
  });
  test("Codex 放行时同样输出 systemMessage", () => {
    const repo = setup({ project: { ".harness/config.json": { ...CONFIG, stop: { idleBlocks: 1 } } } });
    const dir = linkedTask(repo);
    toolCall(repo, { tool_name: "apply_patch", tool_input: { input: `*** Begin Patch\n*** Add File: ${join(dir, "src/a.js")}\n+a\n*** End Patch\n` } }, { client: "codex", session: "codex-1" });
    write(dir, "src/a.js", "a\n");
    assert.equal(stop(repo, { client: "codex", session: "codex-1" })?.decision, "block");
    const released = stop(repo, { client: "codex", session: "codex-1", active: true });
    assert.equal(released?.decision, undefined);
    assert.match(released.systemMessage, /task\/a/);
  });
  test("只改文件没提交也算进展；新分支上改了文件就结束，按未提交拦下", () => {
    const repo = setup({ project: { ".harness/config.json": { ...CONFIG, stop: { idleBlocks: 1 } } } });
    const dir = linkedTask(repo);
    toolCall(repo, writeCall(join(dir, "src/a.js")));
    write(dir, "src/a.js", "export const a = 1;\n");
    const first = stop(repo);
    assert.equal(first?.decision, "block");
    assert.match(first.reason, /任务 Worktree 里有 1 个文件没有提交/);

    write(dir, "src/a.js", "export const a = 2;\n");
    assert.equal(stop(repo, { active: true })?.decision, "block", "内容变了算进展，再拦一次");
    assert.equal(stop(repo, { active: true })?.decision, undefined, "之后没有进展，放行");
  });
  test("只做分析的会话、其他会话、未经手的任务分支都不受影响", () => {
    const repo = setup();
    const dir = linkedTask(repo);
    agentCommit(repo, dir, { "src/a.js": "export const a = 1;\n" }, undefined);
    repo.branch("task/other", { "src/b.js": "b\n" });

    // 只读的 status、verify --plan 与引号里提到的命令都不算推进交付。
    const reader = "session-reader";
    toolCall(repo, bashCall(`.harness/bin/harness status --branch task/other`), { session: reader });
    toolCall(repo, bashCall(`.harness/bin/harness verify --plan --branch task/other`), { session: reader });
    toolCall(repo, bashCall(`echo "下一步 harness review --branch task/other"`), { session: reader });
    toolCall(repo, { tool_name: "Read", tool_input: { file_path: join(dir, "src/a.js") } }, { session: reader });
    assert.equal(stop(repo, { session: reader }), null);
    assert.equal(stop(repo, { session: "session-unknown" }), null, "没有任何记录的会话放行");

    const own = stop(repo);
    assert.equal(own?.decision, "block");
    assert.doesNotMatch(own.reason, /task\/other/, "只列本会话经手的分支");
  });
  test("提交说明里提到 harness 命令不算推进交付，cd 到任务 Worktree 里提交才算", () => {
    const repo = setup();
    const dir = linkedTask(repo);
    const session = "session-commit";
    toolCall(repo, bashCall(`git commit -m "docs: 说明 harness merge --branch task/zzz 的用法"`), { session });
    assert.equal(stop(repo, { session }), null, "主 Worktree 上的提交与引号里的命令都不记");
    write(dir, "src/a.js", "a\n");
    git(dir, "add", "-A");
    toolCall(repo, bashCall(`cd ${dir} && git commit -m "feat: 示例"`), { session });
    git(dir, "commit", "-q", "-m", "feat(demo): 示例\n\n- 新增文件\n- 补充说明");
    assert.equal(stop(repo, { session })?.decision, "block");
  });
});
