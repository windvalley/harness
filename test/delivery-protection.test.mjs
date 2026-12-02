import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { git, sh } from "./helpers.mjs";
import { GITHUB, setup, task } from "./delivery-shared.mjs";
describe("主分支保护的提示", () => {
  test("远程交付下直接写主分支被拒时，提示改用 submit 与 sync", () => {
    const repo = setup({ delivery: GITHUB });
    const target = repo.branch("task/a", { "src/a.js": "a\n" });
    const refused = sh(repo.root, "git", ["update-ref", "refs/heads/main", target], repo.env);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /远程交付/);
    assert.match(refused.stderr, /harness submit --branch <任务分支>/);
    assert.match(refused.stderr, /harness sync/);
  });

  test("本地交付下直接写主分支被拒时，提示用 merge", () => {
    const repo = setup();
    const target = repo.branch("task/a", { "src/a.js": "a\n" });
    const refused = sh(repo.root, "git", ["update-ref", "refs/heads/main", target], repo.env);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /只允许由 harness merge 更新/);
    assert.match(refused.stderr, /harness merge --branch <任务分支>/);
    assert.equal(refused.stderr.includes("harness submit"), false, refused.stderr);
  });

  test("已接入远程交付的项目再运行 init，下一步写 submit 而不是 merge", () => {
    const repo = setup({ delivery: GITHUB });
    const result = repo.rawCli("init");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /交付方式: 远程交付（github，远程 origin）/);
    assert.match(result.stdout, /harness verify \/ review \/ submit --branch/);
    assert.equal(/verify \/ review \/ merge/.test(result.stdout), false, result.stdout);
  });
});
