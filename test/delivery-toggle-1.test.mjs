import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APPROVE, commit, fakeReviewer, git, makeRepo, writeReview } from "./helpers.mjs";
import { GITHUB, fakePlatform, output, platformFastForward, register, remoteRef, setDelivery, setup, submitRecord, submitStop, task, withRemote } from "./delivery-shared.mjs";
describe("开启、关闭与首次接入", () => {
  test("切换远程交付时，提交目标来自人工确认的合并结果", () => {
    const repo = setup({ delivery: { mode: "local", provider: "github", push: false, remote: "origin" } });
    const remote = withRemote(repo);
    const platform = fakePlatform(repo);
    const config = readFileSync(join(repo.root, ".harness/config.json"), "utf8");
    const branch = "chore/enable-remote";
    const proposal = config.replace('"mode": "local"', '"mode": "remote"');
    const head = task(repo, branch, { ".harness/config.json": proposal });
    const base = commit(repo.root, "chore(harness): 更新同步远程\n\n- 改用 upstream\n- 保留本地交付", {
      ".harness/config.json": config.replace('"remote": "origin"', '"remote": "upstream"'),
    });
    git(repo.root, "remote", "rename", "origin", "upstream");
    git(repo.root, "push", "-q", "upstream", "main");
    writeReview(repo, head, "approve", { baseCommit: base });
    const confirmation = repo.cli("confirm", "--branch", branch);
    assert.equal(confirmation.status, 0, output(confirmation));
    assert.match(confirmation.stdout, /远程交付（github，远程 upstream）/);
    assert.equal(repo.cli("confirm", "--branch", branch, "--yes").status, 0);

    const submitted = repo.cli("submit", "--branch", branch);
    assert.equal(submitted.status, 0, output(submitted));
    assert.equal(remoteRef(remote, `refs/heads/${branch}`), head);
    assert.equal(submitRecord(repo, head).remote, "upstream");
    assert.equal(platform.items().length, 1);
    assert.match(repo.cli("status", "--branch", branch).stdout, /已提交：.*等平台合并/);
  });
  test("已确认切换远程交付的分支失败后，status、交接与 Stop 均续跑 submit", () => {
    const repo = setup({ config: { governance: { confirmOnGateChange: false, gatePaths: [] } } });
    const remote = withRemote(repo);
    const platform = fakePlatform(repo);
    const branch = "chore/enable-remote";
    const head = setDelivery(repo, branch, GITHUB);
    const refused = repo.cli("submit", "--branch", branch);
    assert.match(refused.stderr, /gate_change_unconfirmed/);
    assert.match(repo.cli("status", "--branch", branch).stdout, /需要人工确认/);
    assert.equal(remoteRef(remote, `refs/heads/${branch}`), null);
    assert.equal(repo.cli("confirm", "--branch", branch, "--yes").status, 0);

    repo.env.FAKE_PLATFORM_FAIL = "create";
    repo.env.FAKE_PLATFORM_ERROR = "HTTP 503: Service Unavailable";
    assert.equal(repo.cli("submit", "--branch", branch).status, 1);
    assert.equal(remoteRef(remote, `refs/heads/${branch}`), head);
    assert.equal(submitRecord(repo, head).stage, "pushed");
    const next = /平台恢复后.*harness submit --branch chore\/enable-remote/;
    for (const surface of [
      repo.cli("status", "--branch", branch).stdout,
      repo.cli("status", "--handoff", "--branch", branch).stdout,
      submitStop(repo, branch).reason,
    ]) {
      assert.match(surface, next);
      assert.doesNotMatch(surface, /harness merge --branch/);
    }
    assert.deepEqual(platform.calls().map(({ args }) => args[1]).filter((action) => action !== "list"), ["create", "create"]);
  });
  test("R16 X10 本地交付模式下开启远程交付的分支，确认后提交，平台合入后同步，此后 merge 拒绝", () => {
    const repo = setup({ config: { governance: { confirmOnGateChange: false, gatePaths: [] } } });
    const remote = withRemote(repo);
    const platform = fakePlatform(repo);
    const head = setDelivery(repo, "chore/enable-remote", GITHUB);

    const refused = repo.cli("submit", "--branch", "chore/enable-remote");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /gate_change_unconfirmed/);
    assert.match(refused.stderr, /提交前确认一次/, "submit 的拒绝说提交前，不说合并前");
    assert.match(refused.stderr, /确认后，Agent 可直接继续执行：harness submit --branch chore\/enable-remote/);
    assert.equal(refused.stderr.includes("合并前"), false, refused.stderr);
    assert.equal(remoteRef(remote, "refs/heads/chore/enable-remote"), null);

    const summary = repo.cli("confirm", "--branch", "chore/enable-remote");
    assert.match(summary.stdout, /交付设置: 本地交付.*-> 远程交付（github，远程 origin）/);
    assert.match(summary.stdout, /harness submit 可以把任务分支普通推送到 origin/);
    assert.equal(repo.cli("confirm", "--branch", "chore/enable-remote", "--yes").status, 0);

    const submitted = repo.cli("submit", "--branch", "chore/enable-remote");
    assert.equal(submitted.status, 0, output(submitted));
    assert.equal(remoteRef(remote, "refs/heads/chore/enable-remote"), head);
    assert.equal(platform.items().length, 1);

    platformFastForward(remote, head);
    const synced = repo.cli("sync");
    assert.equal(synced.status, 0, output(synced));
    assert.equal(git(repo.root, "rev-parse", "main"), head);

    task(repo, "task/after", { "src/after.js": "x\n" });
    const merged = repo.cli("merge", "--branch", "task/after");
    assert.notEqual(merged.status, 0);
    assert.match(merged.stderr, /delivery_remote/);
  });
});
