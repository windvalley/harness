import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { spawn } from "node:child_process";
import { acceptancePath, describeProjectSource, loadGateProject, mainBranch } from "../lib/config.mjs";
import { splitAcceptance } from "../lib/acceptance.mjs";
import { matchAny, matches } from "../lib/glob.mjs";
import {
  changedPaths,
  currentBranch,
  git,
  gitOk,
  isAncestor,
  mainWorktreeRoot,
  mergeBase,
  resolveCommit,
  repoRoot,
  run,
  showBlob,
  treeOf,
} from "../lib/git.mjs";
import { appendLedger, canonical, dataDir, readRecord, writeRecord } from "../lib/store.mjs";
import { environmentDigests } from "./environment.mjs";
import { selectGoPackages } from "./selectors/go-packages.mjs";
import { evaluateCoverage, evaluateTdd, testEvidenceChecks, testEvidenceProblems, testEvidenceScope, TDD_ID } from "./testevidence.mjs";
import { checkFingerprint, checkPhase, checkScopeDigest, POST_MERGE } from "./checks.mjs";
import { readAttestation } from "./attestation.mjs";
import { hasObligation } from "./obligation.mjs";
import { requiredEvidencePlanProblems } from "./required.mjs";
import { assertBranchRule } from "../policy/branch-name.mjs";

export { checkFingerprint } from "./checks.mjs";

export const EVIDENCE_KIND = "evidence";

