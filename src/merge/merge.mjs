import { randomBytes } from "node:crypto";
import { closeSync, existsSync, linkSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_LOCK_WAIT_SECONDS,
  acceptancePath,
  deliveryAt,
  deliveryChange,
  deliverySettings,
  describeDelivery,
  gatePaths,
  gitHooksConfig,
  loadGateProject,
  loadProject,
  lockWaitSettings,
  mainBranch,
  sameDelivery,
  trustedMainRef,
} from "../lib/config.mjs";
import { redact } from "../lib/redact.mjs";
import { agentAfterConsent, agentContinues, humanExecutes } from "../lib/next-step.mjs";
import { matchAny } from "../lib/glob.mjs";
import { environmentDigests, environmentItems } from "../verify/environment.mjs";
import { testEvidenceChecks } from "../verify/testevidence.mjs";
import { writeObligations } from "../verify/obligation.mjs";
import {
  changedPaths,
  git,
  gitOk,
  isAncestor,
  mainWorktreeRoot,
  refExists,
  resolveCommit,
  run,
  showBlob,
  treeOf,
  worktreeEntries,
} from "../lib/git.mjs";
import { appendLedger, dataDir, readRecord, writeRecord } from "../lib/store.mjs";
import { confirmSubjects, readDecision } from "../confirm/subject.mjs";
import { EVIDENCE_KIND, verify, verifyConfigDigest } from "../verify/verify.mjs";
import { unresolvedStop } from "../stop/session.mjs";
import { entryTouched, followUps } from "../install/followups.mjs";
import { ensureHooksPath } from "../install/install.mjs";
import { REVIEW_KIND, branchReviewStall, describeReviewStall, stalledReviewGuidance, reviewerSummary } from "../review/review.mjs";
import { reviewWaiverState } from "../review/waiver.mjs";
import { chunkedRecordProblem } from "../review/chunks.mjs";
import { approvalState, assessRisk, formatRevisionSummary, planEnforced, reapprovalGuidance, revisionSummary } from "../plan/plan.mjs";
import { assertRequiredEvidence, requiredEvidenceDefinitions } from "../verify/required.mjs";
import { MERGE_TOKEN_ENV, mainUpdateToken } from "../githook.mjs";
import { divergedGuidance, fetchRemoteMain, pushMain } from "../delivery/remote.mjs";
import { commitRangeProblems, commitRuleErrorAt } from "../policy/commit-message.mjs";
import { assertBranchPolicy, branchRuleErrorAt } from "../policy/branch-name.mjs";
import { resolvePolicy } from "../policy/resolve.mjs";
import { autoCleanDelivered, leftoverWorktrees } from "../worktree/clean.mjs";
import { mainCheckoutFiles, mainTrackedChanges, mainWorktreeProblems, mainWorktreeReadiness } from "./main-worktree.mjs";

export class MergeError extends Error {
  constructor(message, code = "merge_refused") {
    super(message);
    this.code = code;
  }
}

/** 内容读不出进程号的锁（旧版本半途创建的空文件）在这段时间内按持有中处理，更久才算失效。 */
const LOCK_GRACE_MS = 5000;
/** 清理失效锁的守卫只持有毫秒级，超过这个时间说明清理者已经崩溃。 */
const LOCK_GUARD_STALE_MS = 10000;
/** 等待存活的持锁者时每次重新检查的间隔。 */
const LOCK_WAIT_POLL_MS = 200;

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function lockHolder(file) {
  let text;
  let mtimeMs;
  try {
    text = readFileSync(file, "utf8");
    mtimeMs = statSync(file).mtimeMs;
  } catch {
    return { gone: true };
  }
  const pid = Number.parseInt(text.split("\n")[0].trim(), 10);
  if (Number.isInteger(pid) && pid > 0) return { pid, alive: pidAlive(pid) };
  return { pid: null, alive: Date.now() - mtimeMs < LOCK_GRACE_MS };
}

/** 主分支当前提交上的配置，用于拿到合并锁之前确定等待参数这类不参与门禁判定的设置。 */
function mainCommitConfig(root) {
  try {
    return loadProject(root, { fromRef: trustedMainRef(root), root }).config;
  } catch {
    // 首次接入或配置读不出时按默认值处理；完整配置在锁内由 loadGateProject 报错。
    return null;
  }
}

/**
 * 合并锁。锁文件用 link 一次性发布，出现时就带着持有者的进程号，其他进程不会读到半成品。
 * 清理失效锁要先拿到接管守卫并在守卫内重新判断，两个进程不会各自删掉对方刚拿到的锁；
 * 锁文件存在时 link 必然失败，所以清理者删掉失效锁之前，没有人能换上新锁。
 * 释放时只删内容仍是自己的锁。
 *
 * 持有者还活着时按 waitSeconds 有界等待：主分支写入被这把锁串行化，正常很快结束；
 * 到时间仍是别人持有时才以 merge_locked 拒绝。等待时长只影响重试时机，不参与任何门禁判定。
 */
export function acquireLock(root, { waitSeconds = 0, log = null, label = "merge" } = {}) {
  const file = join(dataDir(root), "merge.lock");
  const mine = `${process.pid}\n${randomBytes(8).toString("hex")}\n`;
  const publish = () => {
    const staged = `${file}.${process.pid}.${randomBytes(4).toString("hex")}`;
    writeFileSync(staged, mine, { flag: "wx" });
    try {
      linkSync(staged, file);
      return true;
    } catch (error) {
      if (error.code === "EEXIST") return false;
      throw error;
    } finally {
      rmSync(staged, { force: true });
    }
  };
  const release = () => {
    try {
      if (readFileSync(file, "utf8") === mine) rmSync(file, { force: true });
    } catch {
      // 锁已经不在，没有需要释放的。
    }
  };
  const describe = (holder) => (holder.pid ? `pid ${holder.pid}` : "锁刚刚创建");
  const refused = (message) => new MergeError(message, "merge_locked");
  const deadline = Date.now() + waitSeconds * 1000;
  let waited = false;
  // 清理失效锁与接管守卫竞争时可能连续拿不到锁，和以前一样有限次重试后放弃；等待存活持有者期间不计入。
  let churn = 0;
  for (;;) {
    if (publish()) return release;
    const holder = lockHolder(file);
    if (holder.gone) {
      if (++churn >= 3) throw refused("另一个合并正在处理合并锁，稍后重试");
      continue;
    }
    if (!holder.alive) {
      clearStaleLock(file);
      if (++churn >= 3) throw refused("另一个合并正在处理合并锁，稍后重试");
      continue;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw refused(
        waited
          ? `另一个合并正在进行(${describe(holder)})，已等待 ${waitSeconds} 秒仍未结束；等它结束后重试`
          : `另一个合并正在进行(${describe(holder)})，稍后重试`,
      );
    }
    if (!waited) {
      waited = true;
      log?.(`[${label}] 另一个合并正在进行(${describe(holder)})，最多再等 ${Math.ceil(remaining / 1000)} 秒`);
    }
    // CLI 的交付命令在这里是同步路径，用阻塞等待让 merge、submit 与 sync 共用同一把锁而不改成异步接口。
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(LOCK_WAIT_POLL_MS, remaining));
    churn = 0;
  }
}

