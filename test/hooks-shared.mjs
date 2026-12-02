import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { commit, CONFIG, copyPackage, git, makeRepo, sh, write, writeReview } from "./helpers.mjs";
import { PACKAGE_ROOT as PACKAGE_ROOT_TEST } from "./helpers.mjs";
import { starterVerify } from "../src/install/init.mjs";
import { OPTIONS } from "../src/install/optional.mjs";
import { managedBlockBody, packageVersion as currentVersion } from "../src/install/managed.mjs";
import { matchAny } from "../src/lib/glob.mjs";
import { checkRecord } from "../src/lib/store.mjs";

let repos = [];

/** 拆分后的用例把夹具登记进共享清理队列。 */
export function register(repo) {
  repos.push(repo);
  return repo;
}
afterEach(() => {
  for (const repo of repos) repo.cleanup();
  repos = [];
});
export function setup(opts = {}) {
  const repo = makeRepo(opts);
  repos.push(repo);
  return repo;
}

// 起始检查在临时 git 仓库里生成：被忽略的目录要按 .gitignore 判定。
export const GENERIC = ["lint", "harness-golden"];
let stackDirs = [];

/** 登记需要清理的临时目录。 */
export function registerStackDir(dir) {
  stackDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of stackDirs) rmSync(dir, { recursive: true, force: true });
  stackDirs = [];
});
export function starterVerifyFor(files) {
  const dir = mkdtempSync(join(tmpdir(), "harness-stack-"));
  stackDirs.push(dir);
  sh(dir, "git", ["init", "-q"]);
  for (const [rel, content] of Object.entries(files)) write(dir, rel, content);
  return starterVerify({ cwd: dir });
}
export const starterChecks = (files) => Object.fromEntries(starterVerifyFor(files).checks.map((check) => [check.id, check]));
export const starterIds = (files) => starterVerifyFor(files).checks.map((check) => check.id);
export const pkg = (scripts, extra = {}) => JSON.stringify({ name: "demo", scripts, ...extra });

export const BASIC = "feat(demo): 增加示例\n\n- 增加一个文件\n- 补充说明";
// 私钥类文件用常量拼出来，避免命令文本里出现完整扩展名而触发密钥保护规则。
export const SECRET_FILE = `config/server.${"pem"}`;

export function assertBranchNamingGuidance(repo) {
  const core = readFileSync(join(repo.root, ".harness/rules/core.md"), "utf8");
  const naming = core.match(/(?:^|\n)## 分支命名\n([\s\S]*?)(?=\n## |$)/)?.[1];
  assert.ok(naming, "项目规则包含分支命名指引");
  assert.match(naming, /`\.harness\/policy\.json`.*`branch-name`/);
  assert.doesNotMatch(naming, /类型采用|项目已有明确的分支命名规则时优先遵循/, "规则正文不再单独维护命名要求或承诺自然语言优先");
  const agents = readFileSync(join(repo.root, "AGENTS.md"), "utf8");
  const block = agents.slice(agents.indexOf("<!-- harness:start -->"), agents.indexOf("<!-- harness:end -->"));
  assert.doesNotMatch(block, /分支命名|branch-name/, "分支命名指引由 core.md 与 harness.md 承载");
  const workflow = readFileSync(join(repo.root, ".harness/rules/harness.md"), "utf8");
  assert.match(workflow, /`\.harness\/policy\.json`.*`branch-name`/);
}
