import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { reusableChecks } from "../src/verify/verify.mjs";
describe("证据复用判定", () => {
  const plan = [
    { id: "frontend", when: ["frontend/**"] },
    { id: "go", when: ["internal/**"] },
  ];
  const previous = {
    status: "passed",
    checks: [
      { id: "frontend", exit: 0 },
      { id: "go", exit: 0 },
    ],
  };

  test("主分支改动与检查范围无交集时两项都复用", () => {
    const { reuse, rerun } = reusableChecks({ previous, plan, mainDelta: ["docs/a.md"] });
    assert.equal(reuse.size, 2);
    assert.deepEqual(rerun, []);
  });

  test("主分支改到某检查的范围时只重跑那一项", () => {
    const { reuse, rerun } = reusableChecks({ previous, plan, mainDelta: ["frontend/src/a.vue"] });
    assert.deepEqual([...reuse.keys()], ["go"]);
    assert.deepEqual(rerun, ["frontend"]);
  });

  test("检查定义或命令与上次不同时重跑，不按 ID 复用", () => {
    const current = [
      { id: "frontend", when: ["frontend/**"], def: "v2" },
      { id: "go", when: ["internal/**"], cmd: ["go", "test", "./b"], def: "g1" },
    ];
    const prior = {
      status: "passed",
      checks: [
        { id: "frontend", exit: 0, def: "v1" },
        { id: "go", exit: 0, cmd: "go test ./a", def: "g1" },
      ],
    };
    const { reuse, rerun } = reusableChecks({ previous: prior, plan: current, mainDelta: [] });
    assert.equal(reuse.size, 0);
    assert.deepEqual(rerun, ["frontend", "go"]);
  });

  test("没有历史证据或状态非通过时全部重跑", () => {
    assert.equal(reusableChecks({ previous: null, plan, mainDelta: [] }).rerun.length, 2);
    assert.equal(reusableChecks({ previous: { ...previous, status: "failed" }, plan, mainDelta: [] }).rerun.length, 2);
  });
});