function clearStaleLock(file) {
  const guard = `${file}.takeover`;
  let fd;
  try {
    fd = openSync(guard, "wx");
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    try {
      if (Date.now() - statSync(guard).mtimeMs > LOCK_GUARD_STALE_MS) rmSync(guard, { force: true });
    } catch {
      // 守卫刚被别人释放，下一轮重试即可。
    }
    return;
  }
  try {
    const again = lockHolder(file);
    if (!again.gone && !again.alive) rmSync(file, { force: true });
  } finally {
    closeSync(fd);
    rmSync(guard, { force: true });
  }
}

export function ensureMainReady(project, mainRoot) {
  const [first] = mainWorktreeProblems(project, mainRoot);
  if (first) throw new MergeError(first, "main_not_ready");
}

function checkCommitMessages(project, root, baseCommit, branchCommit) {
  return commitRangeProblems({ root, resolved: resolvePolicy(project.policy), config: project.config, baseCommit, branchCommit });
}

export function mergeTree(root, mainCommit, branchCommit) {
  const result = git(root, ["merge-tree", "--write-tree", "--no-messages", mainCommit, branchCommit]);
  if (result.status === 0) return { clean: true, tree: result.stdout.trim().split("\n")[0] };
  const conflicts = result.stdout.split("\n").slice(1).filter(Boolean);
  return { clean: false, conflicts, stderr: result.stderr.trim() };
}

function buildMergeCommit(root, tree, mainCommit, branchCommit, subject, body) {
  const message = `${subject}\n\n${body}\n`;
  const res = run("git", ["commit-tree", tree, "-p", mainCommit, "-p", branchCommit, "-m", message], { cwd: root });
  if (res.status !== 0) throw new MergeError(`创建合并提交失败: ${res.stderr.trim()}`);
  return res.stdout.trim();
}

export function planMergeResult({ project, root, branch }) {
  const mainRef = mainBranch(project);
  const mainCommit = resolveCommit(root, mainRef);
  const branchCommit = resolveCommit(root, branch);
  if (isAncestor(root, branchCommit, mainCommit)) {
    throw new MergeError(`${branch} 已经包含在 ${mainRef} 中，无需合并`, "already_merged");
  }
  if (isAncestor(root, mainCommit, branchCommit)) {
    return { fastForward: true, mainCommit, branchCommit, resultTree: treeOf(root, branchCommit), resultCommit: branchCommit };
  }
  const merged = mergeTree(root, mainCommit, branchCommit);
  if (!merged.clean) {
    throw new MergeError(
      `合并存在冲突，需要在任务分支上基于最新 ${mainRef} 解决后重试:\n  ${(merged.conflicts ?? []).join("\n  ") || merged.stderr}`,
      "conflict",
    );
  }
  const subject = `${project.config.merge?.subjectPrefix ?? "Merge: "}${branch}`;
  const body = `- 合并任务分支 ${branch}\n- 合并前 ${mainRef}=${mainCommit.slice(0, 12)} 任务=${branchCommit.slice(0, 12)}`;
  const resultCommit = buildMergeCommit(root, merged.tree, mainCommit, branchCommit, subject, body);
  return { fastForward: false, mainCommit, branchCommit, resultTree: merged.tree, resultCommit };
}

/**
 * 判定已有证据/评审能否沿用。
 * mainDelta：主分支自证据记录以来新增改动的文件集合。
 * 只有当某个检查的触发范围与 mainDelta 无交集时才复用它的结果，
 * 这样 main 前进一次不必整轮重跑，但被波及的检查一定重跑。
 */
export function reuseDecision({ project, root, evidence, mainCommit }) {
  if (evidence?.status !== "passed") return { evidenceReusable: false, rerunChecks: [], configChanged: false, mainDelta: [] };
  const mainDelta = changedPaths(root, evidence.baseCommit, mainCommit);
  // 检查配置变了（新增、删除或改了某项检查），旧证据不再代表当前该跑的检查集，整体交给 verify 按当前配置重算；
  // verify 会按每项检查的定义指纹沿用没变的结果，不会整轮重跑。
  if (evidence.configDigest !== verifyConfigDigest(project)) {
    return { evidenceReusable: false, rerunChecks: [], configChanged: true, mainDelta };
  }
  const plan = [...(project.verify.checks ?? []), ...testEvidenceChecks(project.verify)].filter((check) => evidence.checks?.some((item) => item.id === check.id));
  // 代码没变而依赖或工具链变了，旧结果同样不可信；证据里没有环境指纹的旧记录按不一致处理。
  const environment = environmentDigests({ items: environmentItems(plan), mainRoot: mainWorktreeRoot(root), cwd: root, env: project.config?.env ?? {} });
  const envChanged = plan.filter((check) => evidence.checks.find((item) => item.id === check.id)?.envDigest !== environment.get(check.id));
  const touched = plan.filter(
    (check) => mainDelta.some((path) => matchAny(path, check.when ?? [])) || envChanged.includes(check),
  );
  // 外部登记同样只代表当时的覆盖文件：主分支改到它的范围时，让 verify 对模拟合并结果重新核对。
  // 不重跑未受影响的 gate，也不让过期的 extended 阻断交付；verify 会把它还原成未执行项。
  const externalTouched = (project.verify.checks ?? []).filter(
    (check) => check.tier === "extended" && evidence.attested?.some((item) => item.id === check.id) && mainDelta.some((path) => matchAny(path, check.when ?? [])),
  );
  const rerunChecks = [...new Set([...touched, ...externalTouched].map((check) => check.id))];
  return { evidenceReusable: rerunChecks.length === 0, rerunChecks, configChanged: false, mainDelta };
}

/**
 * 评审看到的是“评审基线..分支提交”的 diff。主分支之后改了同一批文件时，合并结果里这些文件的内容评审没有看过，
 * 即使三方合并没有文本冲突也不能沿用。返回两边都改过的文件。
 * 早期手写的评审记录可能没有 baseCommit，按分叉点计算，与评审当时算出的基线一致。
 */
