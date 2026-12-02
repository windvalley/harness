import { describe, test } from "node:test";
import { LONG_AGO, branchExists, clean, registerChild, setup, task } from "./worktree-shared.mjs";
import { commit, git, sh, write } from "./helpers.mjs";
import { existsSync } from "node:fs";
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { spawn } from "node:child_process";
describe("harness worktree clean", () => {
  test("预览列出可清理与跳过的 Worktree 及原因，不删除任何东西", () => {
    const { repo, root } = setup();
    const done = task(repo, root, "done");
    task(repo, root, "open", { merged: false });
    const dirty = task(repo, root, "dirty");
    write(dirty, "notes.txt", "未提交\n");
    task(repo, root, "fresh", { commits: false });
    const locked = task(repo, root, "locked");
    git(repo.root, "worktree", "lock", locked);

    const preview = clean(repo);
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /可清理 1 个/);
    assert.match(preview.stdout, new RegExp(`${done}.*task/done`));
    assert.match(preview.stdout, /task\/open.*1 个提交没有合入 main/);
    assert.match(preview.stdout, /task\/dirty.*1 个未提交或未跟踪的文件/);
    assert.match(preview.stdout, /task\/fresh.*建好不到 24 小时，还没有新的提交/);
    assert.match(preview.stdout, /task\/locked.*已锁定/);
    assert.match(preview.stdout, /用户在对话中同意安全清理后，由 Agent 执行：harness worktree clean --yes/);
    assert.ok(existsSync(done), "预览不删除");
    assert.ok(branchExists(repo, "task/done"));
  });


  test("没有可清理对象时明确无需继续执行", () => {
    const { repo } = setup();
    const preview = clean(repo);
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /无需继续执行：当前没有可清理的 Worktree/);
  });


  test("--yes 删除可清理的 Worktree 与分支，跳过的原样保留，目录已不存在的记录一并清掉", () => {
    const { repo, root } = setup();
    const done = task(repo, root, "done");
    const open = task(repo, root, "open", { merged: false });
    const gone = task(repo, root, "gone");
    sh(root, "rm", ["-r", gone]);

    const preview = clean(repo);
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /目录已不存在，只清理记录与分支/);
    assert.match(preview.stdout, /由 Agent 执行：harness worktree clean --yes/);
    const result = clean(repo, "--yes");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(done), false);
    assert.equal(branchExists(repo, "task/done"), false);
    assert.equal(branchExists(repo, "task/gone"), false);
    assert.doesNotMatch(git(repo.root, "worktree", "list"), /gone/);
    assert.ok(existsSync(open));
    assert.ok(branchExists(repo, "task/open"));
    assert.match(result.stdout, /已删除 2 个/);
  });


  test("主 Worktree 与命令所在的 Worktree 不删", () => {
    const { repo, root } = setup();
    const here = task(repo, root, "here");
    const result = sh(here, join(here, ".harness/bin/harness"), ["worktree", "clean", "--yes"], repo.env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /task\/here.*命令当前所在的 Worktree/);
    assert.ok(existsSync(here) && existsSync(root));
  });


  test("分离头指针按 HEAD 判断：已在 main 上的可以清理，有提交没合入的保留", () => {
    const { repo, root } = setup();
    const detached = (name, env = repo.env) => {
      const path = join(root, "..", name);
      git(repo.root, "worktree", "add", "-q", "--detach", path, "main", env);
      return path;
    };
    const old = detached("detached-old", { ...repo.env, GIT_COMMITTER_DATE: LONG_AGO });
    const fresh = detached("detached-fresh");
    const ahead = detached("detached-ahead");
    commit(ahead, "feat(x): 没有分支的提交\n\n- 只在这个 Worktree 里", { "x.txt": "x\n" });

    const preview = clean(repo);
    assert.match(preview.stdout, new RegExp(`${old}  \\([0-9a-f]{10}\\)`), "可清理");
    assert.match(preview.stdout, /detached-fresh.*建好不到 24 小时/);
    assert.match(preview.stdout, /detached-ahead.*1 个提交没有合入 main/);
    clean(repo, "--yes");
    assert.equal(existsSync(old), false);
    assert.ok(existsSync(fresh) && existsSync(ahead));
  });


  test("很久以前建好、一直没有提交的任务 Worktree 可以清理", () => {
    const { repo, root } = setup();
    const stale = task(repo, root, "stale", { commits: false, old: true });
    const result = clean(repo, "--yes");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(stale), false);
    assert.equal(branchExists(repo, "task/stale"), false);
  });


  test("有进程停在里面的 Worktree 不删", (t) => {
    if (sh("/", "sh", ["-c", "command -v lsof"]).status !== 0 && !existsSync("/proc/self/cwd")) {
      t.skip("本机无法查看进程的工作目录");
      return;
    }
    const { repo, root } = setup();
    const busy = task(repo, root, "busy");
    const child = spawn("sleep", ["30"], { cwd: busy, stdio: "ignore" });
    registerChild(child);
    const result = clean(repo, "--yes");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`task/busy.*进程 ${child.pid}`));
    assert.ok(existsSync(busy));
  });


  test("被忽略的本机配置默认不删，--with-local-files 才删；依赖目录这类被忽略的内容照常删除", () => {
    const { repo, root } = setup();
    const local = task(repo, root, "local");
    write(local, ".env", "TOKEN=local\n");
    const deps = task(repo, root, "deps");
    write(deps, "node_modules/a/index.js", "x\n");

    const preview = clean(repo);
    assert.match(preview.stdout, /task\/local.*本机文件 \.env/);
    assert.match(preview.stdout, /task\/deps/);
    assert.doesNotMatch(preview.stdout, /task\/deps.*跳过/);

    clean(repo, "--yes");
    assert.ok(existsSync(local), "默认保留含本机配置的 Worktree");
    assert.equal(existsSync(deps), false);

    const localPreview = clean(repo, "--with-local-files");
    assert.match(localPreview.stdout, /用户在对话中明确同意删除本机文件后，由 Agent 执行：harness worktree clean --yes --with-local-files/);
    const forced = clean(repo, "--yes", "--with-local-files");
    assert.equal(forced.status, 0, forced.stderr);
    assert.equal(existsSync(local), false);
  });

});
