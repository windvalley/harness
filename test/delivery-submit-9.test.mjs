import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { git, sh } from "./helpers.mjs";
import { GITHUB, GITLAB, fakePlatform, faultGit, output, remoteRef, setup, submitRecord, submitStop, task, withRemote } from "./delivery-shared.mjs";

describe("harness submit", () => {
  test("写入请求期间目标基线前进时，快进同步后按新基线核对并续跑", () => {
    const repo = setup({ delivery: GITHUB });
    const remote = withRemote(repo);
    const platform = fakePlatform(repo);
    const head = task(repo);
    const other = repo.branch("other/base", { "src/base.js": "base\n" });
    git(repo.root, "push", "-q", "origin", "other/base");
    const pushes = faultGit(repo, remote);
    repo.env.FAKE_PLATFORM_MOVE_BASE = other;
    const changed = repo.cli("submit", "--branch", "task/a");
    assert.match(changed.stderr, /base_stale/);
    assert.equal(submitRecord(repo, head).stage, "pushed");
    assert.equal(remoteRef(remote, "refs/heads/main"), other);
    assert.equal(remoteRef(remote, "refs/heads/task/a"), head);
    assert.equal(repo.cli("sync").status, 0);
    const resumed = repo.cli("submit", "--branch", "task/a");
    assert.equal(resumed.status, 0, output(resumed));
    assert.equal(pushes(), 1);
    assert.equal(submitRecord(repo, head).stage, "ready");
    assert.equal(submitRecord(repo, head).base, other);
    assert.deepEqual(platform.calls().map(({ args }) => args[1]), ["list", "create", "list", "list", "edit", "list"]);
  });
  test("补提 PR 前发现远端分支已移动时保留远端现状并交给人", () => {
    const repo = setup({ delivery: GITHUB });
    const remote = withRemote(repo);
    const platform = fakePlatform(repo);
    task(repo);
    repo.env.FAKE_PLATFORM_FAIL = "create";
    assert.notEqual(repo.cli("submit", "--branch", "task/a").status, 0);
    delete repo.env.FAKE_PLATFORM_FAIL;
    const other = remoteRef(remote, "refs/heads/main");
    const changed = sh(remote, "git", ["--git-dir", remote, "update-ref", "refs/heads/task/a", other]);
    assert.equal(changed.status, 0, changed.stderr);
    const result = repo.cli("submit", "--branch", "task/a");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /push_rejected/);
    assert.equal(remoteRef(remote, "refs/heads/task/a"), other);
    assert.equal(platform.items().length, 0);
    assert.match(repo.cli("status", "--branch", "task/a").stdout, /由人核对远端任务分支/);
    assert.match(submitStop(repo).systemMessage, /由人核对远端任务分支/);
  });
  test("平台临时失败后先回读，缺少请求才再次创建，已创建时直接登记", () => {
    for (const { delivery, when } of [{ delivery: GITLAB, when: "before" }, { delivery: GITHUB, when: "after" }]) {
      const repo = setup({ delivery });
      const remote = withRemote(repo);
      const platform = fakePlatform(repo);
      const head = task(repo);
      repo.env.FAKE_PLATFORM_TRANSIENT = when;
      const result = repo.cli("submit", "--branch", "task/a");
      assert.equal(result.status, 0, output(result));
      assert.equal(remoteRef(remote, "refs/heads/task/a"), head);
      assert.deepEqual(platform.calls().map(({ args }) => args[1]), when === "before" ? ["list", "create", "list", "create", "list"] : ["list", "create", "list"]);
      assert.equal(platform.items().length, 1);
      assert.match(repo.cli("status", "--branch", "task/a").stdout, /已提交：.*等平台合并/);
    }
  });
  test("平台持续故障时只自动补做一次，status 和 Stop 都提示恢复后补请求", () => {
    const repo = setup({ delivery: GITHUB });
    const remote = withRemote(repo);
    const platform = fakePlatform(repo);
    const head = task(repo);
    repo.env.FAKE_PLATFORM_FAIL = "create";
    repo.env.FAKE_PLATFORM_ERROR = "HTTP 503: Service Unavailable";
    const result = repo.cli("submit", "--branch", "task/a");
    assert.notEqual(result.status, 0);
    assert.deepEqual(platform.calls().map(({ args }) => args[1]), ["list", "create", "list", "create", "list"]);
    assert.equal(remoteRef(remote, "refs/heads/task/a"), head);
    const guidance = /平台恢复后.*harness submit --branch task\/a/;
    assert.match(repo.cli("status", "--branch", "task/a").stdout, guidance);
    assert.match(submitStop(repo).reason, guidance);
  });
  test("曾尝试更新的 PR 已关闭时暂停续跑，交给人核对原请求", () => {
    const repo = setup({ delivery: GITHUB });
    withRemote(repo);
    const platform = fakePlatform(repo);
    task(repo);
    platform.edit((state) => {
      state.next = 2;
      state.items.push({ id: 1, url: "https://github.example/acme/demo/pull/1", head: "task/a", base: "main", state: "open", body: "团队正文" });
    });
    repo.env.FAKE_PLATFORM_FAIL = "edit";
    const failed = repo.cli("submit", "--branch", "task/a");
    assert.match(failed.stderr, /platform_failed/);
    delete repo.env.FAKE_PLATFORM_FAIL;
    platform.edit((state) => { state.items[0].state = "closed"; });
    const paused = repo.cli("submit", "--branch", "task/a");
    assert.equal(paused.status, 1);
    assert.match(paused.stderr, /request_changed/);
    assert.deepEqual(platform.calls().map(({ args }) => args[1]), ["list", "list", "edit", "list"]);
    assert.match(repo.cli("status", "--branch", "task/a").stdout, /由人核对原 PR\/MR 的状态/);
    assert.match(submitStop(repo).systemMessage, /由人核对原 PR\/MR 的状态/);
  });
});