export function reviewStaleFiles({ root, review, mainCommit, branchCommit }) {
  const base = review.baseCommit ?? gitOk(root, ["merge-base", mainCommit, branchCommit]);
  const mainDelta = changedPaths(root, base, mainCommit);
  if (mainDelta.length === 0) return [];
  const branchFiles = new Set(changedPaths(root, base, branchCommit));
  return mainDelta.filter((path) => branchFiles.has(path));
}

/**
 * 合并与提交共用的门禁核对。返回固定下来的三个对象：主分支提交、任务提交与预期合并结果的 tree。
 * 任何一项不满足都抛 MergeError，调用方不需要重复判断。
 */
export async function checkGates({ project, root, branch, log = console.error, label = "merge" }) {
  try {
    assertBranchPolicy({ project, root, branch, requireBranch: true });
  } catch (error) {
    throw new MergeError(error.message, error.code);
  }
  const bootstrap = Boolean(project.bootstrap);
  const mainRef = mainBranch(project);
  const policy = project.config.merge ?? {};
  const governance = project.config.governance ?? {};

  const mainCommit = resolveCommit(root, mainRef);
  const branchCommit = resolveCommit(root, branch);
  const baseCommit = gitOk(root, ["merge-base", mainCommit, branchCommit]);
  const badMessages = checkCommitMessages(project, root, baseCommit, branchCommit);
  if (badMessages.length > 0) {
    throw new MergeError(
      `提交信息不符合规范，在任务分支改写这些提交信息后重新 verify、review:\n  ${badMessages.join("\n  ")}`,
      "bad_commit_message",
    );
  }

  const planned = planMergeResult({ project, root, branch });
  const { fastForward, resultTree, resultCommit: newHead } = planned;
  const branchRuleError = branchRuleErrorAt(root, newHead);
  if (branchRuleError) throw new MergeError(`合并结果里的分支命名规则不能用：${branchRuleError}。在任务分支修正后重新验证和评审`, "branch_name_rule_invalid");
  if (bootstrap && !fastForward) {
    throw new MergeError(
      `首次接入要求接入分支包含最新的 ${mainRef}：在分支上 git merge ${mainRef} 或变基后重试`,
      "bootstrap_not_fast_forward",
    );
  }
  if (bootstrap) log(`[${label}] 首次接入：${mainRef} 上还没有门禁配置，按 ${branch} 提议的配置验证，交付前必须由人确认`);
  log(
    fastForward
      ? `[${label}] 可 fast-forward: ${mainCommit.slice(0, 10)} -> ${branchCommit.slice(0, 10)}`
      : `[${label}] 三方合并成功，结果 tree=${resultTree.slice(0, 12)}`,
  );

  const resultPaths = changedPaths(root, mainCommit, newHead);

  // 提交信息规则写坏的合并结果不能进主分支：合入后钩子会拒绝所有提交。放在人工确认之前，不让人确认一份不能用的配置。
  const ruleError = commitRuleErrorAt(root, newHead, { baseRef: mainCommit });
  if (ruleError) {
    throw new MergeError(
      `合并结果里的提交信息规则不能用，合入后所有提交都会被拒绝；在任务分支修正后重新 verify、review:\n  ${ruleError}`,
      "branch_commit_rule_invalid",
    );
  }

  // 风险：命中的信号各带自己的要求，取并集。
  // 要人确认的风险信号放在证据与评审之后核对，免得人确认了一份随后验证失败、改完又要重新确认的版本；
  // 拒绝信息里同时列出其他还没满足的人工项，让人一次处理完。
  const risk = assessRisk({ root, project, base: baseCommit, head: branchCommit });
  const when = label === "submit" ? "提交前" : "合并前";
  const subjects = confirmSubjects({ root, project, tree: resultTree, sensitive: risk.sensitivePaths });
  const gateConfirm = readDecision(root, subjects.gate.key);
  const riskConfirm = risk.confirmReasons.length > 0 ? readDecision(root, subjects.risk.key) : { ok: false };
  const confirmed = gateConfirm.ok;
  const riskConfirmed = riskConfirm.ok;
  const needsPlan = planEnforced(project.policy) && risk.reasons.length > 0;
  const planState = needsPlan
    ? approvalState({ root, branch, acceptanceText: showBlob(root, branchCommit, acceptancePath(project, branch)), at: branchCommit, checks: project.verify.checks })
    : { approved: true };
  const planGuidance = !planState.approved ? reapprovalGuidance({ root, branch }) : null;
  const alsoPending = (skip) =>
    [
      !planState.approved && planState.stale && skip !== "plan" ? `另外还差人确认授权材料（${risk.reasons.join("；")}）：${planState.reason}，${planGuidance ?? reapprovalGuidance({ root, branch })}` : null,
      !planState.approved && !planState.stale && skip !== "plan" ? `另外还差用户同意实施（${risk.reasons.join("；")}）：${planState.reason}，${planGuidance ?? `${agentAfterConsent("同意实施", `harness approve --branch ${branch} --yes --note "<用户原话>"`)}，用户无需执行命令`}` : null,
      risk.confirmReasons.length > 0 && !riskConfirmed && skip !== "confirm" ? `另外还差人确认高风险改动（${risk.confirmReasons.join("；")}）：Agent 先运行 harness confirm --branch ${branch} 展示摘要；${humanExecutes(`harness confirm --branch ${branch} --yes`)}` : null,
    ].filter(Boolean);
  // 门禁改动：需要人确认过这一版内容。
  const gate = gatePaths(project).flatMap((glob) => [glob]);
  const gateTouched = resultPaths.filter((path) => matchAny(path, gate));
  // 交付方式决定 Agent 能对远程做什么，它的变化不受 confirmOnGateChange 影响，一律要人确认。
  const before = bootstrap ? null : deliverySettings(project.config);
  let after;
  try {
    after = deliveryAt(root, newHead) ?? deliverySettings(undefined);
  } catch (error) {
    throw new MergeError(`合并结果里的交付设置无法解析: ${error.message}`, "delivery_invalid");
  }
  const change = deliveryChange(before, after);
  // 首次接入引入的是信任根本身，不受 confirmOnGateChange 开关影响，一律要人确认；风险信号要求的确认同样不受它影响。
  const gateNeedsConfirm = bootstrap || change.changed || (governance.confirmOnGateChange !== false && gateTouched.length > 0);
  const riskNeedsConfirm = !bootstrap && risk.confirmReasons.length > 0;
  if (gateNeedsConfirm) {
    // 门禁确认绑定门禁内容、交付设置与风险配置的摘要：这几项任何一处变化都会换成另一个键。
    if (!confirmed) {
      // merge 与 submit 共用这段核对，拒绝信息按调用方说清是哪一步之前要确认。
      const reason = bootstrap
        ? `首次接入会把这个分支里的门禁配置变成主分支的信任根，需要人在${when}确认一次。`
        : change.changed
          ? `本次改动改变了交付设置（${describeChange(change)}），需要人在${when}确认一次。`
          : `本次改动涉及门禁配置或规则(${gateTouched.length} 个文件)，需要人在${when}确认一次。`;
      const listed = (change.changed ? resultPaths.filter((path) => matchAny(path, [".harness/config.json"])) : gateTouched).slice(0, 12);
      throw new MergeError(
        [
          reason,
          ...(listed.length > 0 ? [`  ${listed.join("\n  ")}`] : []),
          ...(riskNeedsConfirm && !riskConfirmed ? risk.confirmReasons.map((item) => `  风险信号: ${item}`) : []),
          ...alsoPending("confirm"),
          `Agent 先运行 harness confirm --branch ${branch} 展示摘要。`,
          humanExecutes(`harness confirm --branch ${branch} --yes`),
          `Agent 不能代为确认；在 Claude Code 里可以让用户在输入框执行 ! .harness/bin/harness confirm --branch ${branch} --yes`,
          `确认后，${agentContinues(`harness ${label} --branch ${branch}`)}。`,
        ].join("\n"),
        "gate_change_unconfirmed",
      );
    }
    log(`[${label}] 门禁改动已确认(确认人: ${gateConfirm.record.by ?? "user"})`);
  }
  // 方案：写了核心契约、改了库表或改动超过阈值的任务，必须有用户的实施授权记录，且授权后验收清单没有再改。
  // 实时拦截只能约束走了方案流程的任务，这里兜住没写方案就直接做了大改动的情况。
  let approval = null;
  let revisions = [];
  if (needsPlan) {
    if (!planState.approved) {
      // 材料在授权后改过：实施已经拿到授权，这里只拦住交付，由人确认新内容后放行。
      if (planState.stale) {
        throw new MergeError(
          [
            `这次改动属于先方案后实施的任务（${risk.reasons.join("；")}），授权材料在授权后改过: ${planState.reason}`,
            `实施可以继续，${when}需要人针对新内容确认：${planGuidance ?? reapprovalGuidance({ root, branch })}`,
            `确认后，${agentContinues(`harness ${label} --branch ${branch}`)}。`,
            ...alsoPending("plan"),
          ].join("\n"),
          "plan_reconfirm",
        );
      }
      throw new MergeError(
        [
          `这次改动属于先方案后实施的任务（${risk.reasons.join("；")}），没有有效的实施授权: ${planState.reason}`,
          `先向用户说明方案（验收清单 ${acceptancePath(project, branch)}、行为说明与实施方案）。`,
          planGuidance ?? `${agentAfterConsent("明确同意实施该方案", `harness approve --branch ${branch} --yes --note "<用户原话>"`)}，用户无需执行命令。`,
          `${planGuidance ? "完成上述授权处理" : "记录授权"}后，${agentContinues(`harness ${label} --branch ${branch}`)}。用户没有同意时不要记录授权。`,
          ...alsoPending("plan"),
        ].join("\n"),
        "plan_unapproved",
      );
    }
    approval = redact(planState.record.note);
    log(`[${label}] 已有实施授权(依据: ${redact(planState.record.note)})`);
    // 授权后自主修订的内容由这里汇总给用户，摘要出错不影响授权判定与交付。
    try {
      revisions = formatRevisionSummary(revisionSummary({ root, record: planState.record, at: branchCommit }));
    } catch (error) {
      revisions = [`授权后修订摘要生成失败：${error.message}`];
    }
    for (const line of revisions) log(`[${label}] ${line}`);
  }
  const unresolved = unresolvedStop(root, branch, branchCommit);
  if (unresolved) log(`[${label}] 注意: 有会话在 ${unresolved.at} 没有上报阻塞就结束了（当时${unresolved.missing}），汇报时说明`);

  // 意图：行为变更应有验收清单。清单可来自分支本身，会标记来源。
  const intent = project.config.intent ?? {};
  const enforcing = intent.mode ?? "checklist";
  const acceptanceRel = acceptancePath(project, branch);
  const branchAcceptance = git(root, ["cat-file", "blob", `${branchCommit}:${acceptanceRel}`]);
  const mainAcceptance = git(root, ["cat-file", "blob", `${mainRef}:${acceptanceRel}`]);
  const hasAcceptance = branchAcceptance.status === 0 || mainAcceptance.status === 0;
  if (enforcing === "required" && !hasAcceptance) {
    throw new MergeError(
      `本任务缺少验收清单: ${acceptanceRel}\n先写清单并提交，它会被独立评审用来核对需求符合度。`,
      "intent_missing",
    );
  }
  if (enforcing !== "off" && !hasAcceptance) {
    log(`[${label}] 注意: 没有验收清单，独立评审只能评工程质量，需求符合度会记为 unknown`);
  }

  // 证据：优先复用，只重跑被 main 前进波及的检查。合并与提交都要有绑定任务提交的证据。
  let evidenceRecord = null;
  let reviewRecord = null;
  if (policy.requireEvidence !== false) {
    let evidence = readRecord(root, EVIDENCE_KIND, branchCommit);
    let review = readRecord(root, REVIEW_KIND, branchCommit);
    const reuse = evidence.ok
      ? reuseDecision({ project, root, evidence: evidence.record, mainCommit })
      : { evidenceReusable: false, rerunChecks: [], configChanged: false };

    const requiredDefinitions = requiredEvidenceDefinitions({
      project,
      root,
      branch,
      at: newHead,
      acceptanceText: showBlob(root, newHead, acceptancePath(project, branch)) ?? "",
    });
    const hasRequiredEvidence = requiredDefinitions.requirements.some((item) => item.phase === "pre-merge") || requiredDefinitions.problems.length > 0;
    if (evidence.ok && reuse.evidenceReusable && !hasRequiredEvidence) {
      log(
        `[${label}] 复用已验证证据: 主分支新增改动未触及任何已执行的检查` +
          (evidence.record.reusedChecks?.length ? `(其中 ${evidence.record.reusedChecks.length} 项为再复用)` : ""),
      );
    } else {
      if (evidence.ok && hasRequiredEvidence) log(`[${label}] 按实际集成结果重新核对必需外部证据，未受影响的自动检查继续复用`);
      else if (evidence.ok && reuse.configChanged) log(`[${label}] 检查配置在验证之后有变化，按当前配置重新验证`);
      else if (evidence.ok) log(`[${label}] 主分支改动波及 ${reuse.rerunChecks.join(", ") || "多项检查"}，重新验证`);
      else log(`[${label}] 没有针对该分支的验证证据(${evidence.reason})，先验证`);
      const outcome = await verify({ cwd: root, head: newHead, recordKey: branchCommit, base: mainRef, gateBranch: branch, log });
      for (const item of outcome.notExecuted) {
        if (evidence.record?.attested?.some((previous) => previous.id === item.id)) {
          log(`[${label}] 外部证据 ${item.id} 已过期，已记为未执行：${item.reason}`);
        }
      }
      if (outcome.status !== "passed") {
        throw new MergeError(`验证未通过(${outcome.status})，已拒绝`, "verify_failed");
      }
      evidence = readRecord(root, EVIDENCE_KIND, branchCommit);
      review = readRecord(root, REVIEW_KIND, branchCommit);
    }

    if (!evidence.ok || evidence.record.status !== "passed") {
      throw new MergeError(`证据无效: ${evidence.reason ?? evidence.record.status}`, "evidence_invalid");
    }
    evidenceRecord = evidence.record;
    try {
      assertRequiredEvidence({
        project,
        root,
        branch,
        at: newHead,
        acceptanceText: showBlob(root, newHead, acceptancePath(project, branch)) ?? "",
        evidence: evidence.record,
        head: newHead,
      });
    } catch (error) {
      throw new MergeError(`必需证据不完整(${error.code})：\n${error.message}`, "evidence_incomplete");
    }

    if (policy.requireReview !== false) {
      // 不只信 verdict：记录里存在阻断级发现时，即使评审写了 approve 也不能放行。
      const blocking = review.ok ? (review.record.blocking ?? []) : [];
      const reviewReusable =
        review.ok &&
        review.record.verdict === "approve" &&
        review.record.reviewedCommit === branchCommit &&
        blocking.length === 0 &&
        !chunkedRecordProblem(review.record);
      if (reviewReusable) {
        const stale = reviewStaleFiles({ root, review: review.record, mainCommit, branchCommit });
        if (stale.length > 0) {
          throw new MergeError(
            [
              `主分支在评审之后改了本分支也改过的文件（${stale.length} 个），合并结果里这些文件的内容没有经过评审:`,
              `  ${stale.slice(0, 12).join("\n  ")}`,
              `在任务分支上 git merge ${mainRef}（或变基到 ${mainRef}）并提交，再重新运行 harness verify 与 harness review --branch ${branch}`,
            ].join("\n"),
            "review_stale",
          );
        }
        log(`[${label}] 复用该分支已通过的独立评审，评审者: ${reviewerSummary(review.record)}`);
      } else {
        // 连续拒绝到阈值后，人在自己的终端记录的豁免可以替代这一份被拒的评审；豁免按提交绑定，
        // 主分支无关的前进不改变交付内容，只有两边改了同一批文件才需要重新核对。
        const waived = reviewWaiverState({ root, branch, branchCommit, mainCommit });
        if (waived.usable) {
          log(`[${label}] 该分支的独立评审已由人豁免（${waived.waiver.by}，连续 ${waived.waiver.rejectedRounds} 轮未通过），不再要求评审通过`);
        } else if (waived.waiver) {
          throw new MergeError(
            `独立评审已被人工豁免，但豁免不再覆盖当前交付：${waived.reason}。由人重新运行 harness review waive --branch ${branch} 预览并确认后即可继续，不需要再补评`,
            "review_waiver_stale",
          );
        } else {
          const stall = branchReviewStall({ root, branch, mainRef, config: project.config.review ?? {}, review });
          const guidance = stall
            ? `${describeReviewStall(stall)}；${stalledReviewGuidance({ branch, branchCommit, stall })}`
            : `${review.ok ? "修复后重新运行" : "运行"} harness review --branch ${branch}`;
          throw new MergeError(
            review.ok
              ? `独立评审未通过：${chunkedRecordProblem(review.record) ?? review.record.verdict}，不能继续。${guidance}`
              : `缺少对该分支的独立评审: ${review.reason}。${guidance}`,
            review.ok ? "review_blocked" : "review_missing",
          );
        }
      }
      reviewRecord = review.ok ? review.record : reviewRecord;
    }
  }

  if (risk.observed.length > 0) log(`[${label}] 风险观察（不拦截）: ${risk.observed.join("；")}`);

  // 风险确认：证据与评审都通过之后再请人确认，确认绑定的是命中的敏感路径在这一版合并结果里的内容。
  if (riskNeedsConfirm) {
    if (!riskConfirmed) {
      throw new MergeError(
        [
          `本次改动命中高风险信号，验证与评审已通过，需要人在${when}确认一次。`,
          ...risk.confirmReasons.map((item) => `  风险信号: ${item}`),
          `Agent 先运行 harness confirm --branch ${branch} 展示摘要。`,
          humanExecutes(`harness confirm --branch ${branch} --yes`),
          `Agent 不能代为确认；在 Claude Code 里可以让用户在输入框执行 ! .harness/bin/harness confirm --branch ${branch} --yes`,
          `确认后，${agentContinues(`harness ${label} --branch ${branch}`)}。`,
        ].join("\n"),
        "risk_unconfirmed",
      );
    }
    log(`[${label}] 风险改动已确认(${risk.confirmReasons.join("；")}；确认人: ${riskConfirm.record.by ?? "user"})`);
  }

  return {
    bootstrap,
    mainRef,
    mainCommit,
    branchCommit,
    baseCommit,
    fastForward,
    resultTree,
    newHead,
    resultPaths,
    gateTouched,
    delivery: { before, after, changed: change.changed },
    evidence: evidenceRecord,
    postMergeChecks: evidenceRecord?.postMerge ?? [],
    review: reviewRecord,
    approval,
    revisions,
    risk: { tier: risk.tier, confirmReasons: risk.confirmReasons, observed: risk.observed },
  };
}

