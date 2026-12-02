import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG, commit, git, sh, write, writeReview } from "./helpers.mjs";
import { GITHUB, PLATFORM_URL, fakePlatform, output, platformFastForward, remoteCommit, setup, task, withRemote } from "./delivery-shared.mjs";
describe("harness sync", () => {
  const marker = (repo) => join(repo.root, "..", "post-sync.marker");
  const postSync = { merge: { ...CONFIG.merge, postMergeCommand: ["node", "-e", "require('fs').writeFileSync(process.env.SYNC_MARKER, 'ok')"] } };
  test("R9 远程改了交付方式时即使关闭门禁确认也要人工确认", () => {
    const repo = setup({ delivery: GITHUB, config: { governance: { confirmOnGateChange: false, gatePaths: [] } } });
    const remote = withRemote(repo);
    const config = JSON.parse(readFileSync(join(repo.root, ".harness/config.json"), "utf8"));
    remoteCommit(repo, remote, { ".harness/config.json": `${JSON.stringify({ ...config, delivery: { mode: "local" } }, null, 2)}\n` });
    const refused = repo.cli("sync");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /gate_change_unconfirmed/);
    assert.match(refused.stderr, /交付设置/);
  });
  test("X5 本地主分支有远程没有的提交时拒绝，不改写历史", () => {
    const repo = setup({ delivery: GITHUB });
    withRemote(repo);
    const local = commit(repo.root, "docs(local): 本地多出的提交\n\n- 没有推送\n- 与远程分叉", { "docs/local.md": "l\n" });
    const result = repo.cli("sync");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /not_fast_forward/);
    assert.equal(git(repo.root, "rev-parse", "main"), local);
  });
  test("X7 交付锁存在时不更新主分支；解锁后同步保留无关本机文件", () => {
    const repo = setup({ delivery: GITHUB });
    const remote = withRemote(repo);
    const target = remoteCommit(repo, remote, { "docs/x.md": "x\n" });
    const before = git(repo.root, "rev-parse", "main");
    write(repo.root, ".git/info/exclude", "*.local\n");
    write(repo.root, "scratch.txt", "手写\n");
    write(repo.root, "docs/settings.local", "本机配置\n");
    const lock = join(repo.env.HARNESS_DATA_DIR, "merge.lock");
    write(repo.env.HARNESS_DATA_DIR, "merge.lock", String(process.pid));
    const locked = repo.cli("sync");
    assert.notEqual(locked.status, 0);
    assert.match(locked.stderr, /merge_locked/);
    assert.equal(git(repo.root, "rev-parse", "main"), before);
    rmSync(lock);

    const synced = repo.cli("sync");
    assert.equal(synced.status, 0, output(synced));
    assert.match(synced.stderr, /本次更新会原样保留/);
    assert.equal(git(repo.root, "rev-parse", "main"), target);
    assert.equal(readFileSync(join(repo.root, "docs/x.md"), "utf8"), "x\n");
    assert.equal(readFileSync(join(repo.root, "scratch.txt"), "utf8"), "手写\n");
    assert.equal(readFileSync(join(repo.root, "docs/settings.local"), "utf8"), "本机配置\n");
  });
  test("sync 与忽略文件冲突时拒绝，主分支、索引和本机文件不变", () => {
    const repo = setup({ delivery: GITHUB });
    const remote = withRemote(repo);
    remoteCommit(repo, remote, { "docs/x.md": "来自远程\n" });
    write(repo.root, ".git/info/exclude", "docs/\n");
    write(repo.root, "docs/x.md", "本机内容\n");
    const before = git(repo.root, "rev-parse", "main");
    const index = git(repo.root, "ls-files", "--stage");

    const result = repo.cli("sync");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /main_not_ready.*路径冲突.*docs\/x\.md/s);
    assert.equal(git(repo.root, "rev-parse", "main"), before);
    assert.equal(git(repo.root, "ls-files", "--stage"), index);
    assert.equal(readFileSync(join(repo.root, "docs/x.md"), "utf8"), "本机内容\n");
  });
  test("F2 远程不可达时拒绝同步，本地主分支不变", () => {
    const repo = setup({ delivery: GITHUB });
    withRemote(repo);
    git(repo.root, "config", `url.${join(repo.root, "..", "missing.git")}.insteadOf`, PLATFORM_URL);
    git(repo.root, "config", "--unset", `url.${join(repo.root, "..", "remote.git")}.insteadOf`);
    const before = git(repo.root, "rev-parse", "main");
    const result = repo.cli("sync");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /fetch_failed/);
    assert.equal(git(repo.root, "rev-parse", "main"), before);
  });
  test("F4 目标提交锁定的版本本机没有安装时，在更新主分支之前拒绝", () => {
    const repo = setup({ delivery: GITHUB });
    const remote = withRemote(repo);
    const shim = readFileSync(join(repo.root, ".harness/bin/harness"), "utf8").replace(/:-[0-9][^}"]*\}/, ":-9.9.9}");
    remoteCommit(repo, remote, { ".harness/VERSION": "9.9.9\n", ".harness/bin/harness": shim });
    const before = git(repo.root, "rev-parse", "main");
    assert.match(repo.cli("sync").stderr, /gate_change_unconfirmed/);
    assert.equal(repo.cli("confirm", "--branch", "origin/main", "--yes").status, 0);
    const result = repo.cli("sync");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /version_missing/);
    assert.match(result.stderr, /install --version 9\.9\.9/);
    assert.equal(git(repo.root, "rev-parse", "main"), before);
  });
  test("F5 合并后命令失败时说明主分支已经更新", () => {
    const repo = setup({ delivery: GITHUB, config: { merge: { ...CONFIG.merge, postMergeCommand: ["node", "-e", "process.exit(4)"] } } });
    const remote = withRemote(repo);
    const target = remoteCommit(repo, remote, { "docs/y.md": "y\n" });
    const result = repo.cli("sync");
    assert.equal(result.status, 3);
    assert.match(result.stderr, /post_merge_failed/);
    assert.match(result.stderr, /已经更新/);
    assert.equal(git(repo.root, "rev-parse", "main"), target);
  });
});
