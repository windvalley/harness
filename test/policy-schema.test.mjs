import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { resolvePolicy } from "../src/policy/resolve.mjs";
import { policyProblems } from "../src/policy/schema.mjs";

describe("规则配置的加载期校验", () => {
  test("kind 拼错、字段名拼错与坏正则都被报出来，不会静默失效", () => {
    const broken = resolvePolicy({
      presets: [],
      rules: [
        { id: "typo-kind", kind: "write-protec", paths: ["src/**"], reason: "x", fix: "y" },
        { id: "typo-field", kind: "write-protect", path: ["src/**"], reason: "x", fix: "y" },
        { id: "bad-when", kind: "shell-forbid", patterns: ["git stash"], when: "on-main-branch", reason: "x", fix: "y" },
        { id: "bad-regex", kind: "shell-forbid", patterns: ["git (stash"], reason: "x", fix: "y" },
      ],
    });
    const problems = policyProblems(broken);
    assert.ok(problems.some((item) => /typo-kind.*未知的 kind/.test(item)), problems.join("\n"));
    assert.ok(problems.some((item) => /typo-field.*不认识字段 path/.test(item)), problems.join("\n"));
    assert.ok(problems.some((item) => /bad-when.*when/.test(item)), problems.join("\n"));
    assert.ok(problems.some((item) => /bad-regex.*正则无法编译/.test(item)), problems.join("\n"));
  });

  test("内置预设本身没有配置问题", () => {
    for (const id of ["secrets", "git-safety", "gate-self", "main-worktree", "plan-first"]) {
      const preset = resolvePolicy({ presets: [id], rules: [] });
      assert.deepEqual(policyProblems(preset), [], id);
    }
  });

  test("项目规则覆盖同 id 的预设规则时不算重复", () => {
    const resolved = resolvePolicy({
      presets: ["git-safety"],
      rules: [{ id: "git-stash", kind: "shell-forbid", patterns: ["git stash list"], reason: "x", fix: "y" }],
    });
    assert.deepEqual(policyProblems(resolved), []);
    assert.equal(resolved.rules.filter((rule) => rule.id === "git-stash").length, 1);
  });
});