export function describeChange(change) {
  return `${describeDelivery(change.before)} -> ${describeDelivery(change.after)}`;
}

function checkMainTarget({ project, mainRoot, mainCommit, resultTree, label, log }) {
  const { problems, notice } = mainWorktreeReadiness(project, mainRoot, { mainCommit, resultTree });
  if (problems.length > 0) throw new MergeError(problems[0], "main_not_ready");
  if (notice) log(`[${label}] ${notice}`);
}

function indexMatches(root, commit) {
  return git(root, ["diff", "--cached", "--quiet", "--no-ext-diff", "--ignore-submodules=none", commit, "--"]).status === 0;
}

function checkoutMatches(root, commit) {
  return indexMatches(root, commit) &&
    git(root, ["diff", "--quiet", "--no-ext-diff", "--ignore-submodules=none", "--"]).status === 0;
}

function restoreBootstrapCheckout(root, mainCommit, newHead) {
  if (resolveCommit(root, "HEAD") !== mainCommit) return "主 Worktree 的 HEAD 已变化，未自动恢复，请先核对状态。";
  if (indexMatches(root, mainCommit)) return null;
  // 引用钩子拒绝前 Git 可能已检出目标。只反向检出这份确定的索引，不覆盖钩子或其他进程留下的改动。
  if (!checkoutMatches(root, newHead)) {
    return "主 Worktree 的索引或文件与预期检出结果不一致，未自动恢复，请先核对状态。";
  }
  const { conflict } = mainCheckoutFiles(root, { mainCommit: newHead, resultTree: mainCommit });
  if (conflict) return `未自动恢复检出内容：${conflict}`;
  const undo = git(root, ["read-tree", "-m", "-u", newHead, mainCommit]);
  return undo.status === 0 ? null : `未能恢复检出内容，请先核对状态：${undo.stderr.trim()}`;
}

