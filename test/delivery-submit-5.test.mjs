import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { git, sh, writeReview } from "./helpers.mjs";
import { GITHUB, GITLAB, extend, fakePlatform, output, remoteRef, setup, submitRecord, task, withRemote } from "./delivery-shared.mjs";

describe("harness submit", () => {
  test("远程地址里的凭据不会出现在仓库标识里", async () => {
    const { parseRemoteUrl } = await import("../src/delivery/platform.mjs");
    assert.deepEqual(parseRemoteUrl("https://user:tok-SECRET@code.example.com/group/sub/repo.git"), { host: "code.example.com", path: "group/sub/repo" });
    assert.deepEqual(parseRemoteUrl("ssh://git@code.example.com:11022/ops/repo.git"), { host: "code.example.com", path: "ops/repo" });
    assert.deepEqual(parseRemoteUrl("git@github.com:acme/demo.git"), { host: "github.com", path: "acme/demo" });
    assert.equal(parseRemoteUrl("/tmp/remote.git"), null);
  });
  test("R6 status 在远程交付模式下提示 submit，显示 PR 链接，分支前进后提示记录过期", () => {
    const repo = setup({ delivery: GITHUB });
    withRemote(repo);
    fakePlatform(repo);
    task(repo);
    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    const before = repo.cli("status", "--branch", "task/a");
    assert.match(before.stdout, /可以提交：harness submit --branch task\/a/);
    assert.equal(repo.cli("submit", "--branch", "task/a").status, 0);
    const after = repo.cli("status", "--branch", "task/a");
    assert.match(after.stdout, /https:\/\/github\.example\/acme\/demo\/pull\/1/);
    const last = after.stdout.trim().split("\n").at(-1);
    assert.match(last, /已提交/, last);
    assert.match(last, /harness sync/, last);
    extend(repo, "task/a", { "src/b.js": "b\n" });
    const moved = repo.cli("status", "--branch", "task/a");
    assert.match(moved.stdout, /提交记录已过期/);
  });
  test("X1 核对期间任务分支前进时拒绝，不推送", () => {
    const repo = setup({
      delivery: GITHUB,
      project: {
        ".harness/verify.json": {
          version: 1,
          docOnly: { match: [], exclude: [] },
          checks: [{ id: "mover", tier: "gate", when: ["**"], cmd: ["sh", "-c", 'git -C "$MOVE_REPO" update-ref refs/heads/task/a "$MOVE_TO"'] }],
          fullSuiteTriggers: { paths: [] },
        },
      },
    });
    const remote = withRemote(repo);
    fakePlatform(repo);
    task(repo);
    const moved = extend(repo, "task/a", { "src/b.js": "b\n" });
    git(repo.root, "branch", "-f", "task/a", "task/a~1");
    writeReview(repo, git(repo.root, "rev-parse", "task/a"), "approve");
    repo.env.MOVE_REPO = repo.root;
    repo.env.MOVE_TO = moved;
    const result = repo.cli("submit", "--branch", "task/a");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /branch_moved/);
    assert.equal(remoteRef(remote, "refs/heads/task/a"), null);
  });
  test("X2 远程同名分支已经分叉时拒绝，不强推", () => {
    const repo = setup({ delivery: GITHUB });
    const remote = withRemote(repo);
    fakePlatform(repo);
    const other = repo.branch("other", { "other.txt": "o\n" });
    git(repo.root, "push", "-q", "origin", "other:refs/heads/task/a");
    task(repo);
    const result = repo.cli("submit", "--branch", "task/a");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /push_rejected/);
    assert.equal(remoteRef(remote, "refs/heads/task/a"), other);
  });
  test("X3 只接受本地任务分支，不接受主分支、远程跟踪引用或提交号", () => {
    const repo = setup({ delivery: GITHUB });
    withRemote(repo);
    fakePlatform(repo);
    const head = task(repo);
    for (const source of ["main", "origin/main", head]) {
      const result = repo.cli("submit", "--branch", source);
      assert.notEqual(result.status, 0, source);
      assert.match(result.stderr, /invalid_source/, source);
    }
  });
});
