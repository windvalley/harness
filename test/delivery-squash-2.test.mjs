import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { commit, git, sh, writeReview } from "./helpers.mjs";
import { GITHUB, extend, fakePlatform, nextCloneSeq, output, platformFastForward, remoteCommit, setup, submitRecord, task, withRemote } from "./delivery-shared.mjs";
describe("平台以 squash 或 rebase 合入", () => {
  const SMOKE_VERIFY = {
    version: 1,
    docOnly: { match: ["docs/**", "**/*.md"], exclude: [] },
    checks: [
      { id: "unit", tier: "gate", when: ["src/**"], cmd: ["node", "-e", "process.exit(0)"] },
      { id: "release-smoke", tier: "extended", phase: "post-merge", when: ["src/**"], reason: "需要合入后的产物", howToVerify: "对合入后的主分支产物运行冒烟脚本" },
    ],
    fullSuiteTriggers: { paths: [] },
  };

  const ID = ["-c", "user.name=platform", "-c", "user.email=platform@example.com", "-c", "commit.gpgsign=false"];
  const platformGit = (dir, ...args) => {
    const result = sh(dir, "git", args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };

  /** 模拟平台的 squash 合入：把任务分支压成远程主分支上的一个新提交。 */
  function platformSquash(repo, remote, branch) {
    const dir = join(repo.root, "..", `squash-${nextCloneSeq()}`);
    platformGit(join(repo.root, ".."), "clone", "-q", remote, dir);
    platformGit(dir, "merge", "--squash", `origin/${branch}`);
    platformGit(dir, ...ID, "commit", "-q", "-m", `feat: squash ${branch} (#1)`);
    platformGit(dir, "push", "-q", "origin", "main");
    return platformGit(dir, "rev-parse", "HEAD");
  }

  /** 模拟平台的 rebase 合入：把任务分支的提交逐个重放到远程主分支顶端。 */
  function platformRebase(repo, remote, branch) {
    const dir = join(repo.root, "..", `rebase-${nextCloneSeq()}`);
    platformGit(join(repo.root, ".."), "clone", "-q", remote, dir);
    const base = platformGit(dir, "merge-base", "origin/main", `origin/${branch}`);
    for (const commit of platformGit(dir, "rev-list", "--reverse", `${base}..origin/${branch}`).split("\n")) {
      platformGit(dir, ...ID, "cherry-pick", commit);
    }
    platformGit(dir, "push", "-q", "origin", "main");
    return platformGit(dir, "rev-parse", "HEAD");
  }

  function submitted({ verify = null, files = { "src/a.js": "a\n" } } = {}) {
    const repo = setup({ delivery: GITHUB, ...(verify ? { project: { ".harness/verify.json": verify } } : {}) });
    const remote = withRemote(repo);
    fakePlatform(repo);
    const head = repo.branch("task/a", files);
    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    writeReview(repo, head, "approve");
    const result = repo.cli("submit", "--branch", "task/a");
    assert.equal(result.status, 0, output(result));
    return { repo, remote, head };
  }

  const status = (repo, branch = "task/a") => repo.cli("status", "--branch", branch);
  test("submit 之后分支又追加了提交，记录与顶端不一致，不识别", () => {
    const { repo, remote } = submitted();
    platformSquash(repo, remote, "task/a");
    assert.equal(repo.cli("sync").status, 0);
    extend(repo, "task/a", { "docs/more.md": "more\n" });
    const shown = status(repo);
    assert.doesNotMatch(shown.stdout, /已经包含在主分支中/);
  });
  test("还没合入的已提交分支不会被误认", () => {
    const { repo } = submitted();
    const shown = status(repo);
    assert.doesNotMatch(shown.stdout, /已经包含在主分支中/);
    assert.match(shown.stdout, /待合入/);
  });
  test("squash 合入后合并后验收义务到期，登记后关闭", () => {
    const { repo, remote } = submitted({ verify: SMOKE_VERIFY });
    assert.equal(repo.cli("status", "--post-merge").status, 0, "合入前不到期");
    platformSquash(repo, remote, "task/a");
    const synced = repo.cli("sync");
    assert.equal(synced.status, 0, output(synced));
    assert.match(synced.stderr, /合并后验收待完成[\s\S]*release-smoke/);
    assert.equal(repo.cli("status", "--post-merge").status, 1);

    const report = join(repo.root, "..", "smoke-report.md");
    writeFileSync(report, "release smoke passed\n");
    const attested = repo.cli("attest", "--branch", "task/a", "--check", "release-smoke", "--command", "run release smoke", "--report", report);
    assert.equal(attested.status, 0, attested.stderr);
    assert.equal(repo.cli("status", "--post-merge").status, 0);
    const done = status(repo);
    assert.equal(done.status, 0, done.stdout);
    assert.match(done.stdout, /交付与合并后验收均完成/);
  });
  test("平台用 merge commit 或快进合入时行为不变", () => {
    const { repo, remote, head } = submitted();
    platformFastForward(remote, head);
    const synced = repo.cli("sync");
    assert.equal(synced.status, 0, output(synced));
    assert.doesNotMatch(synced.stderr, /squash 或 rebase/);
    assert.match(status(repo).stdout, /已经包含在主分支中/);
  });
});
