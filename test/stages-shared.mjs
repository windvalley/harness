import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { APPROVE, CONFIG, PACKAGE_ROOT, commit, fakeReviewer, git, legacyStagesGrant, makeRepo, sh } from "./helpers.mjs";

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

export const POLICY = { version: 1, presets: ["secrets", "git-safety", "gate-self", "plan-first"], disabled: [], rules: [] };
export const FILE = "docs/changes/alpha/stages.json";
export const PLAN = "docs/changes/alpha/plan.md";
export const QUOTE = "可以，按方案实施全部阶段";
export const STAGE_TEXT = { s1: "- 阶段一验收\n", s2: "- 阶段二验收\n", s3: "- 阶段三验收\n" };
export const CONTRACT_TEXT = "## 目标与主要方案\n\n- 分三个阶段交付\n\n## 验收底线\n\n- 保持现有行为\n";
export const stageList = () => [
  { id: "s1", title: "基础", branch: "feat/alpha-1", acceptance: "docs/changes/alpha/s1.md" },
  { id: "s2", title: "响应", branch: "feat/alpha-2", acceptance: "docs/changes/alpha/s2.md" },
  { id: "s3", title: "降噪", branch: "feat/alpha-3", acceptance: "docs/changes/alpha/s3.md" },
];
export const STAGES = { stages: stageList().map((item) => ({ ...item, contract: "docs/changes/alpha/contract.md" })) };
/** 旧式阶段文件：没有 contract 字段。 */
export const LEGACY_STAGES = { stages: stageList() };
export const C1 = "feat/alpha-1";
export const D2 = "feat/alpha-2";
export const D3 = "feat/alpha-3";
export const SESSION = "session-stages";

export const sha = (text) => createHash("sha256").update(text).digest("hex");
export const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
export const acc = (branch) => `.harness/acceptance/${branch.replace(/[^0-9A-Za-z._-]+/g, "-")}.md`;
export const code = (lines, name = "v") => `${Array.from({ length: lines }, (_, i) => `export const ${name}${i} = ${i};`).join("\n")}\n`;

export function setup(policy = POLICY) {
  const config = { ...CONFIG, intent: { ...CONFIG.intent, plan: { maxLines: 5 } } };
  const repo = makeRepo({ project: { ".harness/config.json": config, ".harness/policy.json": policy } });
  register(repo);
  return repo;
}

/** 携带方案的第一阶段分支：方案、阶段文件、全部阶段清单与本分支清单一起提交。 */
export function carrierFiles(overrides = {}) {
  return {
    [PLAN]: "# 实施方案\n",
    [FILE]: json(STAGES),
    "docs/changes/alpha/contract.md": CONTRACT_TEXT,
    "docs/changes/alpha/s1.md": STAGE_TEXT.s1,
    "docs/changes/alpha/s2.md": STAGE_TEXT.s2,
    "docs/changes/alpha/s3.md": STAGE_TEXT.s3,
    [acc(C1)]: STAGE_TEXT.s1,
    "src/alpha1.js": code(2, "a"),
    ...overrides,
  };
}

/** 后续阶段分支：照搬阶段清单作为本分支清单，加上超过阈值的代码。 */
export function stageFiles(branch, text, name) {
  return { [acc(branch)]: text, "docs/changes/alpha/contract.md": CONTRACT_TEXT, [`src/${name}.js`]: code(10, name) };
}

export const approveStages = (repo, branch, ...extra) => repo.cli("approve", "--branch", branch, "--yes", "--note", QUOTE, "--stages", FILE, ...extra);
export const derive = (repo, branch, stage, ...extra) => repo.cli("approve", "--branch", branch, "--yes", "--from-stages", FILE, "--stage", stage, ...extra);

export function landed(repo, branch) {
  fakeReviewer(repo, APPROVE);
  for (const step of ["verify", "review"]) {
    const result = repo.cli(step, "--branch", branch);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
  const merged = repo.cli("merge", "--branch", branch);
  assert.equal(merged.status, 0, merged.stdout + merged.stderr);
  return merged;
}

export function grantFiles(repo) {
  const dir = join(repo.env.HARNESS_DATA_DIR, "plan-stages");
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => join(dir, name)) : [];
}

export function ledger(repo) {
  const file = join(repo.env.HARNESS_DATA_DIR, "ledger.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}

export const status = (repo, branch) => repo.cli("status", "--branch", branch).stdout;
export const approvedLine = /\[ok\] plan: 已有实施授权/;
export const stageConfirmation = (stages, against = STAGES.stages) => sha(JSON.stringify({
  stagesHash: sha(json({ stages })),
  stage: "s1",
  topLevelContract: { path: "docs/changes/alpha/contract.md", hash: sha(CONTRACT_TEXT) },
  stages: stages.map((item, index) => ({
    id: item.id,
    acceptance: item.acceptance,
    acceptanceHash: sha(STAGE_TEXT[item.id]),
    contract: item.contract ?? null,
    contractHash: item.contract ? sha(against[index].contractText ?? CONTRACT_TEXT) : null,
  })),
}));

/** 评审读取验收清单时标记的来源：approved 表示任务分支清单有有效授权。 */
export function reviewSource(repo, branch) {
  const script = `
    const { readAcceptance } = await import(process.argv[1]);
    const { loadGateProject, mainBranch } = await import(process.argv[2]);
    const project = loadGateProject(process.argv[3], { branch: process.argv[4] });
    console.log(readAcceptance({ project, root: project.root, branch: process.argv[4], mainRef: mainBranch(project) }).source);
  `;
  const args = [pathToFileURL(join(PACKAGE_ROOT, "src/review/review.mjs")).href, pathToFileURL(join(PACKAGE_ROOT, "src/lib/config.mjs")).href, repo.root, branch];
  const result = sh(repo.root, process.execPath, ["--input-type=module", "-e", script, ...args], repo.env);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

export function hook(repo, args, payload) {
  return sh(repo.root, join(repo.root, ".harness/bin/harness"), ["hook", "--client", "claude", ...args], repo.env, JSON.stringify(payload));
}

/** 会话经手某个分支：和 Agent 一样经实时拦截运行一条推进交付的命令。 */
export function touch(repo, branch, session = SESSION) {
  const result = hook(repo, [], { session_id: session, cwd: repo.root, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: `.harness/bin/harness verify --branch ${branch}` } });
  assert.equal(result.status, 0, result.stderr);
}

export function stop(repo, session = SESSION) {
  const result = hook(repo, ["--event", "stop"], { session_id: session, cwd: repo.root, hook_event_name: "Stop", stop_hook_active: false, transcript_path: null });
  assert.equal(result.status, 0, result.stderr);
  const text = result.stdout.trim();
  return text ? JSON.parse(text) : null;
}

/** 旧式方案级授权（阶段不带契约）并合入第一阶段，用于验证旧语义仍绑定阶段清单。 */
export function legacyCarrier() {
  const repo = setup();
  repo.branch(C1, carrierFiles({ [FILE]: json(LEGACY_STAGES) }));
  const granted = legacyStagesGrant(repo, C1, FILE);
  assert.equal(granted.status, 0, granted.stderr);
  landed(repo, C1);
  return repo;
}

/** 第一阶段授权并合入，返回仓库，供后续阶段的用例使用。 */
export function carrierLanded() {
  const repo = setup();
  repo.branch(C1, carrierFiles());
  const approved = approveStages(repo, C1);
  assert.equal(approved.status, 0, approved.stderr);
  landed(repo, C1);
  return repo;
}
