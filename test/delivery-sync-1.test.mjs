import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG, commit, git, sh, write, writeReview } from "./helpers.mjs";
import { GITHUB, PLATFORM_URL, fakePlatform, output, platformFastForward, remoteCommit, setup, task, withRemote } from "./delivery-shared.mjs";
describe("harness sync", () => {
  const marker = (repo) => join(repo.root, "..", "post-sync.marker");
  const postSync = { merge: { ...CONFIG.merge, postMergeCommand: ["node", "-e", "require('fs').writeFileSync(process.env.SYNC_MARKER, 'ok')"] } };
  test("P1 同步过程中主分支被推进时拒绝，不按旧配置判断新基线", () => {
    // C0 关闭门禁确认；C1 在 C0 之上重新打开确认；远程 B 在 C1 之上改了规则。
    const repo = setup({ delivery: GITHUB, config: { governance: { confirmOnGateChange: false, gatePaths: [] } } });
    const remote = withRemote(repo);
    const c0 = git(repo.root, "rev-parse", "main");
    const config = JSON.parse(readFileSync(join(repo.root, ".harness/config.json"), "utf8"));
    git(repo.root, "checkout", "-q", "-b", "next");
    const c1 = commit(repo.root, "chore(harness): 打开门禁确认\n\n- 门禁改动需要人确认\n- 由另一个合并带入", {
      ".harness/config.json": `${JSON.stringify({ ...config, governance: { confirmOnGateChange: true, gatePaths: [] } }, null, 2)}\n`,
    });
    const b = commit(repo.root, "chore(harness): 放宽规则\n\n- 关掉 git-stash\n- 平台上合入", {
      ".harness/policy.json": readFileSync(join(repo.root, ".harness/policy.json"), "utf8").replace('"disabled": []', '"disabled": ["git-stash"]'),
    });
    git(repo.root, "checkout", "-q", "main");
    git(repo.root, "push", "-q", "origin", `${b}:refs/heads/main`);

    // fetch 期间调用的 upload-pack 包装模拟“另一个合并把本地主分支从 C0 推进到 C1”，并同步主 Worktree 的文件。
    const mover = join(repo.root, "..", "mover.sh");
    writeFileSync(
      mover,
      [
        "#!/bin/sh",
        `HARNESS_MAIN_BYPASS=1 git -C ${JSON.stringify(repo.root)} update-ref refs/heads/main ${c1} ${c0} && git -C ${JSON.stringify(repo.root)} read-tree -m -u ${c0} ${c1}`,
        'exec git-upload-pack "$@"',
        "",
      ].join("\n"),
    );
    chmodSync(mover, 0o755);
    git(repo.root, "config", "remote.origin.uploadpack", mover);

    const result = repo.cli("sync");
    assert.notEqual(result.status, 0, output(result));
    assert.match(result.stderr, /main_moved/);
    assert.equal(git(repo.root, "rev-parse", "main"), c1, "没有导入远程 B 的规则改动");
  });
  test("R7 把本地主分支快进到远程主分支，同步主 Worktree 的文件并执行合并后命令", () => {
    const repo = setup({ delivery: GITHUB, config: postSync });
    const remote = withRemote(repo);
    repo.env.SYNC_MARKER = marker(repo);
    const target = remoteCommit(repo, remote, { "src/other.js": "o\n" });
    const result = repo.cli("sync");
    assert.equal(result.status, 0, output(result));
    assert.equal(git(repo.root, "rev-parse", "main"), target);
    assert.equal(readFileSync(join(repo.root, "src/other.js"), "utf8"), "o\n");
    assert.equal(git(repo.root, "status", "--porcelain"), "");
    assert.equal(readFileSync(marker(repo), "utf8"), "ok");

    const again = repo.cli("sync");
    assert.equal(again.status, 0, output(again));
    assert.match(again.stderr, /已是最新/);
  });
  test("R11 本地交付模式下同样可以同步远程主分支", () => {
    const repo = setup();
    const remote = withRemote(repo);
    const target = remoteCommit(repo, remote, { "docs/note.md": "n\n" });
    const result = repo.cli("sync");
    assert.equal(result.status, 0, output(result));
    assert.equal(git(repo.root, "rev-parse", "main"), target);
  });
  test("autoClean 在远程平台合入并 sync 后清理匹配任务，submit 时不清理", () => {
    const repo = setup({ delivery: GITHUB, config: { worktree: { cleanup: [], autoClean: true } } });
    const remote = withRemote(repo);
    fakePlatform(repo);
    const head = task(repo, "task/auto-clean");
    assert.equal(repo.cli("verify", "--branch", "task/auto-clean").status, 0);
    writeReview(repo, head, "approve");
    const submitted = repo.cli("submit", "--branch", "task/auto-clean");
    assert.equal(submitted.status, 0, output(submitted));
    const path = join(repo.root, "..", "auto-clean-task");
    git(repo.root, "worktree", "add", "-q", path, "task/auto-clean");
    const other = join(repo.root, "..", "auto-clean-other");
    git(repo.root, "worktree", "add", "-q", "-b", "task/same-head", other, head);
    assert.ok(existsSync(path), "submit 后不自动清理");
    platformFastForward(remote, head);
    const synced = repo.cli("sync");
    assert.equal(synced.status, 0, output(synced));
    assert.equal(existsSync(path), false, `平台合入并 sync 后才自动清理\n${output(synced)}`);
    assert.ok(existsSync(other), "同一提交上没有交付记录的任务分支仍保留");
  });
  test("远程交付在平台合入并 sync 后跟踪合并后证据", () => {
    const verify = {
      version: 1,
      docOnly: { match: ["docs/**", "**/*.md"], exclude: [] },
      checks: [
        { id: "unit", tier: "gate", when: ["src/**"], cmd: ["node", "-e", "process.exit(0)"] },
        { id: "browser", tier: "extended", when: ["src/**"], reason: "需要真实浏览器", howToVerify: "运行浏览器验收" },
        { id: "deployed-smoke", tier: "extended", phase: "post-merge", when: ["src/**"], reason: "需要平台合入后的环境", howToVerify: "执行部署环境冒烟测试" },
      ],
      fullSuiteTriggers: { paths: [] },
    };
    const repo = setup({ delivery: GITHUB, project: { ".harness/verify.json": verify } });
    const remote = withRemote(repo);
    const platform = fakePlatform(repo);
    const head = repo.branch("task/post-merge", {
      "src/a.js": "a\n",
      ".harness/acceptance/task-post-merge.md": "# 验收清单\n\n## 应该发生\n\n- 代码行为正确。\n\n## 合并后验收\n\n- 部署环境冒烟测试通过。\n",
    });
    const browserReport = join(repo.root, "..", "browser-report.md");
    writeFileSync(browserReport, "browser passed\n");
    const browserAttested = repo.cli("attest", "--branch", "task/post-merge", "--check", "browser", "--command", "run browser --token remote-secret", "--report", browserReport);
    assert.equal(browserAttested.status, 0, browserAttested.stderr);
    assert.equal(repo.cli("verify", "--branch", "task/post-merge").status, 0);
    writeReview(repo, head, "approve");
    const submitted = repo.cli("submit", "--branch", "task/post-merge");
    assert.equal(submitted.status, 0, output(submitted));
    assert.match(platform.items()[0].body, /合并后验收 deployed-smoke/);
    assert.match(platform.items()[0].body, /外部证据 browser/);
    assert.doesNotMatch(platform.items()[0].body, /remote-secret/);
    assert.match(repo.cli("status", "--branch", "task/post-merge").stdout, /等平台合并/);

    platformFastForward(remote, head);
    const synced = repo.cli("sync");
    assert.equal(synced.status, 0, output(synced));
    assert.match(repo.cli("status", "--branch", "task/post-merge").stdout, /合并后验收待完成：deployed-smoke/);
    const report = join(repo.root, "..", "deployed-report.md");
    writeFileSync(report, "deployed smoke passed\n");
    const attested = repo.cli("attest", "--branch", "task/post-merge", "--check", "deployed-smoke", "--command", "run deployed smoke", "--report", report);
    assert.equal(attested.status, 0, attested.stderr);
    assert.match(repo.cli("status", "--branch", "task/post-merge").stdout, /交付与合并后验收均完成/);
  });
  test("远程交付：提交后写义务，平台合入并 sync 后到期，登记后关闭", () => {
    const verify = {
      version: 1,
      docOnly: { match: ["docs/**", "**/*.md"], exclude: [] },
      checks: [
        { id: "unit", tier: "gate", when: ["src/**"], cmd: ["node", "-e", "process.exit(0)"] },
        { id: "release-smoke", tier: "extended", phase: "post-merge", when: ["src/**"], reason: "需要平台合入后的产物", howToVerify: "对合入后的主分支产物运行冒烟脚本" },
      ],
      fullSuiteTriggers: { paths: [] },
    };
    const repo = setup({ delivery: GITHUB, project: { ".harness/verify.json": verify } });
    const remote = withRemote(repo);
    fakePlatform(repo);
    const head = repo.branch("task/a", { "src/a.js": "a\n" });
    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    writeReview(repo, head, "approve");
    const submitted = repo.cli("submit", "--branch", "task/a");
    assert.equal(submitted.status, 0, output(submitted));

    const early = repo.cli("status", "--post-merge");
    assert.equal(early.status, 0, "平台还没合入，义务不到期");
    assert.equal(early.stdout.trim(), "");

    platformFastForward(remote, head);
    const synced = repo.cli("sync");
    assert.equal(synced.status, 0, output(synced));
    assert.match(synced.stderr, /合并后验收待完成[\s\S]*release-smoke/);
    assert.equal(repo.cli("status", "--post-merge").status, 1);

    const report = join(repo.root, "..", "smoke-report.md");
    writeFileSync(report, "release smoke passed\n");
    const attested = repo.cli("attest", "--branch", "task/a", "--check", "release-smoke", "--command", "run release smoke", "--report", report);
    assert.equal(attested.status, 0, attested.stderr);
    assert.equal(repo.cli("status", "--post-merge").status, 0);

    const again = repo.cli("sync");
    assert.equal(again.status, 0, output(again));
    assert.doesNotMatch(again.stderr, /合并后验收待完成/);
  });
  test("R8 X6 远程带来门禁改动时按同步前的配置要求确认，目标提交关掉确认也不例外", () => {
    const repo = setup({ delivery: GITHUB });
    const remote = withRemote(repo);
    const config = JSON.parse(readFileSync(join(repo.root, ".harness/config.json"), "utf8"));
    const target = remoteCommit(repo, remote, {
      ".harness/config.json": `${JSON.stringify({ ...config, governance: { confirmOnGateChange: false, gatePaths: [] } }, null, 2)}\n`,
      ".harness/policy.json": readFileSync(join(repo.root, ".harness/policy.json"), "utf8").replace('"disabled": []', '"disabled": ["git-stash"]'),
    });
    const before = git(repo.root, "rev-parse", "main");
    const refused = repo.cli("sync");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /gate_change_unconfirmed/);
    assert.match(refused.stderr, /harness confirm --branch origin\/main/);
    assert.equal(git(repo.root, "rev-parse", "main"), before);

    const confirmed = repo.cli("confirm", "--branch", "origin/main", "--yes");
    assert.equal(confirmed.status, 0, output(confirmed));
    const synced = repo.cli("sync");
    assert.equal(synced.status, 0, output(synced));
    assert.equal(git(repo.root, "rev-parse", "main"), target);
  });
});
