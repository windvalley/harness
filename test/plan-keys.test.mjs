import { describe, test } from "node:test";
import { ACCEPTANCE, BRANCH, CONTRACT, CONTRACT_TEXT, PLAN, QUOTE, linkedTask, setup } from "./plan-shared.mjs";
import { commit, git } from "./helpers.mjs";
import { readFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import { join } from "node:path";
describe("授权记录键的并发与碰撞", () => {
  /** 提交一份可授权的方案：验收清单、实施方案与核心契约一起提交，授权前置条件齐备。 */
  function planReady(linked) {
    commit(linked, "docs(login): 方案\n\n- 写明验收与实施路径", {
      [PLAN]: "# 方案\n\n用组件 A。\n",
      [CONTRACT]: CONTRACT_TEXT,
      [ACCEPTANCE]: "- 登录成功后进入首页\n",
    });
  }

  test("归一化同名的另一条分支已占用记录键时，授权被拒绝而不是覆盖它", () => {
    const repo = setup();
    const linked = linkedTask(repo);
    planReady(linked);
    assert.equal(repo.cli("approve", "--branch", BRANCH, "--yes", "--note", QUOTE).status, 0);
    // feat-login 与 feat/login 归一化后同名：不接受第二次授权，避免静默覆盖 feat/login 的记录。
    git(repo.root, "branch", "feat-login", BRANCH);
    const conflict = repo.cli("approve", "--branch", "feat-login", "--yes", "--note", QUOTE);
    assert.notEqual(conflict.status, 0, conflict.stdout + conflict.stderr);
    assert.match(conflict.stderr, /已被分支 feat\/login 占用/);
    // 原记录保持原样：键上仍然是 feat/login 的授权，没有被后一条分支覆盖。
    const record = JSON.parse(readFileSync(join(repo.env.HARNESS_DATA_DIR, "plan", "feat-login.json"), "utf8"));
    assert.equal(record.branch, BRANCH);
    const other = repo.cli("status", "--branch", "feat-login");
    assert.match(other.stdout + other.stderr, /授权记录属于分支 feat\/login/);
  });

  test("授权记录被另一个会话抢先写过时拒绝覆盖，并提示重新执行", async () => {
    const repo = setup();
    const linked = linkedTask(repo);
    planReady(linked);
    // 模拟另一个会话在本次授权读取之后、写入之前落了一条记录：写入要以读到的签名为期望值。
    const { writeRecord } = await import("../src/lib/store.mjs");
    const key = BRANCH.replace(/[^0-9A-Za-z._-]+/g, "-");
    const concurrent = writeRecord(repo.root, "plan", key, {
      branch: BRANCH, branchCommit: "0".repeat(40), acceptancePath: ACCEPTANCE, by: "other", note: "另一个会话", approvedAt: new Date().toISOString(),
    });
    assert.ok(concurrent.signature);
    assert.throws(
      () => writeRecord(repo.root, "plan", key, { branch: BRANCH, by: "self" }, { expect: null }),
      /在写入前被另一个会话更新过/,
    );
  });
});
