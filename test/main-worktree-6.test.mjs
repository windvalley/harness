import { describe, test } from "node:test";
import { bashCall, claudeHook, register, setup, writeCall } from "./main-worktree-shared.mjs";
import { git, makeRepo, sh, write } from "./helpers.mjs";
import { realpathSync } from "node:fs";
import { strict as assert } from "node:assert";
import { join } from "node:path";
describe("主 Worktree 只用来合并", () => {
  test("写入目标无法静态确定时：停在主 Worktree 按最严格处理，Linked Worktree 里放行", () => {
    const { repo, root, linked } = setup();
    const refused = claudeHook(repo, bashCall(root, 'echo x > "$OUT"'));
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /main-worktree-edit/);
    assert.equal(claudeHook(repo, bashCall(linked, 'echo x > "$OUT"')).status, 0);
    assert.equal(claudeHook(repo, bashCall(linked, 'cd "$X" && echo x > a.txt')).status, 2, "目录不确定时按最严格");
  });
  test("Codex 的 exec_command 走同一套判定", () => {
    const { repo, root, linked } = setup();
    const codex = (cwd, cmd) =>
      sh(repo.root, join(repo.root, ".harness/bin/harness"), ["hook", "--client", "codex"], repo.env, JSON.stringify({ tool_name: "exec_command", tool_input: { cmd }, cwd }));
    const script = (target) => `python3 - <<'PY'\nopen('${target}', 'w').write('x')\nPY`;
    assert.match(codex(root, script("README.md")).stdout, /main-worktree-edit/);
    assert.match(codex(linked, script(join(root, "README.md"))).stdout, /main-worktree-edit/);
    assert.equal(codex(linked, script("README.md")).stdout.trim(), "", "写自己的 Worktree 放行");
  });
  test("两个 Shell 钩子都识别紧贴参数的重定向，且 git -C 不改变重定向落点", () => {
    const { repo, root, linked } = setup();
    const checklist = ".harness/acceptance/>alert-center-polish.md";
    const hooks = [
      (cwd, command) => claudeHook(repo, bashCall(cwd, command)).stderr,
      (cwd, cmd) => sh(root, join(root, ".harness/bin/harness"), ["hook", "--client", "codex"], repo.env,
        JSON.stringify({ tool_name: "exec_command", tool_input: { cmd }, cwd })).stdout,
    ];
    const deny = [
      [root, `git log --oneline -- ${checklist}`],
      [root, "git show main:.harness/acceptance/>stray.md"],
      [root, `git -C "${linked}" show main:.harness/acceptance/>stray.md`],
      [root, `git -C "${linked}" show main:README.md>"local notes.txt"`],
      [root, `cd "${root}/src" && git -C "${linked}" show main:README.md>>notes.txt`],
      [root, "printf '%s' 'x'2>notes.txt"],
      [root, "echo x&>notes.txt"],
      [root, "echo x&>>notes.txt"],
      [root, "echo x>|notes.txt"],
      [root, "echo x >&notes.txt"],
      [root, "cat<>notes.txt"],
    ];
    const allow = [
      [root, `git log --oneline -- '${checklist}'`],
      [root, "git show 'main:.harness/acceptance/>stray.md'"],
      [root, 'git show main:.harness/acceptance/">"stray.md'],
      [root, "git show main:.harness/acceptance/\\>stray.md"],
      [root, "git show main:README.md 2>&1 >/dev/null"],
      [root, 'echo x >&"2" 3>&-'],
      [root, "cat<README.md"],
      [root, "cat <<'EOF'\na>notes.txt\nEOF"],
      [root, "git status # > notes.txt"],
      [linked, `git -C "${root}" show main:README.md>notes.txt`],
    ];
    for (const hook of hooks) {
      for (const [cwd, command] of deny) assert.match(hook(cwd, command), /main-worktree-edit/, command);
      for (const [cwd, command] of allow) assert.equal(hook(cwd, command).trim(), "", command);
    }
  });
  test("未启用 main-worktree 时 Shell 写入照常放行；自定义 write-protect 不带 includeShell 仍只管写文件工具", () => {
    const repo = makeRepo({
      project: {
        ".harness/policy.json": {
          version: 1,
          presets: ["secrets", "git-safety", "gate-self"],
          disabled: [],
          rules: [{ id: "no-docs-edit", kind: "write-protect", paths: ["docs/**"], reason: "文档只读", fix: "换个位置" }],
        },
      },
    });
    register(repo);
    const root = realpathSync(repo.root);
    const fine = [
      "echo x > README.md",
      "echo x > docs/a.md",
      "sed -i 's/a/b/' README.md",
      "cp a.txt b.txt && mv b.txt c.txt && touch d.txt && rm d.txt",
      "python3 -c \"open('README.md','w')\"",
      `python3 - <<'PY'\nopen('README.md', 'w').write('x')\nPY`,
      'echo x > "$OUT"',
    ];
    for (const command of fine) {
      const result = claudeHook(repo, bashCall(root, command));
      assert.equal(result.status, 0, `${command}\n${result.stderr}`);
    }
    const refused = claudeHook(repo, writeCall(root, join(root, "docs/a.md")));
    assert.equal(refused.status, 2, "写文件工具仍受自定义写保护约束");
    assert.match(refused.stderr, /no-docs-edit/);
  });
});