function execute(cmd, args, { cwd, env, timeoutMs }) {
  return new Promise((resolvePromise) => {
    const started = performance.now();
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let timedOut = false;
    const keep = (chunk) => {
      output += chunk.toString();
      if (output.length > 200_000) output = output.slice(-200_000);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const timer = setTimeout(() => {
      timedOut = true;
      output += `\n[harness] 超时(${timeoutMs}ms),已终止\n`;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      // 命令本身不存在（例如没装 cargo）与检查失败要分开：前者是环境问题，给出安装提示更有用。
      resolvePromise({ exit: 127, outcome: "blocked", reasonCode: error.code === "ENOENT" && existsSync(cwd) ? "missing_command" : "spawn_error", durationMs: Math.round(performance.now() - started), tail: String(error.message), spawnError: error.code ?? "unknown" });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const reasonCode = timedOut ? "timeout" : signal ? "signal" : code === 0 ? "passed" : "command_failed";
      resolvePromise({
        exit: timedOut || signal ? 1 : code ?? 1,
        outcome: timedOut || signal ? "blocked" : code === 0 ? "passed" : "failed",
        reasonCode,
        ...(signal ? { signal } : {}),
        durationMs: Math.round(performance.now() - started),
        tail: output.split("\n").slice(-40).join("\n"),
      });
    });
  });
}

const digest = (value) => createHash("sha256").update(canonical(value)).digest("hex").slice(0, 16);

/** 整份检查配置的指纹：新增、删除或改动任何检查都会改变它，合并据此判断旧证据是否还代表当前的检查集。 */
export function verifyConfigDigest(project) {
  const map = project.verify ?? {};
  // testFirst 与 coverage 没配置时不进指纹，已有项目的旧证据不因升级而失效。
  const testEvidence = { ...(map.testFirst ? { testFirst: map.testFirst } : {}), ...(map.coverage ? { coverage: map.coverage } : {}) };
  return digest({ checks: map.checks ?? [], docOnly: map.docOnly ?? null, fullSuiteTriggers: map.fullSuiteTriggers ?? null, requiredPaths: map.requiredPaths ?? null, ...testEvidence, env: project.config?.env ?? {} });
}

export function postMergeAcceptanceProblem({ root, project, branch, head, base, postMerge }) {
  const rel = acceptancePath(project, branch);
  const baseText = showBlob(root, base, rel);
  const text = showBlob(root, head, rel) ?? baseText;
  const section = splitAcceptance(text).postMergeText;
  if (!section || postMerge.length > 0) return null;
  // 这条分支已经有合并后验收义务时，只有本次改动修改了这个章节才要求命中检查：
  // 合入后追加的无关提交不该因为没命中检查而被拒，义务本身由义务记录跟踪。
  const owed = hasObligation({ root, branch });
  if (owed && splitAcceptance(baseText).postMergeText === section) return null;
  return {
    id: "acceptance:post-merge",
    def: digest(text),
    reason: owed
      ? "本次改动修改了验收清单的合并后验收条目，但没有对应的 post-merge 检查"
      : "验收清单包含合并后验收条目，但本次改动没有对应的 post-merge 检查",
    fix: postMergeFix({ project, owed, rel }),
  };
}

/**
 * 三态改法：首次接入阶段配置本来就来自任务分支；已有义务时先给“只还原章节”这条最省事的路；
 * 已接入且没有义务时，配置只从主分支读取，必须说清任务分支改配置不生效。
 */
function postMergeFix({ project, owed, rel }) {
  if (project.bootstrap) {
    return "首次接入阶段配置从本分支读取：在本分支 .harness/verify.json 配置 tier=extended、phase=post-merge 且 when 命中本次改动的检查；不需要后置验收时删除该章节";
  }
  if (owed) {
    return [
      `这条分支已经有合并后验收义务，删除章节不会取消它。两种处理任选：`,
      `1) 只是措辞或说明变动：把 ${rel} 的「合并后验收」改回合入时的内容，重跑 harness verify 即可；`,
      `2) 确实新增了验收要求：另外在独立分支给主分支 .harness/verify.json 配置 when 命中本次改动的 post-merge 检查，经人 harness confirm 合入后再重新验证。`,
    ].join("\n");
  }
  return [
    "门禁检查配置只从主分支读取，改在任务分支不会生效。三条路径任选：",
    "1) 验收能在任务分支执行：把条目移出「合并后验收」章节，改成合并前 extended 检查，成功后用 harness attest 登记；",
    "2) 验收必须等合入后才做：在独立分支给主分支 .harness/verify.json 配置 tier=extended、phase=post-merge 且 when 命中本次改动的检查，经人 harness confirm 合入后再重新验证；",
    "3) 确认不需要后置验收：删除「合并后验收」章节。",
  ].join("\n");
}

const cmdText = (cmd) => (Array.isArray(cmd) ? cmd.join(" ") : cmd);

const SELECTORS = new Set(["go-packages"]);

/**
 * 会自动执行的检查（tier 不是 extended、advisory）写得不对时返回原因与改法，否则返回 null。
 * 这样的检查被选中时记为失败而不是跳过：跳过既不执行也不进未执行清单，证据会显示通过。
 */
export function checkConfigProblem(check) {
  try {
    if (checkPhase(check) === POST_MERGE && check.tier !== "extended") {
      return { reason: "post-merge 检查必须使用 tier extended", fix: '把 tier 改为 "extended"，合并后用 harness attest 登记实际结果；合并前自动执行的检查删除 phase' };
    }
  } catch (error) {
    return { reason: error.message, fix: '删除 phase 使用默认 pre-merge，或写成 "phase": "post-merge"' };
  }
  if (check.tier === "extended" || check.tier === "advisory") return null;
  const selector = check.selector ?? null;
  if (selector === "vitest") {
    return {
      reason: "selector vitest 已移除",
      fix: '删掉 selector 与 testRoot，改成普通命令，用 vitest 自带的 --changed 只跑受影响的测试，例如 "cmd": ["pnpm", "exec", "vitest", "run", "--changed", "main"]，包管理器与主分支名按项目实际',
    };
  }
  if (selector !== null && !SELECTORS.has(selector)) {
    return { reason: `不认识的 selector ${JSON.stringify(selector)}`, fix: "selector 只支持 go-packages；其他检查删掉 selector，写成参数数组形式的 cmd" };
  }
  if (selector !== null) return null;
  const cmd = check.cmd;
  if (!Array.isArray(cmd) || cmd.length === 0 || !cmd[0] || !cmd.every((part) => typeof part === "string")) {
    return {
      reason: "gate 检查没有可执行的 cmd，cmd 必须是非空的参数数组",
      fix: '写成参数数组，例如 "cmd": ["npm", "test"]，需要管道时用 ["sh", "-c", "..."]；不需要自动执行的检查把 tier 改为 extended，并写上 reason 与 howToVerify',
    };
  }
  return null;
}

/** 整份检查配置里写错的检查，不论这次会不会被选中；doctor 据此提前报出。 */
export function verifyConfigProblems(verify) {
  const problems = (verify?.checks ?? []).flatMap((check) => {
    const problem = checkConfigProblem(check);
    return problem ? [{ id: check.id, ...problem }] : [];
  });
  const problem = requiredPathsProblem(verify?.requiredPaths);
  return [...problems, ...(problem ? [{ id: "requiredPaths", ...problem }] : []), ...testEvidenceProblems(verify)];
}

/** extended 检查可由 attest 登记；缺 reason 或 howToVerify 时证据里没有补验方式，列为 incomplete。 */
export function extendedChecks(verify) {
  return (verify?.checks ?? [])
    .filter((check) => check.tier === "extended")
    .map((check) => ({
      id: check.id,
      missing: [["reason", check.reason], ["howToVerify", check.howToVerify]]
        .filter(([, value]) => typeof value !== "string" || value.trim() === "")
        .map(([name]) => name),
    }));
}

const isGlobList = (value) => Array.isArray(value) && value.every((item) => typeof item === "string");

/** requiredPaths 写成数组等错误形状时会被当成“没配置”而静默失效，必须当配置错误。 */
function requiredPathsProblem(rule) {
  if (rule === undefined || rule === null) return null;
  if (typeof rule === "object" && !Array.isArray(rule) && isGlobList(rule.match) && (rule.exclude === undefined || isGlobList(rule.exclude))) {
    return null;
  }
  return {
    reason: "requiredPaths 必须是 { match: [glob...], exclude: [glob...] } 形式",
    fix: '写成 "requiredPaths": { "match": ["src/**"], "exclude": [] }，exclude 是显式豁免',
  };
}

/**
 * 计算一次要跑的检查集。
 * changed 是相对合并基线的全部改动路径（含被删除的），exists 用来把已删除路径排除出选择器输入。
 * invalid 是被选中但写错的检查，验证把它们记为失败。
 */
export function planChecks({ project, cwd, changed, exists = (path) => existsSync(join(cwd, path)) }) {
  const map = project.verify;
  const selectorInput = changed.filter((path) => exists(path));
  const docOnly =
    changed.length > 0 && changed.every((path) => matches(path, map.docOnly ?? { match: [], exclude: [] }));
  const plan = [];
  const notExecuted = [];
  const postMerge = [];
  const advisory = [];
  const invalid = [];
  const full = changed.some((path) => matchAny(path, map.fullSuiteTriggers?.paths ?? []));
  const env = project.config?.env ?? {};
  const docOnlyRule = map.docOnly ?? { match: [], exclude: [] };
  const anyCovered = (path) => map.checks.some((check) => matchAny(path, check.when));
  // 没有任何检查声明会管它的非文档改动，只记录不阻断。
  const uncovered = changed.filter((path) => !matches(path, docOnlyRule) && !anyCovered(path));
  const requiredProblem = requiredPathsProblem(map.requiredPaths);
  if (requiredProblem) invalid.push({ id: "requiredPaths", def: digest(map.requiredPaths), ...requiredProblem });

  for (const check of map.checks) {
    const hit = changed.filter((path) => matchAny(path, check.when));
    if (hit.length === 0) continue;
    const def = checkFingerprint(check, env);

    if (check.tier === "advisory") {
      // advisory 只提示，不进入未执行清单，避免常见改动长期显示“未验证”。
      advisory.push({ id: check.id, hint: check.hint ?? check.reason ?? "" });
      continue;
    }

    const problem = checkConfigProblem(check);
    if (problem) {
      invalid.push({ id: check.id, def, ...problem });
      continue;
    }

    if (check.tier === "extended") {
      const item = {
        id: check.id,
        reason: check.reason,
        impact: `影响路径 ${hit.length} 个`,
        howToVerify: check.howToVerify,
        when: check.when,
        def,
      };
      if (checkPhase(check) === POST_MERGE) postMerge.push(item);
      else notExecuted.push(item);
      continue;
    }

    if (check.selector === "go-packages") {
      const selection = selectGoPackages({ cwd, changed: selectorInput, check });
      // 选择器什么都没选出来时，全量触发条件仍然要生效。
      if (selection.mode === "none" && !full) continue;
      const packages = full || selection.mode === "full" ? ["./..."] : selection.packages;
      plan.push({
        id: check.id,
        cwd: ".",
        cmd: ["go", "test", "-count=1", ...packages],
        when: check.when,
        def,
        note: full ? "命中公共底层路径，扩大为全量 go test" : selection.note ?? `${selection.mode}: ${packages.length} 个包`,
      });
      continue;
    }

    plan.push({
      id: check.id,
      cwd: check.cwd ?? ".",
      cmd: check.cmd,
      requires: check.requires ?? [],
      when: check.when,
      def,
      note: `命中 ${hit.length} 个路径`,
    });
  }

  const unique = new Map();
  for (const item of plan) {
    const key = `${item.cwd}::${item.cmd.join(" ")}`;
    if (!unique.has(key)) unique.set(key, item);
  }
  const deduped = [...unique.values()];
  const hasAll = deduped.some((item) => item.cmd.join(" ") === "make test");
  const finalPlan = hasAll ? deduped.filter((item) => !(item.cmd[0] === "go" && item.cmd[1] === "test")) : deduped;

  // 必验覆盖按最终会执行的计划判定：只看 when 会漏掉“命中范围但选择器没选出任何东西”的情形。
  // 去重时被合并掉的同命令项算同一次执行；被 make test 取代的 go test 不算。
  const executed = new Set(finalPlan.map((item) => `${item.cwd}::${item.cmd.join(" ")}`));
  const covering = plan.filter((item) => executed.has(`${item.cwd}::${item.cmd.join(" ")}`));
  const requiredUncovered =
    map.requiredPaths && !requiredProblem
      ? changed.filter((path) => matches(path, map.requiredPaths) && !covering.some((item) => matchAny(path, item.when)))
      : [];
  return { plan: finalPlan, notExecuted, postMerge, advisory, docOnly, invalid, uncovered, requiredUncovered };
}

/**
 * 判定哪些检查可以沿用已有证据。
 * environment 是每项检查当前的运行环境指纹（id 到指纹）；给了就要求与上次记录一致，依赖或工具链变了必须重跑。
 * 只有当“主分支自上次验证以来新增的改动”与某项检查的触发范围没有交集时才复用：
 * 有交集说明该检查覆盖的文件被别人改过，原结果不再可信。
 * 检查的定义（指纹）或实际命令与上次不同也要重跑：同一个 ID 已经不是同一项检查。
 */
export function reusableChecks({ previous, plan, mainDelta, environment }) {
  if (!previous || previous.status !== "passed") return { reuse: new Map(), rerun: plan.map((item) => item.id) };
  const priorById = new Map((previous.checks ?? []).map((item) => [item.id, item]));
  const reuse = new Map();
  const rerun = [];
  for (const item of plan) {
    const prior = priorById.get(item.id);
    const touched = mainDelta.some((path) => matchAny(path, item.when ?? []));
    const same =
      prior &&
      prior.def === item.def &&
      cmdText(prior.cmd) === cmdText(item.cmd) &&
      (!environment || prior.envDigest === environment.get(item.id));
    if (same && prior.exit === 0 && !prior.observed && !touched) reuse.set(item.id, prior);
    else rerun.push(item.id);
  }
  return { reuse, rerun };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function holderAlive(lock) {
  let pid = 0;
  try {
    pid = Number.parseInt(readFileSync(lock, "utf8").trim(), 10);
  } catch {
    return { alive: false, pid: 0 };
  }
  if (!Number.isInteger(pid) || pid <= 0) return { alive: false, pid: 0 };
  try {
    process.kill(pid, 0);
    return { alive: true, pid };
  } catch {
    return { alive: false, pid };
  }
}

/**
 * 固定检出目录同一时刻只允许一个验证使用。
 * 等不到锁就返回 null，由调用方改用临时目录：宁可牺牲缓存，也不让两个任务互相等。
 */
async function acquireCheckoutLock({ dir, timeoutMs = 120_000, log }) {
  const lock = join(dir, "lock");
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      writeFileSync(lock, String(process.pid), { flag: "wx" });
      return () => rmSync(lock, { force: true });
    } catch {
      const { alive, pid } = holderAlive(lock);
      // 持锁进程已不存在（崩溃或被杀）：清掉残留锁，立即重试。
      if (!alive) {
        rmSync(lock, { force: true });
        continue;
      }
      log(`[verify] 另一个验证正在进行(pid ${pid})，等待固定检出目录`);
      await sleep(500);
    }
  }
  return null;
}

