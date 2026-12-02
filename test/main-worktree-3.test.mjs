import { describe, test } from "node:test";
import { BASIC, bashCall, claudeHook, setup, writeCall } from "./main-worktree-shared.mjs";
import { APPROVE, commit, fakeReviewer, git, sh, write } from "./helpers.mjs";
import { strict as assert } from "node:assert";
import { join } from "node:path";
describe("主 Worktree 只用来合并", () => {
  test("会话停在主 Worktree 时，改主 Worktree 被拒，改 Linked Worktree 与本机忽略文件放行", () => {
    const { repo, root, linked } = setup();
    const refused = claudeHook(repo, writeCall(root, join(root, "src/app.js")));
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /main-worktree-edit/);
    assert.match(refused.stderr, /git worktree add/);

    assert.equal(claudeHook(repo, writeCall(root, join(linked, "src/app.js"))).status, 0, "嵌在主 Worktree 目录下的 Linked Worktree 照常可改");
    assert.equal(claudeHook(repo, writeCall(root, join(root, ".harness/dsh-plugin/x.json"))).status, 0, "被忽略的本机文件不影响合并");
    assert.equal(claudeHook(repo, writeCall(root, join(root, "..", "scratch.txt"))).status, 0, "仓库之外的文件不受限制");
  });
  test("路径规则按落点所在的 Worktree 判定，嵌套的 Linked Worktree 里的入口照样受保护", () => {
    const { repo, root, linked } = setup();
    const entry = claudeHook(repo, writeCall(root, join(linked, ".harness/bin/harness")));
    assert.equal(entry.status, 2);
    assert.match(entry.stderr, /protect-executor-entry/);
  });
  test("会话停在 Linked Worktree 时，改主 Worktree 的文件同样被拒", () => {
    const { repo, root, linked } = setup();
    const refused = claudeHook(repo, writeCall(linked, join(root, "README.md")));
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /main-worktree-edit/);
    assert.equal(claudeHook(repo, writeCall(linked, join(linked, "README.md"))).status, 0);
  });
  test("主 Worktree 不能切离主分支，在 Linked Worktree 里执行的命令按那里判定", () => {
    const { repo, root, linked } = setup();
    const refused = claudeHook(repo, bashCall(root, "git switch -c task/b"));
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /main-worktree-leave-main/);
    assert.equal(claudeHook(repo, bashCall(root, `cd ${linked} && git switch -c task/b`)).status, 0);
    assert.equal(claudeHook(repo, bashCall(root, `git -C "${linked}" switch -c task/c`)).status, 0);
    assert.equal(claudeHook(repo, bashCall(linked, "git switch -c task/d")).status, 0, "会话本身在 Linked Worktree");
    assert.equal(claudeHook(repo, bashCall(root, "git switch main")).status, 0);
    assert.equal(claudeHook(repo, bashCall(root, `git worktree add -b task/e ${join(root, ".claude/worktrees/task-e")} main`)).status, 0);
  });
  test("提交只能在 Linked Worktree 里发生，主 Worktree 被切到任务分支后的提交也被 git 层拦下", () => {
    const { repo, linked } = setup();
    write(linked, "a.txt", "a\n");
    git(linked, "add", "a.txt", repo.env);
    const ok = sh(linked, "git", ["commit", "-q", "-m", BASIC], repo.env);
    assert.equal(ok.status, 0, ok.stderr);

    git(repo.root, "checkout", "-q", "-b", "task/in-main");
    write(repo.root, "b.txt", "b\n");
    git(repo.root, "add", "b.txt");
    const before = git(repo.root, "rev-parse", "HEAD");
    const refused = sh(repo.root, "git", ["commit", "-q", "-m", BASIC], repo.env);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /main-worktree-commit/);
    assert.equal(git(repo.root, "rev-parse", "HEAD"), before);
  });
});
