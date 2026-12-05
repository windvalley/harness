import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG, commit, git, sh } from "./helpers.mjs";
import { captureNotifications } from "./notify-shared.mjs";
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
  test("合并过程中远程被别人推进导致推送被拒后，本地与远程分叉，提示给出人工处理步骤而不是指向 sync", () => {
    const race = [
      "const { execFileSync: x } = require('child_process'), fs = require('fs'), os = require('os'), p = require('path');",
      "const d = fs.mkdtempSync(p.join(os.tmpdir(), 'race-')), o = { cwd: d, stdio: 'ignore' };",
      "x('git', ['clone', '-q', process.env.RACE_REMOTE, d]);",
      "fs.writeFileSync(p.join(d, 'race.txt'), 'r\\n');",
      "x('git', ['add', '-A'], o);",
      "x('git', ['-c', 'user.name=o', '-c', 'user.email=o@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'feat(race): 并发推送\\n\\n- 其他人的改动\\n- 在合并过程中推送'], o);",
      "x('git', ['push', '-q', 'origin', 'main'], o);",
    ].join("\n");
    const repo = setup({ delivery: PUSH, config: { merge: { ...CONFIG.merge, postMergeCommand: ["node", "-e", race] } } });
    const remote = withRemote(repo);
    repo.env.RACE_REMOTE = remote;
    const requests = captureNotifications(repo);
    task(repo);
    const rejected = repo.cli("merge", "--branch", "task/a");
    assert.equal(rejected.status, 3, rejected.stderr);
    assert.match(rejected.stderr, /push_rejected/);
    assert.match(rejected.stderr, /已分叉/);
    assert.match(rejected.stderr, /git log origin\/main\.\.main/);
    assert.match(rejected.stderr, /HARNESS_MAIN_BYPASS=1 git reset --hard origin\/main/);
    assert.doesNotMatch(rejected.stderr, /先运行 harness sync 弄清差异/);
    assert.equal(requests().length, 1);
    assert.equal(requests()[0].kind, "failed");
    assert.match(requests()[0].text, /本地已合并.*远端拒绝推送/);

    task(repo, "task/b", { "src/b.js": "b\n" });
    const before = mainHead(repo);
    const preflight = repo.cli("merge", "--branch", "task/b");
    assert.notEqual(preflight.status, 0);
    assert.match(preflight.stderr, /not_fast_forward/);
    assert.match(preflight.stderr, /已分叉/);
    assert.match(preflight.stderr, /git branch backup\/main-diverged main/);
    assert.doesNotMatch(preflight.stderr, /先运行 harness sync 把本地/);
    assert.equal(mainHead(repo), before);
    assert.equal(requests().length, 1, "合并前拒绝不发交付通知");

    const synced = repo.cli("sync");
    assert.notEqual(synced.status, 0);
    assert.match(synced.stderr, /not_fast_forward/);
    assert.match(synced.stderr, /git log origin\/main\.\.main/);
    assert.equal(mainHead(repo), before);
  });
  test("合并后命令失败时不推送", () => {
    const repo = setup({ delivery: PUSH, config: { merge: { postMergeCommand: ["false"] } } });
    const remote = withRemote(repo);
    const before = remoteRef(remote, "refs/heads/main");
    task(repo);
    const result = repo.cli("merge", "--branch", "task/a");
    assert.equal(result.status, 3);
    assert.match(result.stderr, /post_merge_failed/);
    assert.equal(remoteRef(remote, "refs/heads/main"), before);
  });
  test("远程交付下配置 push 是配置错误，非布尔值同样报错", () => {
    const remoteWithPush = setup({ delivery: { ...GITHUB, push: true } });
    task(remoteWithPush);
    const refused = remoteWithPush.cli("doctor");
    assert.match(refused.stdout, /\[!!\] delivery: .*delivery\.push 只用于本地交付/);

    const bad = setup({ delivery: { mode: "local", push: "yes" } });
    assert.match(bad.cli("doctor").stdout, /\[!!\] delivery: .*delivery\.push 必须是 true 或 false/);
  });
  test("doctor 在开启推送时检查远程是否存在，不要求平台命令", () => {
    const repo = setup({ delivery: PUSH });
    assert.match(repo.cli("doctor").stdout, /\[!!\] delivery: .*远程 origin 不存在/);
    withRemote(repo);
    const ready = repo.cli("doctor");
    assert.match(ready.stdout, /\[ok\] delivery: 本地交付.*推送到 origin 的主分支/);
  });
  test("pushTarget 只在这条合并会推送时给出目标", async () => {
    const { mergePushTarget } = await import("../src/merge/merge.mjs");
    const local = { mode: "local", remote: "origin", provider: null, push: false };
    const pushing = { ...local, push: true };
    assert.deepEqual(mergePushTarget({ bootstrap: false, before: pushing, after: pushing }), { remote: "origin" });
    assert.equal(mergePushTarget({ bootstrap: true, before: pushing, after: pushing }), null, "首次接入不推送");
    assert.equal(mergePushTarget({ bootstrap: false, before: local, after: pushing }), null, "开启推送的那次不推送");
    assert.equal(mergePushTarget({ bootstrap: false, before: pushing, after: local }), null, "合并结果关闭推送时不推送");
  });
  test("status 在会推送时于可以合并一行写明推送目标，不推时不提", () => {
    const { repo } = pushing();
    task(repo);
    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    const last = repo.cli("status", "--branch", "task/a").stdout.trim().split("\n").at(-1);
    assert.match(last, /可以合并：harness merge --branch task\/a/, last);
    assert.match(last, /合并后推送到 origin\/main/, last);
    assert.match(last, /不需要另行请示/, last);

    const plain = setup();
    withRemote(plain);
    task(plain);
    assert.equal(plain.cli("verify", "--branch", "task/a").status, 0);
    const plainLast = plain.cli("status", "--branch", "task/a").stdout.trim().split("\n").at(-1);
    assert.match(plainLast, /可以合并：harness merge --branch task\/a/, plainLast);
    assert.doesNotMatch(plainLast, /推送到 origin\/main/, "未开启推送时不提推送");
  });
  test("开启推送的那次合并，status 与 dry-run 都不预告推送", () => {
    const repo = setup();
    withRemote(repo);
    setDelivery(repo, "chore/push-on", PUSH);
    assert.equal(repo.cli("verify", "--branch", "chore/push-on").status, 0);
    const last = repo.cli("status", "--branch", "chore/push-on").stdout.trim().split("\n").at(-1);
    assert.doesNotMatch(last, /推送到 origin\/main/, "开启推送的那次不推送，不能预告");

    assert.equal(repo.cli("confirm", "--branch", "chore/push-on", "--yes").status, 0);
    const dry = repo.cli("merge", "--branch", "chore/push-on", "--dry-run");
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(JSON.parse(dry.stdout).pushTarget, null, "开启推送的那次 dry-run 不报告推送");
    const enabled = repo.cli("merge", "--branch", "chore/push-on");
    assert.equal(enabled.status, 0, enabled.stderr);
    assert.equal(JSON.parse(enabled.stdout).push, null, "开启推送的那次合并不推送");

    task(repo);
    const next = repo.cli("merge", "--branch", "task/a", "--dry-run");
    assert.equal(next.status, 0, next.stderr);
    assert.deepEqual(JSON.parse(next.stdout).pushTarget, { remote: "origin" });
  });
});