/**
 * 把主分支更新到合并结果。bootstrap 走 git merge --ff-only，让随分支入库的钩子先落在工作区；
 * 其余场景用带合并令牌的 update-ref 加 read-tree，令牌由 harness merge 与 harness sync 生成。
 */
export function advanceMain({ project, mainRoot, mainRef, mainCommit, newHead, resultTree, bootstrap, branch, log = console.error }) {
  checkMainTarget({ project, mainRoot, mainCommit, resultTree, label: branch ? "merge" : "sync", log });
  if (bootstrap) {
    // 首次接入用快进合并：git 先检出新文件再更新引用，随分支入库的钩子（例如 husky）此时已是新内容。
    // 共用钩子目录里的原有主分支保护如果没有被接管，会在这里拒绝，报错给出处理方式。
    if (resolveCommit(mainRoot, "HEAD") !== mainCommit) throw new MergeError(`${mainRef} 在合并过程中前进了，重新运行 harness merge`, "main_moved");
    const ff = git(mainRoot, ["merge", "--ff-only", "--no-overwrite-ignore", "--no-edit", newHead]);
    if (ff.status !== 0) {
      const restoreProblem = restoreBootstrapCheckout(mainRoot, mainCommit, newHead);
      throw new MergeError(
        [
          `快进 ${mainRef} 失败: ${(ff.stderr || ff.stdout).trim().split("\n").slice(-6).join("\n")}`,
          ...(restoreProblem ? [restoreProblem] : []),
          "如果是原有的主分支保护拒绝了这次更新：在接入分支重新运行 harness init --take-over 由 harness 接管，提交后重新验证、确认并合并；",
          "或者按原有工具自己的方式合入这个分支。",
        ].join("\n"),
        "bootstrap_update_refused",
      );
    }
  } else {
    const update = run(
      "git",
      ["update-ref", "-m", `harness ${branch ? `merge ${branch}` : "sync"}`, `refs/heads/${mainRef}`, newHead, mainCommit],
      { cwd: mainRoot, env: { ...process.env, [MERGE_TOKEN_ENV]: mainUpdateToken(mainCommit, newHead) } },
    );
    if (update.status !== 0) throw new MergeError(`更新 ${mainRef} 失败: ${update.stderr.trim()}`);

    let checkoutProblem;
    try {
      // 引用钩子可能改变索引或本机文件；HEAD 已指向目标，索引和已跟踪文件仍应匹配旧提交。
      checkoutProblem = !checkoutMatches(mainRoot, mainCommit)
        ? "主 Worktree 的索引或已跟踪文件在更新引用期间变化"
        : mainCheckoutFiles(mainRoot, { mainCommit, resultTree }).conflict;
      if (!checkoutProblem) {
        const sync = git(mainRoot, ["read-tree", "-m", "-u", mainCommit, newHead]);
        if (sync.status !== 0) checkoutProblem = sync.stderr.trim() || `git read-tree 失败(exit ${sync.status})`;
      }
    } catch (error) {
      checkoutProblem = error.message;
    }
    if (checkoutProblem) {
      const rollback = git(mainRoot, ["update-ref", "-m", "harness rollback", `refs/heads/${mainRef}`, mainCommit, newHead], {
        env: { ...process.env, [MERGE_TOKEN_ENV]: mainUpdateToken(newHead, mainCommit) },
      });
      const state = rollback.status === 0 ? `已回退 ${mainRef}` : `未能回退 ${mainRef}，请先核对状态: ${rollback.stderr.trim()}`;
      throw new MergeError(`主 Worktree 同步文件失败，${state}: ${checkoutProblem}`, "worktree_sync_failed");
    }
  }

  const mainTree = treeOf(mainRoot, "HEAD");
  if (mainTree !== resultTree) throw new MergeError(`更新后 ${mainRef} 的 tree 与预期不一致`, "tree_mismatch");
  const tracked = mainTrackedChanges(mainRoot);
  if (tracked) throw new MergeError(`更新后主 Worktree 有已跟踪文件改动:\n${tracked}`, "worktree_dirty");
}

