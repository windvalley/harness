import { describe, test } from "node:test";
import { BASIC, bashCall, claudeHook, setup, writeCall } from "./main-worktree-shared.mjs";
import { APPROVE, commit, fakeReviewer, git, sh, write } from "./helpers.mjs";
import { strict as assert } from "node:assert";
import { join } from "node:path";
describe("主 Worktree 只用来合并", () => {
  test("启用后 harness merge 照常更新主分支：快进与三方合并都不经过被拦的提交", () => {
    const { repo, root, linked } = setup();
    const other = join(root, ".claude/worktrees/task-b");
    git(repo.root, "worktree", "add", "-q", "-b", "task/b", other, "main");
    for (const [dir, file] of [[linked, "a.txt"], [other, "b.txt"]]) {
      write(dir, file, `${file}\n`);
      git(dir, "add", file, repo.env);
      const made = sh(dir, "git", ["commit", "-q", "-m", BASIC], repo.env);
      assert.equal(made.status, 0, made.stderr);
    }

    fakeReviewer(repo, APPROVE);
    for (const branch of ["task/a", "task/b"]) {
      assert.equal(repo.rawCli("verify", "--branch", branch).status, 0);
      assert.equal(repo.rawCli("review", "--branch", branch).status, 0);
      const merged = repo.rawCli("merge", "--branch", branch);
      assert.equal(merged.status, 0, merged.stderr);
    }
    const parents = git(repo.root, "rev-list", "--parents", "-n", "1", "main").split(" ");
    assert.equal(parents.length, 3, "第二个分支以三方合并合入");
    assert.equal(git(repo.root, "symbolic-ref", "--short", "HEAD"), "main");
    assert.equal(git(repo.root, "status", "--porcelain"), "", "合并后主 Worktree 洁净");
  });
  test("status 按合并结果区分本地残留与冲突，doctor 只提示有待检查的文件", () => {
    const { repo, linked } = setup();
    write(linked, "a.txt", "a\n");
    // Linked Worktree 的路径是真实路径，辅助函数按仓库根目录找不到隔离环境，显式传入。
    git(linked, "add", "a.txt", repo.env);
    git(linked, "commit", "-q", "-m", BASIC, repo.env);

    const clean = repo.cli("status", "--branch", "task/a");
    assert.match(clean.stdout, /\[ok\] main-worktree/);

    write(repo.root, "stray.txt", "x\n");
    const safe = repo.cli("status", "--branch", "task/a");
    assert.match(safe.stdout, /\[!!\] main-worktree: .*保留/s);
    assert.match(safe.stdout, /stray\.txt/);
    assert.doesNotMatch(safe.stdout, /主 Worktree 未就绪/);
    const report = repo.cli("doctor");
    assert.match(report.stdout, /\[ok\] main-worktree: .*待核对.*stray\.txt/s);

    write(repo.root, "a.txt", "本机内容\n");
    const conflict = repo.cli("status", "--branch", "task/a");
    assert.match(conflict.stdout, /\[FAIL\] main-worktree: .*路径冲突.*a\.txt/s);
    assert.match(conflict.stdout, /主 Worktree 未就绪/);

    write(repo.root, "README.md", "未提交\n");
    const dirty = repo.cli("status", "--branch", "task/a");
    assert.match(dirty.stdout, /\[FAIL\] main-worktree: .*已跟踪.*README\.md/s);
    assert.match(repo.cli("doctor").stdout, /\[!!\] main-worktree: .*README\.md/s);
  });
  test("一条命令里先去 Linked Worktree 再回主 Worktree，后面的段按主 Worktree 判定", () => {
    const { repo, root, linked } = setup();
    const back = claudeHook(repo, bashCall(root, `cd ${linked} && git status; cd ${root} && git switch -c task/b`));
    assert.equal(back.status, 2, "回到主 Worktree 之后的切分支要拦");
    assert.match(back.stderr, /main-worktree-leave-main/);
    const fromLinked = claudeHook(repo, bashCall(linked, `cd ${root} && git switch -c task/c`));
    assert.equal(fromLinked.status, 2, "会话在 Linked Worktree，命令却去主 Worktree 切分支");
  });
  test("子 shell 里的 cd 不影响后面的段", () => {
    const { repo, root, linked } = setup();
    const refused = claudeHook(repo, bashCall(root, `(cd ${linked} && git status); git switch -c task/b`));
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /main-worktree-leave-main/);
    assert.equal(claudeHook(repo, bashCall(root, `(cd ${linked} && git switch -c task/b)`)).status, 0);
  });
});
