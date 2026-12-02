import { describe, test } from "node:test";
import { pkg, setup } from "./hooks-shared.mjs";
import { copyPackage, sh, write } from "./helpers.mjs";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { packageVersion as currentVersion } from "../src/install/managed.mjs";
describe("版本管理", () => {
  test("versions 列出已安装版本，prune 保留指定版本", (t) => {
    const repo = setup();
    const store = repo.env.HARNESS_STORE;
    const older = "0.0.9";
    const pkg = copyPackage();
    t.after(() => rmSync(pkg, { recursive: true, force: true }));
    const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
    write(pkg, "package.json", JSON.stringify({ ...manifest, version: older }));
    const publish = sh(repo.root, process.execPath, [join(pkg, "bin/harness.mjs"), "publish"], repo.env);
    assert.equal(publish.status, 0, publish.stderr);
    const listed = repo.cli("versions");
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, new RegExp(currentVersion().replaceAll(".", "\\.")));
    assert.match(listed.stdout, /0\.0\.9/);

    const dry = repo.cli("prune", "--dry-run");
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /0\.0\.9/);
    assert.ok(existsSync(join(store, older)));
    assert.equal(repo.cli("prune").status, 0);
    assert.equal(existsSync(join(store, older)), false);
    assert.ok(existsSync(join(store, currentVersion())));
  });
});
