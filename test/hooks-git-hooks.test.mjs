import { describe, test } from "node:test";
import { BASIC, SECRET_FILE, setup } from "./hooks-shared.mjs";
import { commit, git, sh, write } from "./helpers.mjs";
import { existsSync, readFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import { join } from "node:path";
describe("git 层钩子", () => {
  test("pre-commit 拦住写密钥文件", () => {
    // 在任务分支验证：主分支上的提交会先被引用保护拦下，看不到 pre-commit 的判定。
    const repo = setup();
    git(repo.root, "checkout", "-q", "-b", "task/secret");
    write(repo.root, SECRET_FILE, "-----BEGIN PRIVATE KEY-----\n");
    // 强制加入被忽略的私钥文件，模拟“已经暂存即将提交”的真实场景。
    git(repo.root, "add", "-f", SECRET_FILE);
    const before = git(repo.root, "rev-parse", "--short", "HEAD");
    const result = sh(repo.root, "git", ["commit", "-q", "-m", BASIC], { ...repo.env });
    assert.equal(git(repo.root, "rev-parse", "--short", "HEAD"), before, "提交不应成功");
    assert.match(result.stderr, /密钥|已拦截/);
  });

  test("pre-commit 拦住迁移里的触发器", () => {
    const repo = setup({
      project: {
        ".harness/policy.json": {
          version: 1,
          presets: ["git-safety"],
          rules: [
            {
              id: "no-trigger",
              kind: "content-forbid",
              paths: ["migrations/**/*.sql"],
              patterns: ["create\\s+trigger\\b"],
              reason: "禁止触发器",
              fix: "放到应用层",
            },
          ],
        },
      },
    });
    git(repo.root, "checkout", "-q", "-b", "task/trigger");
    write(repo.root, "migrations/001.sql", "CREATE TRIGGER t AFTER INSERT ON a FOR EACH ROW SET @x=1;\n");
    git(repo.root, "add", "-A");
    const result = sh(repo.root, "git", ["commit", "-q", "-m", BASIC], repo.env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /禁止触发器/);
  });

  test("commit-msg 拦住不合规的提交信息", () => {
    const repo = setup();
    git(repo.root, "checkout", "-q", "-b", "task/msg");
    write(repo.root, "a.txt", "a\n");
    git(repo.root, "add", "-A");
    const bad = sh(repo.root, "git", ["commit", "-q", "-m", "update code"], repo.env);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /提交信息/);
    const good = sh(repo.root, "git", ["commit", "-q", "-m", BASIC], repo.env);
    assert.equal(good.status, 0, good.stderr);
  });

  test("commit-msg 拦住共同作者行", () => {
    const repo = setup();
    write(repo.root, "a.txt", "a\n");
    git(repo.root, "add", "-A");
    const result = sh(repo.root, "git", ["commit", "-q", "-m", `${BASIC}\n\nCo-Authored-By: X <x@y>`], repo.env);
    assert.notEqual(result.status, 0);
  });

  test("引用保护拒绝直接更新主分支，应急开关可放行", () => {
    const repo = setup();
    git(repo.root, "checkout", "-q", "-b", "task/a");
    write(repo.root, "a.txt", "a\n");
    git(repo.root, "add", "-A");
    git(repo.root, "commit", "-q", "-m", BASIC);
    const target = git(repo.root, "rev-parse", "task/a");
    git(repo.root, "checkout", "-q", "main");
    const refused = sh(repo.root, "git", ["update-ref", "refs/heads/main", target], repo.env);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /只允许由 harness merge 更新/);
    const allowed = sh(repo.root, "git", ["update-ref", "refs/heads/main", target], { ...repo.env, HARNESS_MAIN_BYPASS: "1" });
    assert.equal(allowed.status, 0, allowed.stderr);
  });

  test("pack-refs 与 gc 整理主分支引用时放行，主分支提交保持不变", () => {
    const repo = setup();
    const head = git(repo.root, "rev-parse", "refs/heads/main");
    const looseMain = join(repo.root, ".git/refs/heads/main");
    assert.ok(existsSync(looseMain), "夹具里主分支起初是松散引用");
    const packed = sh(repo.root, "git", ["pack-refs", "--all"], repo.env);
    assert.equal(packed.status, 0, packed.stderr);
    assert.doesNotMatch(packed.stderr, /拒绝直接更新/);
    assert.equal(existsSync(looseMain), false, "两个阶段都放行，松散副本被清掉");
    assert.match(readFileSync(join(repo.root, ".git/packed-refs"), "utf8"), new RegExp(`^${head} refs/heads/main$`, "m"));
    assert.equal(git(repo.root, "rev-parse", "refs/heads/main"), head);

    // gc 内部也会整理引用：先让主分支再成为松散引用，确认 gc 不再被钩子拦下。
    git(repo.root, "checkout", "-q", "-b", "task/gc");
    write(repo.root, "gc.txt", "gc\n");
    git(repo.root, "add", "-A");
    git(repo.root, "commit", "-q", "-m", BASIC);
    git(repo.root, "checkout", "-q", "main");
    assert.equal(sh(repo.root, "git", ["update-ref", "refs/heads/main", git(repo.root, "rev-parse", "task/gc")], { ...repo.env, HARNESS_MAIN_BYPASS: "1" }).status, 0);
    const moved = git(repo.root, "rev-parse", "refs/heads/main");
    const gc = sh(repo.root, "git", ["gc", "-q"], repo.env);
    assert.equal(gc.status, 0, gc.stderr);
    assert.doesNotMatch(gc.stderr, /拒绝直接更新|aborted by hook/);
    assert.equal(git(repo.root, "rev-parse", "refs/heads/main"), moved);
  });

  test("不带旧值删除主分支被拒绝，删除再重建不能绕过合并令牌", () => {
    const repo = setup();
    const original = git(repo.root, "rev-parse", "refs/heads/main");
    git(repo.root, "checkout", "-q", "-b", "task/evil");
    write(repo.root, "evil.txt", "evil\n");
    git(repo.root, "add", "-A");
    git(repo.root, "commit", "-q", "-m", BASIC);
    const evil = git(repo.root, "rev-parse", "task/evil");
    git(repo.root, "checkout", "-q", "--detach");
    const mainNow = () => sh(repo.root, "git", ["rev-parse", "--verify", "--quiet", "refs/heads/main"], repo.env).stdout.trim();
    const attempt = (label, cwd, args, input) => {
      const refused = sh(cwd, "git", args, repo.env, input);
      assert.notEqual(refused.status, 0, `${label} 应被拒绝`);
      assert.match(refused.stderr, /只允许由 harness merge 更新/, label);
      assert.equal(mainNow(), original, `${label} 不能删掉主分支`);
      const recreated = sh(repo.root, "git", ["update-ref", "refs/heads/main", evil], repo.env);
      assert.notEqual(recreated.status, 0, `${label} 之后不能把主分支改到未经合并的提交`);
      assert.equal(mainNow(), original);
    };

    // 钩子对这些删除收到的是全零旧值、全零新值，要按引用当前值判断。
    attempt("松散引用 update-ref -d", repo.root, ["update-ref", "-d", "refs/heads/main"]);
    attempt("update-ref --stdin delete", repo.root, ["update-ref", "--stdin"], "delete refs/heads/main\n");
    const linked = join(repo.root, "..", "linked-delete");
    git(repo.root, "worktree", "add", "-q", "-b", "task/linked", linked, "main");
    git(linked, "checkout", "-q", "--detach");
    attempt("Linked Worktree 里 branch -D main", linked, ["branch", "-D", "main"]);
    assert.equal(sh(repo.root, "git", ["pack-refs", "--all"], repo.env).status, 0);
    assert.equal(existsSync(join(repo.root, ".git/refs/heads/main")), false);
    attempt("已打包后 update-ref -d", repo.root, ["update-ref", "-d", "refs/heads/main"]);

    // 应急开关仍可放行删除；主分支不存在时删除它没有可保护的内容。
    const bypass = { ...repo.env, HARNESS_MAIN_BYPASS: "1" };
    assert.equal(sh(repo.root, "git", ["update-ref", "-d", "refs/heads/main"], bypass).status, 0);
    assert.equal(mainNow(), "");
    assert.equal(sh(repo.root, "git", ["update-ref", "-d", "refs/heads/main"], repo.env).status, 0, "删除不存在的主分支不拦");
    assert.equal(sh(repo.root, "git", ["update-ref", "refs/heads/main", original], bypass).status, 0);
  });

  test("目标不变的维护放行不能被用来回退、删除或重写主分支", () => {
    const repo = setup();
    const first = git(repo.root, "rev-parse", "refs/heads/main");
    git(repo.root, "checkout", "-q", "-b", "task/c");
    write(repo.root, "c.txt", "c\n");
    git(repo.root, "add", "-A");
    git(repo.root, "commit", "-q", "-m", BASIC);
    git(repo.root, "checkout", "-q", "main");
    const bypass = { ...repo.env, HARNESS_MAIN_BYPASS: "1" };
    assert.equal(sh(repo.root, "git", ["update-ref", "refs/heads/main", git(repo.root, "rev-parse", "task/c")], bypass).status, 0);
    const second = git(repo.root, "rev-parse", "refs/heads/main");

    // 重写成同一个提交：没有变化，放行。
    const same = sh(repo.root, "git", ["update-ref", "refs/heads/main", second], repo.env);
    assert.equal(same.status, 0, same.stderr);

    // 松散引用时回退或带旧值删除：仍要拒绝。
    for (const args of [["update-ref", "-d", "refs/heads/main", second], ["update-ref", "refs/heads/main", first], ["update-ref", "refs/heads/main", first, second]]) {
      const refused = sh(repo.root, "git", args, repo.env);
      assert.notEqual(refused.status, 0, args.join(" "));
      assert.match(refused.stderr, /只允许由 harness merge 更新/);
      assert.equal(git(repo.root, "rev-parse", "refs/heads/main"), second, `${args.join(" ")} 不能改动主分支`);
    }

    // 主分支已打包、没有松散副本时回退或带旧值删除：同样拒绝，打包状态不能成为绕过入口。
    assert.equal(sh(repo.root, "git", ["pack-refs", "--all"], repo.env).status, 0);
    assert.equal(existsSync(join(repo.root, ".git/refs/heads/main")), false);
    for (const args of [["update-ref", "refs/heads/main", first], ["update-ref", "-d", "refs/heads/main", second]]) {
      const refused = sh(repo.root, "git", args, repo.env);
      assert.notEqual(refused.status, 0, `已打包后 ${args.join(" ")}`);
      assert.match(refused.stderr, /只允许由 harness merge 更新/);
      assert.equal(git(repo.root, "rev-parse", "refs/heads/main"), second, `已打包后 ${args.join(" ")} 不能改动主分支`);
    }

    // 打包条目与松散副本同时指向同一提交时，删除的钩子输入与 pack-refs 清理松散副本相同，必须仍被拒绝。
    write(repo.root, ".git/refs/heads/main", `${second}\n`);
    assert.match(readFileSync(join(repo.root, ".git/packed-refs"), "utf8"), new RegExp(`^${second} refs/heads/main$`, "m"));
    const both = sh(repo.root, "git", ["update-ref", "-d", "refs/heads/main", second], repo.env);
    assert.notEqual(both.status, 0, both.stderr);
    assert.match(both.stderr, /只允许由 harness merge 更新/);
    assert.equal(git(repo.root, "rev-parse", "refs/heads/main"), second);

    // 同一事务里先“重写成同值”再改目标，也不能借道放行。
    const batch = sh(repo.root, "git", ["update-ref", "--stdin"], repo.env, `start\nupdate refs/heads/main ${second}\nprepare\ncommit\n`);
    assert.equal(batch.status, 0, batch.stderr);
    const smuggled = sh(repo.root, "git", ["update-ref", "--stdin"], repo.env, `update refs/heads/main ${first} ${second}\n`);
    assert.notEqual(smuggled.status, 0);
    assert.equal(git(repo.root, "rev-parse", "refs/heads/main"), second);
  });

  test("任务分支上的提交不受引用保护影响", () => {
    const repo = setup();
    git(repo.root, "checkout", "-q", "-b", "task/b");
    write(repo.root, "b.txt", "b\n");
    git(repo.root, "add", "-A");
    const result = sh(repo.root, "git", ["commit", "-q", "-m", BASIC], repo.env);
    assert.equal(result.status, 0, result.stderr);
  });
});
