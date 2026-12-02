import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APPROVE, commit, fakeReviewer, git, makeRepo, writeReview } from "./helpers.mjs";
import { GITHUB, fakePlatform, output, platformFastForward, register, remoteRef, setDelivery, setup, submitRecord, submitStop, task, withRemote } from "./delivery-shared.mjs";
describe("开启、关闭与首次接入", () => {
  test("R17 远程交付模式下关闭远程交付走普通提交，同步后 merge 恢复", () => {
    const repo = setup({ delivery: GITHUB });
    const remote = withRemote(repo);
    fakePlatform(repo);
    const head = setDelivery(repo, "chore/disable-remote", null);
    assert.match(repo.cli("submit", "--branch", "chore/disable-remote").stderr, /gate_change_unconfirmed/);
    const pending = repo.cli("status", "--branch", "chore/disable-remote");
    assert.match(pending.stdout, /提交前需要人工确认/, pending.stdout);
    assert.equal(pending.stdout.includes("合并前"), false, pending.stdout);
    assert.equal(repo.cli("confirm", "--branch", "chore/disable-remote", "--yes").status, 0);
    const submitted = repo.cli("submit", "--branch", "chore/disable-remote");
    assert.equal(submitted.status, 0, output(submitted));

    platformFastForward(remote, head);
    const synced = repo.cli("sync");
    assert.equal(synced.status, 0, output(synced));

    task(repo, "task/after", { "src/after.js": "x\n" });
    const merged = repo.cli("merge", "--branch", "task/after");
    assert.equal(merged.status, 0, merged.stderr);
  });
  test("R10 首次接入经人工确认后可以提交，平台合入后同步导入配置", () => {
    const repo = makeRepo({ install: false, project: { ".harness/config.json": null, ".harness/policy.json": null, ".harness/verify.json": null } });
    register(repo);
    const remote = withRemote(repo);
    const platform = fakePlatform(repo);
    git(repo.root, "checkout", "-q", "-b", "chore/harness-onboard");
    const init = repo.rawCli("init");
    assert.equal(init.status, 0, output(init));
    const config = JSON.parse(readFileSync(join(repo.root, ".harness/config.json"), "utf8"));
    writeFileSync(join(repo.root, ".harness/config.json"), `${JSON.stringify({ ...config, delivery: GITHUB }, null, 2)}\n`);
    git(repo.root, "add", "-A");
    git(repo.root, "commit", "-q", "-m", "chore(harness): 接入门禁\n\n- 写入配置与入口\n- 采用远程交付");
    git(repo.root, "checkout", "-q", "main");
    const head = git(repo.root, "rev-parse", "chore/harness-onboard");

    fakeReviewer(repo, APPROVE);
    assert.equal(repo.rawCli("verify", "--branch", "chore/harness-onboard").status, 0);
    assert.equal(repo.rawCli("review", "--branch", "chore/harness-onboard").status, 0);
    const unconfirmed = repo.rawCli("submit", "--branch", "chore/harness-onboard");
    assert.notEqual(unconfirmed.status, 0);
    assert.match(unconfirmed.stderr, /gate_change_unconfirmed/);
    assert.equal(repo.rawCli("confirm", "--branch", "chore/harness-onboard", "--yes").status, 0);
    const summary = repo.rawCli("confirm", "--branch", "chore/harness-onboard");
    assert.match(summary.stdout, /由此授予: harness submit 可以把任务分支普通推送到 origin/, "首次接入同样写明授予的远程权限");
    const submitted = repo.rawCli("submit", "--branch", "chore/harness-onboard");
    assert.equal(submitted.status, 0, output(submitted));
    assert.equal(remoteRef(remote, "refs/heads/chore/harness-onboard"), head);
    assert.equal(platform.items().length, 1);
    const body = platform.items()[0].body;
    const gateList = body.slice(body.indexOf("门禁文件改动"));
    assert.ok(gateList.includes("`.claude/settings.json`"), "门禁文件按门禁路径列出，包括客户端钩子配置");
    assert.equal(gateList.includes(".harness/templates/"), false, "模板不是门禁文件");
    const status = repo.rawCli("status", "--branch", "chore/harness-onboard");
    assert.match(status.stdout, /https:\/\/github\.example\/acme\/demo\/pull\/1/, "首次接入的分支也显示 PR 链接");

    platformFastForward(remote, head);
    const synced = repo.rawCli("sync");
    assert.equal(synced.status, 0, output(synced));
    assert.equal(git(repo.root, "rev-parse", "main"), head);
    assert.ok(existsSync(join(repo.root, ".harness/config.json")));
    assert.match(repo.cli("merge", "--branch", "chore/harness-onboard").stderr, /delivery_remote|already_merged/);
  });
});
