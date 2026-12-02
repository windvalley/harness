import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { git, sh } from "./helpers.mjs";
import { GITHUB, GITLAB, fakePlatform, faultGit, output, remoteRef, setup, submitRecord, submitStop, task, withRemote } from "./delivery-shared.mjs";

describe("harness submit", () => {
  test("首次创建后平台报告的 PR 源提交不符时，回读后保留已推送阶段", () => {
    const repo = setup({ delivery: GITHUB });
    const remote = withRemote(repo);
    const platform = fakePlatform(repo);
    const head = task(repo);
    repo.env.FAKE_PLATFORM_CREATE_HEAD = remoteRef(remote, "refs/heads/main");
    const result = repo.cli("submit", "--branch", "task/a");
    assert.match(result.stderr, /request_unconfirmed/);
    assert.equal(result.status, 1);
    assert.equal(remoteRef(remote, "refs/heads/task/a"), head);
    assert.deepEqual(platform.calls().map(({ args }) => args[1]), ["list", "create", "list"]);
    assert.equal(submitRecord(repo, head).stage, "pushed");
    assert.doesNotMatch(repo.cli("status", "--branch", "task/a").stdout, /等平台合并/);
    platform.edit((state) => { delete state.items[0].sha; });
    const recovered = repo.cli("submit", "--branch", "task/a");
    assert.equal(recovered.status, 0, output(recovered));
    assert.deepEqual(platform.calls().map(({ args }) => args[1]), ["list", "create", "list", "list"]);
    assert.equal(submitRecord(repo, head).stage, "ready");
    assert.equal(submitRecord(repo, head).requestId, 1);
    assert.equal(submitRecord(repo, head).requestHead, head);
  });
  test("Git 推送断线后先回读，已到达时不再推送，未到达时最多补推一次", () => {
    for (const when of ["after", "before", "always"]) {
      const repo = setup({ delivery: GITHUB });
      const remote = withRemote(repo);
      const platform = fakePlatform(repo);
      const head = task(repo);
      const pushes = faultGit(repo, remote);
      repo.env.FAKE_GIT_PUSH = when;
      const result = repo.cli("submit", "--branch", "task/a");
      assert.equal(pushes(), when === "after" ? 1 : 2);
      if (when === "always") {
        assert.equal(result.status, 1, output(result));
        assert.match(result.stderr, /Git 远程恢复后/);
        assert.equal(remoteRef(remote, "refs/heads/task/a"), null);
        assert.deepEqual(platform.calls().map(({ args }) => args[1]), ["list"]);
        assert.equal(submitRecord(repo, head).stage, "pending");
        continue;
      }
      assert.equal(result.status, 0, output(result));
      assert.equal(remoteRef(remote, "refs/heads/task/a"), head);
      assert.deepEqual(platform.calls().map(({ args }) => args[1]), ["list", "create", "list"]);
      assert.equal(submitRecord(repo, head).stage, "ready");
    }
  });
  test("Git 回读认证失败时保留已推送阶段并交给人，避免 Agent 再次请求", () => {
    const repo = setup({ delivery: GITHUB });
    const remote = withRemote(repo);
    const platform = fakePlatform(repo);
    const head = task(repo);
    const pushes = faultGit(repo, remote);
    repo.env.FAKE_PLATFORM_FAIL = "create";
    assert.equal(repo.cli("submit", "--branch", "task/a").status, 1);
    delete repo.env.FAKE_PLATFORM_FAIL;
    repo.env.FAKE_GIT_READ = "login";
    const failed = repo.cli("submit", "--branch", "task/a");
    const guidance = /由人核对 Git 远程 origin 的认证/;
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, guidance);
    assert.equal(remoteRef(remote, "refs/heads/task/a"), head);
    assert.equal(submitRecord(repo, head).stage, "pushed");
    assert.equal(pushes(), 1);
    assert.deepEqual(platform.calls().map(({ args }) => args[1]), ["list", "create", "list"]);
    assert.match(repo.cli("status", "--branch", "task/a").stdout, guidance);
    const stop = submitStop(repo);
    assert.equal(stop.decision, undefined);
    assert.match(stop.systemMessage, guidance);
    repo.env.FAKE_GIT_READ = "permission";
    const forbidden = repo.cli("submit", "--branch", "task/a");
    const permissions = /由人核对 Git 远程 origin 的仓库权限与分支保护/;
    assert.equal(forbidden.status, 1);
    assert.match(forbidden.stderr, permissions);
    assert.equal(submitRecord(repo, head).stage, "pushed");
    assert.match(repo.cli("status", "--branch", "task/a").stdout, permissions);
    assert.match(submitStop(repo).systemMessage, permissions);
    assert.equal(pushes(), 1);
  });
  test("上次创建已成功而回读失败时，续跑只回读并登记现有请求", () => {
    const repo = setup({ delivery: GITHUB });
    const remote = withRemote(repo);
    const platform = fakePlatform(repo);
    const head = task(repo);
    const pushes = faultGit(repo, remote);
    repo.env.FAKE_PLATFORM_TRANSIENT = "unread";
    assert.equal(repo.cli("submit", "--branch", "task/a").status, 1);
    assert.equal(submitRecord(repo, head).stage, "pushed");
    assert.equal(platform.items().length, 1);
    const existing = platform.items()[0].body;
    const resumed = repo.cli("submit", "--branch", "task/a");
    assert.equal(resumed.status, 0, output(resumed));
    assert.equal(remoteRef(remote, "refs/heads/task/a"), head);
    assert.equal(pushes(), 1);
    assert.equal(submitRecord(repo, head).stage, "ready");
    assert.deepEqual(platform.calls().map(({ args }) => args[1]), ["list", "create", "list", "list"]);
    assert.equal(platform.items()[0].body, existing);
    assert.doesNotMatch(existing, /上次提交时间/);
  });
  test("平台确认创建而列表仍看不到时，续跑等待回读且不创建第二个请求", () => {
    const repo = setup({ delivery: GITHUB });
    const remote = withRemote(repo);
    const platform = fakePlatform(repo);
    const head = task(repo);
    repo.env.FAKE_PLATFORM_TRANSIENT = "hidden";
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = repo.cli("submit", "--branch", "task/a");
      assert.match(result.stderr, /request_unconfirmed/);
      assert.equal(submitRecord(repo, head).stage, "pushed");
    }
    assert.equal(remoteRef(remote, "refs/heads/task/a"), head);
    assert.deepEqual(platform.calls().map(({ args }) => args[1]), ["list", "create", "list", "list"]);
    delete repo.env.FAKE_PLATFORM_TRANSIENT;
    const result = repo.cli("submit", "--branch", "task/a");
    assert.equal(result.status, 0, output(result));
    assert.equal(submitRecord(repo, head).requestId, 1);
    assert.equal(submitRecord(repo, head).stage, "ready");
  });
});