/**
 * 主分支更新之后要做的事：入口变化时刷新本机安装、列出客户端那一侧的动作、执行合并后命令。
 * label 只影响日志前缀，merge 与 sync 共用同一段逻辑。
 */
export function afterMainUpdate({ project, root, mainRoot, resultPaths, bootstrap, hooksDirBefore, policy, log, label, branch = null }) {
  let refresh = null;
  if (bootstrap || entryTouched(resultPaths, project)) {
    const shim = join(mainRoot, ".harness", "bin", "harness");
    if (existsSync(shim)) {
      const result = run(shim, ["install", "--local"], { cwd: mainRoot });
      refresh = { exit: result.status };
      const hooksPathLine = result.stdout.split("\n").find((line) => line.includes("core.hooksPath"));
      if (hooksPathLine) log(`[${label}] ${hooksPathLine.trim()}`);
      if (result.status !== 0) log(`[${label}] 注意: 刷新本机钩子失败(exit ${result.status})，在主 Worktree 运行 harness install --local: ${result.stderr.trim().slice(-300)}`);
      const tracked = mainTrackedChanges(mainRoot);
      if (tracked) log(`[${label}] 注意: 刷新后主 Worktree 出现已跟踪文件改动，说明分支里的入口不是用当前版本生成的:\n${tracked}`);
    }
  }
  const notes = followUps({ mainRoot, changed: resultPaths, bootstrap, hooksDirBefore });

  let postMerge = null;
  if (Array.isArray(policy.postMergeCommand) && policy.postMergeCommand.length > 0) {
    const [cmd, ...args] = policy.postMergeCommand;
    log(`[${label}] 执行合并后同步: ${policy.postMergeCommand.join(" ")} (主 Worktree)`);
    const post = run(cmd, args, { cwd: mainRoot });
    postMerge = { exit: post.status, tail: (post.stdout + post.stderr).split("\n").slice(-20).join("\n") };
    if (post.status !== 0) {
      appendLedger(root, { event: `${label}.post_failed`, branch, exit: post.status });
      throw new MergeError(
        `主分支已经更新，但合并后同步失败(exit ${post.status})，不得启动服务，也不得宣称完成:\n${postMerge.tail}`,
        "post_merge_failed",
      );
    }
  }
  return { refresh, notes, postMerge };
}

