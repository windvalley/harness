import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG, commit, git, sh } from "./helpers.mjs";
import { GITHUB, output, remoteCommit, remoteRef, setDelivery, setup, task, withRemote } from "./delivery-shared.mjs";
describe("本地交付 delivery.push", () => {
  const PUSH = { mode: "local", remote: "origin", push: true };
  const mainHead = (repo) => git(repo.root, "rev-parse", "main");

  /** 已开启推送的项目：配置在主分支上，远程是本地裸仓库。 */
  function pushing() {
    const repo = setup({ delivery: PUSH });
    const remote = withRemote(repo);
    return { repo, remote };
  }
  test("缺省不推送，远程主分支保持不变", () => {
    const repo = setup();
    const remote = withRemote(repo);
    const before = remoteRef(remote, "refs/heads/main");
    task(repo);
    const merged = repo.cli("merge", "--branch", "task/a");
    assert.equal(merged.status, 0, merged.stderr);
    assert.equal(JSON.parse(merged.stdout).push, null);
    assert.equal(remoteRef(remote, "refs/heads/main"), before);
  });
  test("开启后合并并把核对过的提交推到远程主分支，不推标签", () => {
    const { repo, remote } = pushing();
    git(repo.root, "config", "push.followTags", "true");
    git(repo.root, "tag", "-a", "v9.9.9", "-m", "release", "main");
    task(repo);
    const merged = repo.cli("merge", "--branch", "task/a");
    assert.equal(merged.status, 0, merged.stderr);
    assert.equal(JSON.parse(merged.stdout).push.pushed, true);
    assert.equal(remoteRef(remote, "refs/heads/main"), mainHead(repo));
    assert.equal(remoteRef(remote, "refs/tags/v9.9.9"), null, "push.followTags 不能把标签带出去");
    assert.match(readFileSync(join(repo.env.HARNESS_DATA_DIR, "ledger.jsonl"), "utf8"), /merge\.pushed/);
  });
  test("开启推送的那次合并不推，授权要人确认，下一次才推", () => {
    const repo = setup();
    const remote = withRemote(repo);
    const before = remoteRef(remote, "refs/heads/main");
    setDelivery(repo, "chore/push-on", PUSH);
    const refused = repo.cli("merge", "--branch", "chore/push-on");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /gate_change_unconfirmed/);
    assert.equal(repo.cli("confirm", "--branch", "chore/push-on", "--yes").status, 0);
    const enabled = repo.cli("merge", "--branch", "chore/push-on");
    assert.equal(enabled.status, 0, enabled.stderr);
    assert.equal(JSON.parse(enabled.stdout).push, null, "开启那次读到的主分支配置还是不推送");
    assert.equal(remoteRef(remote, "refs/heads/main"), before);

    task(repo);
    const next = repo.cli("merge", "--branch", "task/a");
    assert.equal(next.status, 0, next.stderr);
    assert.equal(remoteRef(remote, "refs/heads/main"), mainHead(repo));
  });
  test("确认摘要写明由此授予推送主分支", () => {
    const repo = setup();
    withRemote(repo);
    setDelivery(repo, "chore/push-on", PUSH);
    const summary = repo.cli("confirm", "--branch", "chore/push-on");
    assert.match(output(summary), /合并后推送主分支/);
    assert.match(output(summary), /由此授予: .*普通推送到 origin 的主分支/);
  });
  test("开启推送改变交付设置，旧确认失效，重新确认后才推", () => {
    const repo = setup();
    const remote = withRemote(repo);
    task(repo, "task/a");
    // 推送关闭时先确认一次；之后分支开启推送，交付设置属于确认绑定内容，旧确认必须失效。
    assert.equal(repo.cli("confirm", "--branch", "task/a", "--yes").status, 0);
    setDelivery(repo, "chore/push-on", PUSH);
    const refused = repo.cli("merge", "--branch", "chore/push-on");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /gate_change_unconfirmed/);
    assert.equal(repo.cli("confirm", "--branch", "chore/push-on", "--yes").status, 0);
    const enabled = repo.cli("merge", "--branch", "chore/push-on");
    assert.equal(enabled.status, 0, enabled.stderr);
    assert.equal(JSON.parse(enabled.stdout).push, null, "开启那次读到的主分支配置还是不推送");
    const before = remoteRef(remote, "refs/heads/main");
    assert.equal(remoteRef(remote, "refs/heads/main"), before);
  });
  test("合并结果关闭推送的那次合并不推送", () => {
    const { repo, remote } = pushing();
    const before = remoteRef(remote, "refs/heads/main");
    setDelivery(repo, "chore/push-off", { mode: "local", remote: "origin" });
    assert.equal(repo.cli("confirm", "--branch", "chore/push-off", "--yes").status, 0);
    const merged = repo.cli("merge", "--branch", "chore/push-off");
    assert.equal(merged.status, 0, merged.stderr);
    assert.equal(JSON.parse(merged.stdout).push, null);
    assert.equal(remoteRef(remote, "refs/heads/main"), before);
  });
  test("远程主分支领先时合并前拒绝，本地主分支不变", () => {
    const { repo, remote } = pushing();
    remoteCommit(repo, remote, { "other.txt": "x\n" });
    task(repo);
    const before = mainHead(repo);
    const refused = repo.cli("merge", "--branch", "task/a");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /not_fast_forward/);
    assert.match(refused.stderr, /harness sync/);
    assert.equal(mainHead(repo), before);
  });
  test("推送被拒时本地已经合并，错误码与退出码说明情况，不强推", () => {
    const { repo, remote } = pushing();
    task(repo);
    const hook = join(remote, "hooks/pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho 'protected branch' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const before = remoteRef(remote, "refs/heads/main");
    const result = repo.cli("merge", "--branch", "task/a");
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stderr, /push_failed|push_rejected/);
    assert.match(result.stderr, /本地 main 已更新/);
    assert.match(result.stderr, /远程 main 没有变化/);
    assert.notEqual(mainHead(repo), before, "本地合并不回滚");
    assert.equal(remoteRef(remote, "refs/heads/main"), before);
  });
});