/** verify 固定检出所在的目录；worktree clean 据此认出它们，不当成任务 Worktree 删除。 */
export function checkoutsDir() {
  return join(process.env.HARNESS_CACHE_DIR || join(homedir(), ".cache", "harness"), "checkouts");
}

function checkoutRootFor(root) {
  const dir = join(
    checkoutsDir(),
    createHash("sha1").update(mainWorktreeRoot(root)).digest("hex").slice(0, 12),
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * 复用固定检出目录，而不是每次新建随机目录。
 * 前端 typecheck 的 tsBuildInfoFile 记录的是绝对路径，目录一变增量缓存必然失效，
 * 固定目录后同一个仓库的第二次验证可以命中缓存。
 */
function prepareCheckout({ root, headCommit, log, parent }) {
  const checkout = join(parent, "work");
  if (existsSync(join(checkout, ".git"))) {
    const moved = git(root, ["-C", checkout, "checkout", "--force", "--detach", headCommit]);
    if (moved.status === 0) {
      git(root, ["-C", checkout, "clean", "-fdq"]);
      git(root, ["-C", checkout, "reset", "--hard", "-q"]);
      log("[verify] 复用固定检出目录，增量缓存保持有效");
      return { checkout, reused: true };
    }
    git(root, ["worktree", "remove", "--force", checkout]);
    rmSync(checkout, { recursive: true, force: true });
  }
  if (existsSync(checkout)) rmSync(checkout, { recursive: true, force: true });
  gitOk(root, ["worktree", "add", "--detach", "--force", checkout, headCommit]);
  return { checkout, reused: false };
}

function linkDependencies(mainRoot, checkout, requires) {
  for (const rel of requires) {
    const target = join(checkout, rel);
    const source = join(mainRoot, rel);
    if (existsSync(target) || !existsSync(source)) continue;
    mkdirSync(join(target, ".."), { recursive: true });
    symlinkSync(source, target, "dir");
  }
}

/**
 * recordKey 默认等于 head。合并场景下传入“分支提交”作为键：
 * 合并提交由 commit-tree 生成，时间戳不同会导致 sha 每次不同，用它作键无法复用。
 */
export async function verify({
  cwd,
  head = "HEAD",
  base,
  recordKey,
  reuse = true,
  keepCheckout = false,
  gateBranch,
  log = console.error,
}) {
  // 首次接入时主分支还没有配置，按接入分支（gateBranch）提议的配置验证。
  const project = loadGateProject(cwd, { branch: gateBranch });
  const root = project.root;
  assertBranchRule({ project, ref: gateBranch ?? head });
  const headCommit = resolveCommit(root, head);
  const baseRef = base ?? mainBranch(project);
  const baseCommit = resolveCommit(root, baseRef);
  const baseOfHead = mergeBase(root, baseCommit, headCommit);
  const tree = treeOf(root, headCommit);
  const changed = changedPaths(root, baseOfHead, headCommit);
  const config = project.config.verify ?? {};

  const key = recordKey ?? headCommit;
  const previous = reuse ? readRecord(root, EVIDENCE_KIND, key) : { ok: false };
  const priorMainDelta = previous.ok ? changedPaths(root, previous.record.baseCommit, baseCommit) : [];

  mkdirSync(dataDir(root), { recursive: true });
  const sharedParent = checkoutRootFor(root);
  const releaseLock = await acquireCheckoutLock({ dir: sharedParent, log });
  let parent = sharedParent;
  if (!releaseLock) {
    // 等不到锁就用独立临时目录：牺牲缓存，保证两个任务能同时验证。
    parent = mkdtempSync(join(tmpdir(), "harness-checkout-fallback-"));
    log("[verify] 未能获得固定检出目录的锁，本次使用临时目录（增量缓存不生效）");
  }
  const { checkout } = prepareCheckout({ root, headCommit, log, parent });
  const mainRoot = mainWorktreeRoot(root);
  const env = project.config.env ?? {};
  const started = new Date().toISOString();
  const results = [];

  try {
    const { plan, notExecuted, postMerge, advisory, docOnly, invalid, uncovered, requiredUncovered } = planChecks({ project, cwd: checkout, changed });
    const acceptanceText = gateBranch
      ? showBlob(root, headCommit, acceptancePath(project, gateBranch)) ?? showBlob(root, baseOfHead, acceptancePath(project, gateBranch))
      : null;
    // 授权、必需证据、外部证据与合并后义务都以任务分支名为键；不带 --branch 时没有任务上下文，直接跳过。
    for (const phase of gateBranch ? ["pre-merge", "post-merge"] : []) {
      for (const item of requiredEvidencePlanProblems({ project, root, branch: gateBranch, at: headCommit, acceptanceText, changed, phase })) {
        invalid.push({ ...item, def: digest(item.id), fix: item.howToVerify });
      }
    }
    const attested = [];
    for (const item of gateBranch ? [...notExecuted] : []) {
      const found = readAttestation({ root, branch: gateBranch, check: project.verify.checks.find((check) => check.id === item.id), head: headCommit });
      if (!found.ok) {
        if (found.code === "stale") item.reason = `${item.reason}；${found.reason}`;
        continue;
      }
      notExecuted.splice(notExecuted.indexOf(item), 1);
      attested.push({ ...item, command: found.record.command, report: found.record.report, note: found.record.note, attestedAt: found.record.createdAt });
    }
    const postMergeRequirements = postMerge.map((item) => {
      const check = project.verify.checks.find((candidate) => candidate.id === item.id);
      return { ...item, check, scope: checkScopeDigest(root, headCommit, check) };
    });
    const acceptanceProblem = gateBranch ? postMergeAcceptanceProblem({ root, project, branch: gateBranch, head: headCommit, base: baseCommit, postMerge: postMergeRequirements }) : null;
    if (acceptanceProblem) invalid.push(acceptanceProblem);
    for (const problem of testEvidenceProblems(project.verify)) invalid.push({ ...problem, def: digest(problem.id === TDD_ID ? project.verify.testFirst : project.verify.coverage) });
    const testEvidence = testEvidenceChecks(project.verify)
      .filter((item) => testEvidenceScope(item, changed, (path) => existsSync(join(checkout, path))).length > 0)
      .map((item) => ({ ...item, def: checkFingerprint(item.config, env) }));
    const environment = environmentDigests({
      items: [...plan, ...testEvidence].map((item) => ({ id: item.id, tool: item.cmd[0], requires: item.requires })),
      mainRoot,
      cwd: checkout,
      env,
    });
    const { reuse: reusable, rerun } = reuse
      ? reusableChecks({ previous: previous.ok ? previous.record : null, plan, mainDelta: priorMainDelta, environment })
      : { reuse: new Map(), rerun: plan.map((item) => item.id) };
    const reusableEvidence = reuse
      ? reusableChecks({ previous: previous.ok ? previous.record : null, plan: testEvidence, mainDelta: priorMainDelta, environment }).reuse
      : new Map();

    log(
      `[verify] head=${headCommit.slice(0, 12)} 变更 ${changed.length} 个文件${docOnly ? "(仅文档)" : ""}，` +
        `计划 ${plan.length} 项，复用 ${reusable.size} 项，重跑 ${rerun.length} 项`,
    );
    // 首次接入阶段配置来自接入分支，不能说成“任务分支配置不参与判定”，两句话会互相矛盾。
    log(
      project.bootstrap
        ? `[verify] 配置来源 ${describeProjectSource(project)}（首次接入阶段，按这条分支提议的配置判定）`
        : `[verify] 配置来源 ${describeProjectSource(project)}（任务分支里的 .harness/*.json 不参与门禁判定）`,
    );
    if (previous.ok) log(`[verify] 主分支自上次验证新增 ${priorMainDelta.length} 个文件`);

    // 写错的检查记为失败，证据不能显示通过；配置要先改，其余检查按 failFast 不再执行。
    for (const item of invalid) {
      results.push({ id: item.id, cmd: "", def: item.def, exit: null, outcome: "failed", reasonCode: item.code ?? "invalid_config", configError: item.reason, tail: `${item.reason}\n改法: ${item.fix}` });
      log(`[verify] 配置错误 ${item.id}: ${item.reason}`);
    }

    let blocked = false;
    if (requiredUncovered.length > 0) {
      const shown = requiredUncovered.slice(0, 10).join(", ");
      notExecuted.push({
        id: "required-paths",
        outcome: "blocked",
        reasonCode: "required_uncovered",
        reason: `${requiredUncovered.length} 个必验路径没有自动检查覆盖: ${shown}${requiredUncovered.length > 10 ? " 等" : ""}`,
        impact: "这些改动没有被任何会自动执行的检查验证，不能证明通过",
        howToVerify: "在 .harness/verify.json 为这些路径增加 gate 检查；确实无需验证的路径写进 requiredPaths.exclude",
      });
      blocked = true;
      log(`[verify] 必验路径未被检查覆盖: ${shown}`);
    } else if (uncovered.length > 0) {
      log(`[verify] 注意: ${uncovered.length} 个改动路径没有任何检查覆盖，证据只记录不阻断（配置 verify.requiredPaths 可强制）`);
    }
    const notRun = (item, reasonCode, blockedBy) => {
      const reason = `前置检查 ${blockedBy.join(", ")} 未通过，本项未执行`;
      const detail = { outcome: "not_run", reasonCode, blockedBy, reason };
      results.push({ id: item.id, cmd: cmdText(item.cmd), cwd: item.cwd, def: item.def, exit: null, skipped: true, ...detail });
      notExecuted.push({ id: item.id, ...detail, impact: "本项没有执行，不能证明通过", howToVerify: "解决前置失败或阻塞后重跑 harness verify" });
    };
    const missingDependency = (item, missing) => {
      const reason = `缺少依赖目录 ${missing.join(", ")}`;
      const detail = { outcome: "blocked", reasonCode: "missing_dependency", reason };
      results.push({ id: item.id, cmd: cmdText(item.cmd), def: item.def, exit: null, skipped: true, ...detail });
      notExecuted.push({ id: item.id, ...detail, impact: "该检查未能执行，不能证明对应范围通过", howToVerify: "在主 Worktree 安装依赖后重跑 harness verify" });
      blocked = true;
    };
    let haltedBy = invalid.length > 0 && config.failFast !== false ? invalid.map((item) => item.id) : [];
    for (const item of plan) {
      if (reusable.has(item.id)) {
        const prior = reusable.get(item.id);
        results.push({ outcome: "passed", reasonCode: "passed", ...prior, reused: true });
        log(`[verify] = ${item.id} 复用上次结果`);
        continue;
      }
      if (haltedBy.length > 0) {
        notRun(item, "fail_fast", haltedBy);
        continue;
      }

      const missing = (item.requires ?? []).filter((rel) => !existsSync(join(mainRoot, rel)) && !existsSync(join(checkout, rel)));
      if (missing.length > 0) {
        missingDependency(item, missing);
        continue;
      }

      linkDependencies(mainRoot, checkout, item.requires ?? []);
      log(`[verify] -> ${item.id}: ${item.cmd.join(" ")}`);
      const outcome = await execute(item.cmd[0], item.cmd.slice(1), {
        cwd: join(checkout, item.cwd),
        env,
        timeoutMs: (config.timeoutSeconds ?? 1800) * 1000,
      });
      results.push({
        id: item.id,
        cmd: item.cmd.join(" "),
        cwd: item.cwd,
        def: item.def,
        envDigest: environment.get(item.id),
        exit: outcome.exit,
        outcome: outcome.outcome,
        reasonCode: outcome.reasonCode,
        signal: outcome.signal,
        spawnError: outcome.spawnError,
        durationMs: outcome.durationMs,
        note: item.note,
        tail: outcome.exit === 0 ? undefined : outcome.tail,
      });
      log(`[verify]    exit=${outcome.exit} ${outcome.durationMs}ms`);
      if (outcome.reasonCode === "missing_command") {
        log(`[verify] 注意: 未找到命令 ${item.cmd[0]}，这项检查没有真正执行`);
      } else if (outcome.spawnError) {
        log(`[verify] 注意: 检查启动失败 (${outcome.spawnError})，请核对工作目录、工具和执行权限`);
      }
      if (outcome.exit !== 0 && config.failFast !== false) haltedBy = [item.id];
    }

    // 有效证据无需重跑；需要新执行的测试证据仍要等普通检查全部通过。
    const blockedBy = results.filter((item) => item.exit !== 0 && item.outcome !== "not_run").map((item) => item.id);
    if (requiredUncovered.length > 0) blockedBy.push("required-paths");
    const prerequisitesPassed = !blocked && blockedBy.length === 0;
    const evaluators = { tdd: evaluateTdd, coverage: evaluateCoverage };
    for (const item of testEvidence) {
      if (reusableEvidence.has(item.id)) {
        results.push({ outcome: "passed", reasonCode: "passed", ...reusableEvidence.get(item.id), reused: true });
        log(`[verify] = ${item.id} 复用上次结果`);
        continue;
      }
      if (!prerequisitesPassed) {
        notRun(item, "prerequisite_failed", blockedBy);
        continue;
      }
      const missing = (item.requires ?? []).filter((rel) => !existsSync(join(mainRoot, rel)) && !existsSync(join(checkout, rel)));
      if (missing.length > 0) {
        missingDependency(item, missing);
        continue;
      }
      const started = performance.now();
      log(`[verify] -> ${item.id}: ${item.cmd.join(" ")}`);
      const outcome = await evaluators[item.kind]({
        item,
        changed,
        root,
        checkout,
        baseCommit: baseOfHead,
        headCommit,
        env,
        timeoutMs: (config.timeoutSeconds ?? 1800) * 1000,
        execute,
        link: () => linkDependencies(mainRoot, checkout, item.requires ?? []),
      });
      if (!outcome) {
        log(`[verify]    ${item.id} 不适用（这次改动没有涉及它管的文件）`);
        continue;
      }
      const observing = item.config.mode === "observe" && !outcome.pass;
      const exit = outcome.pass || observing ? 0 : 1;
      results.push({
        id: item.id,
        cmd: item.cmd.join(" "),
        cwd: item.cwd,
        def: item.def,
        envDigest: environment.get(item.id),
        exit,
        outcome: outcome.pass ? "passed" : outcome.blocked ? "blocked" : "failed",
        reasonCode: outcome.pass ? "passed" : outcome.reasonCode ?? "check_failed",
        durationMs: Math.round(performance.now() - started),
        note: observing ? `观察模式，未拦截: ${outcome.note}` : outcome.note,
        ...(observing ? { observed: true } : {}),
        ...(outcome.waived ? { waived: true } : {}),
        ...(outcome.coverage ? { coverage: outcome.coverage } : {}),
        tail: outcome.pass ? undefined : [outcome.note, outcome.tail].filter(Boolean).join("\n"),
      });
      log(`[verify]    ${outcome.pass ? "通过" : observing ? "未通过（观察模式，不拦截）" : "未通过"}: ${outcome.note}`);
    }

    const reusedChecks = results.filter((item) => item.reused).map((item) => item.id);
    const failed = results.filter((item) => item.exit !== 0 && !item.skipped);
    const status = failed.length > 0 ? "failed" : blocked ? "incomplete" : "passed";
    const record = writeRecord(root, EVIDENCE_KIND, key, {
      status,
      head: headCommit,
      recordKey: key,
      base: baseOfHead,
      baseCommit,
      baseRef,
      tree,
      configDigest: verifyConfigDigest(project),
      changedCount: changed.length,
      changed: changed.slice(0, 500),
      docOnly,
      uncovered: uncovered.slice(0, 200),
      plan: [...invalid, ...plan, ...testEvidence].map((item) => ({ id: item.id, cmd: item.cmd ?? [], cwd: item.cwd ?? "." })),
      checks: results,
      attested,
      notExecuted,
      postMerge: postMergeRequirements,
      advisory,
      reusedChecks,
      mainDeltaAtVerify: priorMainDelta.length,
      startedAt: started,
      finishedAt: new Date().toISOString(),
    });
    appendLedger(root, {
      event: "verify",
      branch: gateBranch ?? null,
      taskId: gateBranch ? `${gateBranch}@${baseCommit}` : null,
      mode: "full",
      status,
      tree,
      head: headCommit,
      baseCommit,
      checks: results.length,
      executed: results.filter((item) => !item.reused && !item.skipped).length,
      durationMs: results.reduce((total, item) => total + (item.reused ? 0 : item.durationMs ?? 0), 0),
      reused: reusedChecks.length,
      failed: failed.map((item) => item.id),
    });
    return { status, record, results, attested, notExecuted, postMerge: postMergeRequirements, advisory, changed };
  } finally {
    if (!keepCheckout) git(root, ["worktree", "prune"]);
    if (releaseLock) releaseLock();
    if (parent !== sharedParent) rmSync(parent, { recursive: true, force: true });
  }
}

export async function verifyTargeted({ cwd, checkId, branch, committed = false, log = console.error }) {
  if (!checkId) throw new Error("定向验证要用 --check <检查ID>");
  const worktree = repoRoot(cwd);
  const actualBranch = currentBranch(worktree);
  if (branch && !committed && branch !== actualBranch) {
    throw new Error(`工作区定向验证必须在指定分支运行：指定 ${branch}，当前 ${actualBranch}；提交模式可加 --committed`);
  }
  const taskBranch = branch ?? actualBranch;
  const project = loadGateProject(cwd, { branch: taskBranch });
  const root = project.root;
  const mainRef = mainBranch(project);
  const targetRef = committed ? taskBranch : "HEAD";
  const headCommit = committed ? resolveCommit(root, targetRef) : null;
  const baseCommit = mergeBase(root, resolveCommit(root, mainRef), resolveCommit(root, targetRef));
  const changed = committed ? changedPaths(root, baseCommit, headCommit) : [
    ...git(root, ["diff", "--name-only", "--no-renames", "-z", baseCommit, "HEAD"]).stdout.split("\0"),
    ...git(worktree, ["diff", "--name-only", "--no-renames", "-z", "HEAD"]).stdout.split("\0"),
    ...git(worktree, ["ls-files", "--others", "--exclude-standard", "-z"]).stdout.split("\0"),
  ].filter(Boolean);
  const sharedParent = committed ? checkoutRootFor(root) : null;
  const releaseLock = committed ? await acquireCheckoutLock({ dir: sharedParent, log }) : null;
  let parent = sharedParent;
  if (committed && !releaseLock) {
    parent = mkdtempSync(join(tmpdir(), "harness-targeted-checkout-"));
    log("[verify] 未能获得固定检出目录的锁，本次定向验证使用临时目录");
  }
  try {
    let checkout = worktree;
    if (committed) checkout = prepareCheckout({ root, headCommit, log, parent }).checkout;
    const { plan } = planChecks({ project, cwd: checkout, changed: [...new Set(changed)] });
    const item = plan.find((entry) => entry.id === checkId);
    if (!item) throw new Error(`检查 ${checkId} 没有命中当前改动，或它是需要外部执行的 extended 检查`);
    const env = project.config.env ?? {};
    const results = [];
    let status = "passed";
    const missing = (item.requires ?? []).filter((rel) => !existsSync(join(worktree, rel)) && !existsSync(join(checkout, rel)));
    if (missing.length > 0) {
      status = "incomplete";
      results.push({ id: item.id, outcome: "blocked", reasonCode: "missing_dependency", reason: `缺少依赖目录 ${missing.join("、")}` });
    } else {
      if (committed) linkDependencies(worktree, checkout, item.requires ?? []);
      const outcome = await execute(item.cmd[0], item.cmd.slice(1), {
        cwd: join(checkout, item.cwd),
        env,
        timeoutMs: (project.config.verify?.timeoutSeconds ?? 1800) * 1000,
      });
      results.push({ id: item.id, cmd: item.cmd.join(" "), ...outcome });
      status = outcome.exit === 0 ? "passed" : outcome.outcome === "blocked" ? "incomplete" : "failed";
    }
    const key = taskBranch.replace(/[^0-9A-Za-z._-]+/g, "-");
    const record = writeRecord(root, "verify-targeted", key, {
      branch: taskBranch,
      checkId,
      source: committed ? `commit:${headCommit}` : "worktree",
      targeted: true,
      status,
      results,
      finishedAt: new Date().toISOString(),
    });
    appendLedger(root, {
      event: "verify.targeted",
      branch: taskBranch,
      taskId: `${taskBranch}@${baseCommit}`,
      checkId,
      source: committed ? "commit" : "worktree",
      status,
      durationMs: results.reduce((total, entry) => total + (entry.durationMs ?? 0), 0),
    });
    return record;
  } finally {
    if (committed) {
      git(root, ["worktree", "prune"]);
      releaseLock?.();
      if (parent !== sharedParent) rmSync(parent, { recursive: true, force: true });
    }
  }
}