/**
 * 这次合并会不会推送、推送到哪个远程。只看合并前主分支上的交付设置：
 * 开启推送的那次合并读到的还是 push 为 false，不推；合并结果关闭推送、换远程的合并同样不推。
 * merge 用它决定推送，status 与收尾检查用它说明“合并后会推送到哪里”，两边判定保持同一份。
 */
export function mergePushTarget({ bootstrap, before, after }) {
  if (bootstrap) return null;
  const pinned = before ?? deliverySettings(undefined);
  return pinned.mode === "local" && pinned.push && sameDelivery(pinned, after) ? { remote: pinned.remote } : null;
}

/** 推送前先看远程主分支：它必须已经包含在本地主分支里，否则合并后推不上去，本地与远程会分叉。 */
function preflightPush({ root, remote, mainRef, mainCommit }) {
  let relay;
  try {
    relay = fetchRemoteMain({ root, remote, mainRef, run });
  } catch (error) {
    throw new MergeError(`${error.message}\n本项目开启了 delivery.push，合并后要推送主分支，所以先确认远程可访问；本地主分支保持原样。`, error.code ?? "fetch_failed");
  }
  const remoteMain = resolveCommit(root, relay);
  if (remoteMain !== mainCommit && !isAncestor(root, remoteMain, mainCommit)) {
    const behind = isAncestor(root, mainCommit, remoteMain);
    throw new MergeError(
      [
        `${remote}/${mainRef}(${remoteMain.slice(0, 10)}) 有本地 ${mainRef}(${mainCommit.slice(0, 10)}) 没有的提交，现在合并后无法推送，本地与远程会分叉。`,
        behind ? `先运行 harness sync 把本地 ${mainRef} 快进到远程，再重新 merge；本地主分支保持原样。` : `${divergedGuidance({ remote, mainRef })}\n本地主分支保持原样。`,
      ].join("\n"),
      "not_fast_forward",
    );
  }
  return { remote, previous: remoteMain };
}

/** 主分支已更新、合并后命令也成功之后，把核对过的提交推到远程；失败不回滚本地合并，由人处理。 */
function publishMain({ root, mainRef, newHead, plan, branch, log }) {
  const { remote, previous } = plan;
  const current = resolveCommit(root, mainRef);
  if (current !== newHead) {
    appendLedger(root, { event: "merge.push_skipped", branch, head: newHead, current });
    throw new MergeError(
      `合并后 ${mainRef} 已不是核对过的提交(${newHead.slice(0, 10)} -> ${current.slice(0, 10)})，没有推送；由人确认 ${mainRef} 的状态后再推送。`,
      "push_skipped",
    );
  }
  try {
    const result = pushMain({ root, remote, mainRef, commit: newHead, previous, run });
    appendLedger(root, { event: "merge.pushed", branch, head: newHead, remote, recovered: Boolean(result.recovered) });
    log(`[merge] 已推送 ${mainRef} 到 ${remote}（${newHead.slice(0, 12)}）`);
    return { pushed: true, remote, head: newHead };
  } catch (error) {
    appendLedger(root, { event: "merge.push_failed", branch, head: newHead, remote, code: error.code ?? "push_failed", remoteState: error.remoteState ?? "unknown" });
    throw new MergeError(error.message, error.code ?? "push_failed");
  }
}

