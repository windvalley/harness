import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { planChecks, verifyConfigProblems } from "../src/verify/verify.mjs";
describe("检查计划", () => {
  const project = {
    verify: {
      docOnly: { match: ["docs/**"], exclude: [] },
      checks: [
        { id: "always", tier: "gate", when: ["**"], cmd: ["node", "-e", "process.exit(0)"] },
        { id: "files", tier: "gate", when: ["src/**"], cmd: ["node", "-e", "process.exit(0)", "files"] },
        { id: "manual", tier: "extended", when: ["src/**"], reason: "需人工" },
        { id: "hint", tier: "advisory", when: ["src/**"], hint: "建议" },
      ],
      fullSuiteTriggers: { paths: [] },
    },
  };

  test("只改文档时走轻量路径", () => {
    const result = planChecks({ project, cwd: "/tmp", changed: ["docs/a.md"], exists: () => true });
    assert.equal(result.docOnly, true);
    assert.deepEqual(result.plan.map((item) => item.id), ["always"]);
  });

  test("extended 进未执行项，advisory 只提示不进未执行", () => {
    const result = planChecks({ project, cwd: "/tmp", changed: ["src/a.js"], exists: () => true });
    assert.deepEqual(result.notExecuted.map((item) => item.id), ["manual"]);
    assert.deepEqual(result.advisory.map((item) => item.id), ["hint"]);
  });

  test("删除的文件不进入选择器输入但保留触发", () => {
    const withSelector = {
      verify: {
        docOnly: { match: [], exclude: [] },
        checks: [{ id: "go", tier: "gate", when: ["src/**"], selector: "go-packages", cmd: ["true"], sharedPrefixes: [] }],
        fullSuiteTriggers: { paths: [] },
      },
    };
    // 纯删除：选择器拿不到可分析的路径，但触发仍然成立，交给选择器返回 none。
    const deletedOnly = planChecks({ project: withSelector, cwd: "/tmp", changed: ["src/gone.js"], exists: () => false });
    assert.equal(deletedOnly.plan.length, 0);
    // 混合变更：存在的文件驱动选择器，删除的路径不参与。
    const mixed = planChecks({ project, cwd: "/tmp", changed: ["src/kept.js", "src/gone.js"], exists: (p) => p === "src/kept.js" });
    assert.ok(mixed.plan.some((item) => item.id === "files"));
  });

  describe("必验覆盖按最终计划判定", () => {
    const goProject = ({ when = ["**/*.go", "go.mod", "go.sum"], triggers = [], required = { match: ["**/*.go", "go.mod", "go.sum"], exclude: [] }, extra = [] } = {}) => ({
      verify: {
        docOnly: { match: [], exclude: [] },
        checks: [{ id: "go", tier: "gate", when, selector: "go-packages", sharedPrefixes: [] }, ...extra],
        fullSuiteTriggers: { paths: triggers },
        requiredPaths: required,
      },
    });
    const planOf = (project, changed, exists = () => true) => planChecks({ project, cwd: "/tmp", changed, exists });

    test("只改 go.mod 或 go.sum 时扩大为全量 go test，必验路径算已覆盖", () => {
      for (const file of ["go.mod", "go.sum", "svc/go.mod"]) {
        const result = planOf(goProject({ when: ["**/*.go", "**/go.mod", "go.mod", "go.sum"] }), [file]);
        assert.deepEqual(result.plan.map((item) => item.cmd.join(" ")), ["go test -count=1 ./..."], file);
        assert.deepEqual(result.requiredUncovered, [], file);
      }
    });

    test("模块文件不在检查的 when 范围内时不被选中，必验路径报未覆盖", () => {
      const result = planOf(goProject({ when: ["**/*.go"] }), ["go.mod"]);
      assert.deepEqual(result.plan, []);
      assert.deepEqual(result.requiredUncovered, ["go.mod"]);
    });

    test("选择器没选出任何包时，全量触发条件仍然生效", () => {
      const project = goProject({ when: ["src/**", "conf/**"], triggers: ["conf/**"], required: { match: ["conf/**"], exclude: [] } });
      const result = planOf(project, ["conf/app.yaml", "src/gone.go"], (path) => path === "conf/app.yaml");
      assert.deepEqual(result.plan.map((item) => item.cmd.join(" ")), ["go test -count=1 ./..."]);
      assert.deepEqual(result.requiredUncovered, []);
    });

    test("纯删除源码、选择器返回空时，必验路径报未覆盖而不是通过", () => {
      const result = planOf(goProject({ when: ["src/**"], required: { match: ["src/**"], exclude: [] } }), ["src/gone.go"], () => false);
      assert.deepEqual(result.plan, []);
      assert.deepEqual(result.requiredUncovered, ["src/gone.go"]);
    });

    test("被 make test 取代的 go test 不算覆盖，去重合并掉的同命令检查算同一次执行", () => {
      const make = { id: "all", tier: "gate", when: ["Makefile"], cmd: ["make", "test"] };
      const replaced = planOf(goProject({ when: ["**/*.go"], required: { match: ["**/*.go"], exclude: [] }, extra: [make] }), ["Makefile", "a/b.go"]);
      assert.deepEqual(replaced.plan.map((item) => item.id), ["all"]);
      assert.deepEqual(replaced.requiredUncovered, ["a/b.go"]);

      const twin = { id: "twin", tier: "gate", when: ["docs/**"], cmd: ["npm", "test"] };
      const first = { id: "first", tier: "gate", when: ["src/**"], cmd: ["npm", "test"] };
      const merged = planOf(
        { verify: { docOnly: { match: [], exclude: [] }, checks: [first, twin], fullSuiteTriggers: { paths: [] }, requiredPaths: { match: ["docs/**", "src/**"], exclude: [] } } },
        ["docs/a.md", "src/a.js"],
      );
      assert.equal(merged.plan.length, 1);
      assert.deepEqual(merged.requiredUncovered, []);
    });
  });

  test("配置错误的 gate 检查被选中时进 invalid，不再静默跳过；没选中、不自动执行的检查不受影响", () => {
    const configured = {
      verify: {
        docOnly: { match: [], exclude: [] },
        checks: [
          { id: "no-cmd", tier: "gate", when: ["src/**"] },
          { id: "string-cmd", tier: "gate", when: ["src/**"], cmd: "npm test" },
          { id: "empty-cmd", when: ["src/**"], cmd: [] },
          { id: "vitest", tier: "gate", when: ["src/**"], selector: "vitest", testRoot: "src" },
          { id: "unknown", tier: "gate", when: ["src/**"], selector: "jest", cmd: ["npx", "jest"] },
          { id: "go", tier: "gate", when: ["src/**"], selector: "go-packages", sharedPrefixes: [] },
          { id: "manual", tier: "extended", when: ["src/**"], reason: "需人工" },
          { id: "hint", tier: "advisory", when: ["src/**"], hint: "建议" },
          { id: "elsewhere", tier: "gate", when: ["web/**"] },
        ],
        fullSuiteTriggers: { paths: [] },
      },
    };
    const result = planChecks({ project: configured, cwd: "/tmp", changed: ["src/a.js"], exists: () => true });
    assert.deepEqual(result.invalid.map((item) => item.id), ["no-cmd", "string-cmd", "empty-cmd", "vitest", "unknown"]);
    assert.match(result.invalid.find((item) => item.id === "string-cmd").reason, /参数数组/);
    const vitest = result.invalid.find((item) => item.id === "vitest");
    assert.match(vitest.reason, /selector vitest 已移除/);
    assert.match(vitest.fix, /--changed/);
    assert.match(result.invalid.find((item) => item.id === "unknown").reason, /不认识的 selector "jest"/);
    assert.ok(result.invalid.every((item) => item.def && item.fix), "每项都带检查指纹与改法");
    assert.deepEqual(result.plan.map((item) => item.id), [], "go-packages 不需要 cmd，这里没有 Go 包可测");
    assert.deepEqual(result.notExecuted.map((item) => item.id), ["manual"]);
    assert.deepEqual(result.advisory.map((item) => item.id), ["hint"]);
    assert.deepEqual(verifyConfigProblems(configured.verify).map((item) => item.id), ["no-cmd", "string-cmd", "empty-cmd", "vitest", "unknown", "elsewhere"]);
  });
});
