import { describe, test } from "node:test";
import { setup } from "./hooks-shared.mjs";
import { write } from "./helpers.mjs";
import { readFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { OPTIONS } from "../src/install/optional.mjs";
describe("升级时列出尚未配置的可选项", () => {
  test("缺哪项列哪项，并区分只记录与会拦截，不改任何配置文件", () => {
    const repo = setup();
    const before = ["config.json", "verify.json"].map((name) => readFileSync(join(repo.root, ".harness", name), "utf8"));
    const result = repo.cli("upgrade");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /尚未配置的可选项/);
    assert.match(result.stdout, /risk.*observe.*只记录/s);
    assert.match(result.stdout, /testFirst.*observe/s);
    assert.match(result.stdout, /coverage.*observe/s);
    assert.match(result.stdout, /requiredPaths.*直接拦截/s);
    assert.match(result.stdout, /delivery\.push.*仅本地交付.*推送权限/s);
    assert.match(result.stdout, /worktree\.autoClean.*默认 false.*合并后义务完成/s);
    const after = ["config.json", "verify.json"].map((name) => readFileSync(join(repo.root, ".harness", name), "utf8"));
    assert.deepEqual(after, before);
  });

  test("已配置的项不再列出，全部配置时不输出这一段", () => {
    const repo = setup();
    const config = JSON.parse(readFileSync(join(repo.root, ".harness/config.json"), "utf8"));
    const verify = JSON.parse(readFileSync(join(repo.root, ".harness/verify.json"), "utf8"));
    write(repo.root, ".harness/config.json", `${JSON.stringify({ ...config, risk: { mode: "observe", paths: [], deps: [] } })}\n`);
    write(repo.root, ".harness/verify.json", `${JSON.stringify({ ...verify, testFirst: {}, coverage: {} })}\n`);
    const partial = repo.cli("upgrade");
    assert.equal(partial.status, 0, partial.stderr);
    assert.match(partial.stdout, /requiredPaths/);
    assert.match(partial.stdout, /delivery\.push/);
    assert.match(partial.stdout, /worktree\.autoClean/);
    assert.doesNotMatch(partial.stdout, /risk[^\n]*observe/);
    assert.doesNotMatch(partial.stdout, /testFirst/);
    assert.doesNotMatch(partial.stdout, /coverage/);

    write(repo.root, ".harness/verify.json", `${JSON.stringify({ ...verify, testFirst: {}, coverage: {}, requiredPaths: { match: ["src/**"] } })}\n`);
    const nearly = repo.cli("upgrade");
    assert.equal(nearly.status, 0, nearly.stderr);
    assert.doesNotMatch(nearly.stdout, /requiredPaths/);
    assert.match(nearly.stdout, /delivery\.push/);

    write(repo.root, ".harness/config.json", `${JSON.stringify({ ...config, risk: { mode: "observe", paths: [], deps: [] }, delivery: { ...config.delivery, push: false }, worktree: { ...config.worktree, autoClean: false } })}\n`);
    const full = repo.cli("upgrade");
    assert.equal(full.status, 0, full.stderr);
    assert.doesNotMatch(full.stdout, /尚未配置的可选项/);
  });

  test("远程交付下不提示 delivery.push，它在那里是配置错误", () => {
    const repo = setup();
    const config = JSON.parse(readFileSync(join(repo.root, ".harness/config.json"), "utf8"));
    write(repo.root, ".harness/config.json", `${JSON.stringify({ ...config, delivery: { mode: "remote", provider: "github" } })}\n`);
    const result = repo.cli("upgrade");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /尚未配置的可选项/);
    assert.doesNotMatch(result.stdout, /delivery\.push/);
  });

  test("登记表的每一项都出现在参考手册“升级”一节的提示说明里", () => {
    const reference = readFileSync(new URL("../docs/reference.md", import.meta.url), "utf8");
    const line = reference.split("\n").find((text) => text.startsWith("`upgrade` 结束时列出"));
    assert.ok(line, "docs/reference.md 里找不到 upgrade 结束时的提示说明");
    for (const option of OPTIONS) assert.ok(line.includes(`\`${option.path}\``), `${option.path} 没有出现在 upgrade 的提示说明里`);
  });
});