export async function mergeTask({ cwd, branch, dryRun = false, log = console.error }) {
  if (!branch) throw new MergeError("必须指定要合并的任务分支: --branch <name>");
  // 锁外这次加载只用来定位仓库根、主分支名与分支是否存在；判定用的完整配置在锁内按当前主分支重新加载。
  const preProject = loadGateProject(cwd, { branch });
  const root = preProject.root;
  if (branch === mainBranch(preProject)) throw new MergeError("不能把主分支合并到自身");
  if (!refExists(root, branch)) throw new MergeError(`分支不存在: ${branch}`);

  const mainRoot = mainWorktreeRoot(root);
  // 等待时长取主分支上当前配置的值：它只影响重试节奏，不参与门禁判定，所以先于锁读取。
  const lockWait = lockWaitSettings(mainCommitConfig(root));
  if (lockWait.fallback) log(`[merge] merge.lockWaitSeconds 配置无效，按默认 ${DEFAULT_LOCK_WAIT_SECONDS} 秒等待`);
  const release = acquireLock(root, { waitSeconds: lockWait.seconds, log, label: "merge" });
  try {
    // 配置在锁内重新加载，并绑定到此刻的主分支提交：等待锁期间主分支可能已经前进，不能用锁外读到的配置决定这次合并。
    // 核对期间主分支再被推进时，按新提交重新加载后重放一次核对。
    let project = loadGateProject(cwd, { branch });
    const mainRef = mainBranch(project);

    // 远程交付下主分支只由 harness sync 快进；本地再合并会与远程分叉，之后 submit 也会因基线不一致被拒绝。
    // 按新基线重放后会再核对一次：核对期间主分支可能切换了交付方式。
    const refuseRemote = () => {
      const delivery = deliverySettings(project.config);
      if (delivery.mode !== "remote") return;
      throw new MergeError(
        [
          `当前是远程交付（${delivery.provider}，远程 ${delivery.remote}），不合并到本地主分支。`,
          `改为运行 harness submit --branch ${branch}，由平台合并；平台合入后用 harness sync 更新本地主分支。`,
        ].join("\n"),
        "delivery_remote",
      );
    };
    refuseRemote();

    ensureMainReady(project, mainRoot);

    // 项目接管了钩子目录时，core.hooksPath 可能被旧分支里的工具改走（例如 husky 的 prepare 在依赖安装时改回自己的目录），
    // 指向不存在的目录时 git 静默跳过钩子。更新主分支前改回来，主分支保护按主 Worktree 里确认过的钩子执行。
    const hooks = gitHooksConfig(project.config);
    if (hooks) {
      const healed = ensureHooksPath({ root: mainRoot, hooks });
      if (healed.state === "switched") log(`[merge] core.hooksPath 被改成了 ${healed.previous ?? "(未设置)"}，已改回 ${healed.target}`);
    }

    // 主分支在核对期间前进时按新基线重新核对一次：本地主分支的写入被合并锁串行化，
    // 这里看到的前进只可能来自不经过这把锁的操作（例如绕过门禁的直接提交），重放一次通常即可；
    // 连续前进才交回给重新运行 merge。重放后确认记录按新的合并结果里的门禁内容摘要核对，不会复用旧基线的确认。
    let gates = await checkGates({ project, root, branch, log });
    if (!dryRun && resolveCommit(root, mainRef) !== gates.mainCommit) {
      // 配置、规则与检查都来自主分支，基线变了要按新提交重新加载，不能沿用旧基线的门禁定义。
      const fresh = () => {
        project = loadGateProject(cwd, { branch, at: resolveCommit(root, mainRef) });
        ensureMainReady(project, mainRoot);
      };
      log(`[merge] 主分支在核对期间前进(${gates.mainCommit.slice(0, 10)} -> ${resolveCommit(root, mainRef).slice(0, 10)})，按新基线重新核对`);
      fresh();
      refuseRemote();
      gates = await checkGates({ project, root, branch, log });
      if (resolveCommit(root, mainRef) !== gates.mainCommit) {
        throw new MergeError(
          `${mainRef} 在合并过程中连续前进(${gates.mainCommit.slice(0, 10)} -> ${resolveCommit(root, mainRef).slice(0, 10)})，重新运行 harness merge 即可复用已有证据`,
          "main_moved",
        );
      }
      log("[merge] 按新基线重新核对完成，继续合入");
    }
    // 合并后的步骤（advanceMain、afterMainUpdate）用重放后重新加载的这份配置。
    const bootstrap = Boolean(project.bootstrap);
    const policy = project.config.merge ?? {};
    const { mainCommit, branchCommit, fastForward, resultTree, newHead, resultPaths, gateTouched } = gates;
    // 推送计划在 dry-run 时也算出来，只报告不推送、不做远程预检。
    const plannedTarget = mergePushTarget({ bootstrap, before: deliveryAt(root, mainCommit), after: gates.delivery.after });
    if (dryRun) {
      // dry-run 只报告，不重放也不因核对期间主分支前进而拒绝；正式合并会在更新前按新基线重放。
      checkMainTarget({ project, mainRoot, mainCommit, resultTree, label: "merge", log });
      log("[merge] dry-run: 全部门禁通过，未更新主分支");
      return { dryRun: true, mainRef, fastForward, newHead, resultTree, gateTouched, pushTarget: plannedTarget, postMergeChecks: gates.postMergeChecks };
    }

    // 推送只看合并前主分支上的交付设置：开启推送的那次合并读到的还是 push 为 false，不推；
    // 合并结果里关闭推送、换远程的合并同样不推，授权以人确认过的配置为准。设置必须来自这次核对的基线提交。
    const pinned = deliveryAt(root, mainCommit) ?? deliverySettings(undefined);
    if (!sameDelivery(pinned, gates.delivery.before ?? pinned)) {
      throw new MergeError(`${mainRef} 上的交付设置在合并过程中变了，重新运行 harness merge 即可复用已有证据`, "main_moved");
    }
    const target = mergePushTarget({ bootstrap, before: pinned, after: gates.delivery.after });
    const pushPlan = target ? preflightPush({ root, remote: target.remote, mainRef, mainCommit }) : null;

    // 主分支更新之前写下合并后验收义务：合并没有真正完成时分支顶端不是主分支的祖先，义务不会到期。
    writeObligations({ root, branch, tip: branchCommit, items: gates.postMergeChecks });
    advanceMain({ project, mainRoot, mainRef, mainCommit, newHead, resultTree, bootstrap, branch, log });

    appendLedger(root, { event: "merge", branch, taskId: `${branch}@${gates.review?.baseCommit ?? gates.baseCommit}`, fastForward, head: newHead, tree: resultTree, base: mainCommit, bootstrap, riskObserved: gates.risk.observed });
    log(`[merge] ${mainRef} 已更新到 ${newHead.slice(0, 12)}`);

    const { refresh, notes, postMerge } = afterMainUpdate({
      project,
      root,
      mainRoot,
      resultPaths,
      bootstrap,
      hooksDirBefore: gitHooksConfig(project.config)?.hooksDir ?? null,
      policy,
      log,
      label: "merge",
      branch,
    });

    const push = pushPlan ? publishMain({ root, mainRef, newHead, plan: pushPlan, branch, log }) : null;

    await autoCleanDelivered({ cwd: mainRoot, branch, mainRef, log });

    // 默认保留任务 Worktree；启用 autoClean 时也只在本次任务的严格安全条件满足后清理。
    try {
      const own = worktreeEntries(mainRoot).find((entry) => entry.branch === branch);
      const leftover = leftoverWorktrees({ root: mainRoot, mainRef }).length;
      if (own || leftover > 0) {
        log(`[merge] ${own ? `任务 Worktree 保留在 ${own.path}；` : ""}已合并但还没清理的 Worktree 有 ${leftover} 个，需要时运行 harness worktree clean 预览后清理`);
      }
    } catch {
      // 只是提示，读不到 Worktree 列表不影响合并结果。
    }
    // 放在日志末尾：Agent 常用 tail 截取输出，开头那行评审者摘要会被截掉。
    if (gates.review) log(`[merge] 汇报时写一行代码评审的评审者: ${reviewerSummary(gates.review)}`);

    return { dryRun: false, mainRef, bootstrap, fastForward, newHead, resultTree, gateTouched, postMerge, postMergeChecks: gates.postMergeChecks, refresh, push, followUps: notes };
  } finally {
    release();
  }
}

export { writeRecord };
