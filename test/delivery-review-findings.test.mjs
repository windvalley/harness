import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PACKAGE_ROOT, git, sh, writeReview } from "./helpers.mjs";
import { packageVersion } from "../src/install/managed.mjs";
import { GITHUB, GITLAB, extend, fakePlatform, output, remoteCommit, remoteRef, setup, task, withRemote } from "./delivery-shared.mjs";
describe("独立评审发现的问题", () => {
  test("P1 平台调用绑定获授权远程的仓库标识，不依赖本地 remote 或 GH_REPO 的推断", () => {
    const repo = setup({ delivery: GITHUB });
    withRemote(repo);
    const platform = fakePlatform(repo);
    task(repo);
    const result = repo.cli("submit", "--branch", "task/a");
    assert.equal(result.status, 0, output(result));
    const calls = platform.calls();
    assert.ok(calls.length >= 2, "至少调用一次 list 与一次 create");
    for (const call of calls) {
      const at = call.args.indexOf("--repo");
      assert.ok(at >= 0, `缺少 --repo: ${JSON.stringify(call)}`);
      assert.equal(call.args[at + 1], "code.example.com/acme/demo");
    }
  });

  test("P1 识别不出平台仓库时在推送之前拒绝", () => {
    const repo = setup({ delivery: GITHUB });
    const remote = withRemote(repo);
    fakePlatform(repo);
    // 远程改成本地路径：git 仍可用，但没有平台仓库标识。
    git(repo.root, "remote", "set-url", "origin", remote);
    task(repo);
    const result = repo.cli("submit", "--branch", "task/a");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /platform_repo_unknown/);
    assert.equal(remoteRef(remote, "refs/heads/task/a"), null);
  });

  test("P1 别人从 fork 提交的同名分支 PR 不会被当成自己的，不写入门禁结论", () => {
    const repo = setup({ delivery: GITHUB });
    const remote = withRemote(repo);
    const platform = fakePlatform(repo);
    const head = task(repo);
    // 先造一个来自 fork 的同名 PR，内容和本次提交无关。
    platform.edit((state) => {
      state.next = 2;
      state.items.push({
        id: 1,
        url: "https://github.example/other/demo/pull/1",
        head: "task/a",
        base: "main",
        body: "别人的 PR",
        state: "open",
        fork: true,
      });
    });
    const result = repo.cli("submit", "--branch", "task/a");
    assert.equal(result.status, 0, output(result));
    const items = platform.items();
    assert.equal(items.length, 2, "为自己新建一个，不改别人的");
    const mine = items.find((item) => item.id !== 1);
    assert.ok(mine.body.includes(head), "门禁结论写在自己新建的 PR 上");
    assert.equal(items[0].body, "别人的 PR", "别人的 PR 不被改写");
    assert.equal(remoteRef(remote, "refs/heads/task/a"), head);
  });

  test("P1 GitLab 的查询显式要求 JSON，并按 opened 识别已有 MR", () => {
    const repo = setup({ delivery: GITLAB });
    withRemote(repo);
    const platform = fakePlatform(repo);
    task(repo);
    assert.equal(repo.cli("submit", "--branch", "task/a").status, 0);
    const next = extend(repo, "task/a", { "src/b.js": "b\n" });
    writeReview(repo, next, "approve");
    const again = repo.cli("submit", "--branch", "task/a");
    assert.equal(again.status, 0, output(again));
    const lists = platform.calls().filter((call) => call.args[1] === "list");
    assert.ok(lists.length >= 2);
    for (const call of lists) {
      const at = call.args.indexOf("--output");
      assert.ok(at >= 0, `list 没有要求 JSON: ${JSON.stringify(call)}`);
      assert.equal(call.args[at + 1], "json");
    }
    assert.equal(platform.items().length, 1, "已有 MR 时只更新，不新建");
  });

  test("P1 失败诊断不回显远程地址里的令牌", () => {
    const repo = setup({ delivery: GITHUB });
    withRemote(repo);
    fakePlatform(repo);
    task(repo);
    // 换成一个立刻拒绝连接的地址，并在查询参数里放一个哨兵；git 会把地址原样写进报错。
    git(repo.root, "remote", "set-url", "origin", "http://127.0.0.1:1/acme/demo.git?access_token=REVIEW_SENTINEL");
    git(repo.root, "config", "--unset", `url.${join(repo.root, "..", "remote.git")}.insteadOf`);
    const result = repo.cli("submit", "--branch", "task/a");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /fetch_failed/);
    assert.equal(output(result).includes("REVIEW_SENTINEL"), false, output(result));
  });

  test("P2 远程只改 .harness/VERSION 也算门禁改动，需要确认；与入口锁定的版本不一致时拒绝导入", () => {
    const repo = setup({ delivery: GITHUB });
    const remote = withRemote(repo);
    // 本机装着另一个版本：版本检查本身放行，只剩门禁确认与一致性检查能拦住。
    const other = join(repo.env.HARNESS_STORE, "8.8.8");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "MANIFEST.json"), `${JSON.stringify({ version: "8.8.8", files: {} })}\n`);
    remoteCommit(repo, remote, { ".harness/VERSION": "8.8.8\n" });
    const before = git(repo.root, "rev-parse", "main");
    const refused = repo.cli("sync");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /gate_change_unconfirmed/);
    assert.match(refused.stderr, /\.harness\/VERSION/);
    assert.equal(git(repo.root, "rev-parse", "main"), before);

    assert.equal(repo.cli("confirm", "--branch", "origin/main", "--yes").status, 0);
    const mismatch = repo.cli("sync");
    assert.notEqual(mismatch.status, 0);
    assert.match(mismatch.stderr, /version_mismatch/);
    assert.equal(git(repo.root, "rev-parse", "main"), before);
  });

  test("P2 目标锁定的版本等于当前运行版本但本机没装时同样拒绝", () => {
    const repo = setup({ delivery: GITHUB });
    const remote = withRemote(repo);
    remoteCommit(repo, remote, { "docs/y.md": "y\n" });
    const before = git(repo.root, "rev-parse", "main");
    const emptyStore = join(repo.root, "..", "empty-store");
    mkdirSync(emptyStore, { recursive: true });
    // 直接用源码运行：进程版本号等于目标锁定的版本，但版本目录里没有它。
    const result = sh(repo.root, process.execPath, [join(PACKAGE_ROOT, "bin", "harness.mjs"), "sync"], { ...repo.env, HARNESS_STORE: emptyStore });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /version_missing/);
    assert.ok(result.stderr.includes(`install --version ${packageVersion()}`), result.stderr);
    assert.equal(git(repo.root, "rev-parse", "main"), before);
  });
});
