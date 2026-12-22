import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { acceptancePath, loadGateProject, loadGuardProject } from "../lib/config.mjs";
import { matchAny } from "../lib/glob.mjs";
import { changedPaths, git, gitOk, showBlob, worktreeEntries } from "../lib/git.mjs";
import { appendLedger } from "../lib/store.mjs";
import { listEscalations } from "../escalate/escalate.mjs";
import { approvalRecord, approvalState, planDirGlobs } from "../plan/plan.mjs";
import { formatProgress, nextStageStep, stageProgress } from "../plan/stages.mjs";
import { branchStatus } from "../status.mjs";
import { bindingProblem, escalationBinding } from "../escalate/binding.mjs";
import { readSession, saveSession } from "./session.mjs";

// 收尾检查：Agent 要结束一轮回复时，核对本会话推进过的任务是否已经交付，没有交付又没有上报阻塞就让它接着做。
// 只拦 Agent 自己能接着做的步骤；等用户授权、等人工确认这类要人做的事不拦。

// Agent 能自己接着做的阻塞项，按交付流程的先后排列，第一项决定提示的下一步。
// 提交信息规则与提交信息排在最前：规则决定提交信息合不合规，改写提交会让后面的证据与评审全部作废，要先改完再往下走。
const AGENT_STEPS = [
  "branch_commit_rule_invalid",
  "bad_commit_message",
  "bad_branch_name",
  "evidence_failed",
  "evidence_missing",
  "evidence_incomplete",
  "review_rejected",
  "review_stale",
  "review_missing",
  "acceptance_missing",
];

// 门禁只差验证或评审时，分支可能还在实施中，验收清单没做完就不该先验证。
const IMPLEMENTING_STEPS = new Set(["evidence_missing", "review_missing"]);

// 同一进展指纹最多拦截的次数，超过后放行并通知用户，避免把会话困在循环里。
const IDLE_BLOCKS_DEFAULT = 3;

/** 读取 stop.idleBlocks：正整数有效；没配置用缺省值；配置了但不是正整数（包括 stop 不是对象）时按缺省值处理并标记回退。 */
export function idleBlocksSetting(config) {
  const stop = config?.stop;
  if (stop === undefined) return { limit: IDLE_BLOCKS_DEFAULT, fallback: false };
  if (stop === null || typeof stop !== "object" || Array.isArray(stop)) return { limit: IDLE_BLOCKS_DEFAULT, fallback: true };
  if (!("idleBlocks" in stop)) return { limit: IDLE_BLOCKS_DEFAULT, fallback: false };
  const value = stop.idleBlocks;
  if (Number.isInteger(value) && value >= 1) return { limit: value, fallback: false };
  return { limit: IDLE_BLOCKS_DEFAULT, fallback: true };
}

function nextStep(code, { branch, mainRef, evidenceNextStep, reviewLimit, steps }) {
  const review = !reviewLimit && steps.find((step) => step.id === "review")?.state !== "skip" ? "、harness review" : "";
  switch (code) {
    case "branch_commit_rule_invalid":
      return `修正 .harness/policy.json 的 commit-message 规则（与 config.json 的旧字段只留一处）并提交，再重新 harness verify${review} --branch ${branch}`;
    case "bad_commit_message":
      return `在任务分支改写不符合规范的提交信息（git commit --amend 或变基），再重新 harness verify${review} --branch ${branch}`;
    case "bad_branch_name":
      return "按 .harness/policy.json 的 branch-name 规则修正任务分支名称并核对验收清单路径，再运行 harness status --branch <修正后的分支名>；已有证据与评审仍有效时可复用";
    case "evidence_failed":
      return evidenceNextStep || `修好失败的检查后运行 harness verify --branch ${branch}`;
    case "evidence_missing":
      return `harness verify --branch ${branch}`;
    case "evidence_incomplete":
      return `按 status 列出的检查 ID 补验并用 harness attest 登记，再重新 harness verify${review} --branch ${branch}`;
    case "review_rejected":
      return `按评审发现修复并提交，再重新 harness verify、harness review --branch ${branch}`;
    case "review_stale":
      return `在任务分支上 git merge ${mainRef} 并提交，再重新 harness verify、harness review --branch ${branch}`;
    case "review_missing":
      return `harness review --branch ${branch}`;
    case "acceptance_missing":
      return "补写验收清单并提交到任务分支";
    default:
      return `harness status --branch ${branch}`;
  }
}

/** 只认当前 SHA 与待验收义务快照，旧的无 head 上报保守视为过期。 */
function escalatedAtBinding(branch, binding, escalations) {
  if (!binding.head) return false;
  const keys = binding.obligations;
  return escalations.some((item) =>
    item.context?.bindingStatus !== "unbound" && item.context?.branch === branch && item.context.head === binding.head &&
    JSON.stringify(item.context.obligations ?? []) === JSON.stringify(keys),
  );
}

function humanResult(branch, text, summary) {
  return { branch, human: text, ...(summary && { summary }) };
}

/** 任务 Worktree 里没有提交的改动（含未跟踪文件），按仓库相对路径列出。 */
function dirtyPaths(path) {
  if (!path) return [];
  const entries = git(path, ["status", "--porcelain", "-z", "--untracked-files=all"]).stdout.split("\0");
  const paths = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    // 改名与复制在下一项给出原路径，跳过。
    if (/^[RC]/.test(entry)) i += 1;
  }
  return paths;
}

/**
 * 只写了方案目录里的材料、还没有实施授权：先方案后实施的任务交出方案后停下等用户同意，正是规则要求的。
 * 改动全部落在验收清单与实施方案所在的目录里才算，已经动了代码的不算。
 */
function awaitingApproval({ root, branch, status, worktree, dirty }) {
  let project;
  try {
    project = loadGateProject(root, { branch });
  } catch {
    return false;
  }
  const committed = status.merged ? [] : changedPaths(root, git(root, ["merge-base", status.mainCommit, status.branchCommit]).stdout.trim(), status.branchCommit);
  const paths = [...new Set([...committed, ...dirty])];
  if (paths.length === 0) return false;
  const acceptance = acceptancePath(project, branch);
  const dirs = planDirGlobs(project.config);
  if (!paths.every((path) => path === acceptance || matchAny(path, dirs))) return false;
  const file = worktree ? join(worktree, acceptance) : null;
  const text = file && existsSync(file) ? readFileSync(file, "utf8") : showBlob(root, status.branchCommit, acceptance);
  const contractPath = approvalRecord(root, branch)?.contractPath;
  const contractFile = worktree && contractPath ? join(worktree, contractPath) : null;
  const contractText = contractFile ? (existsSync(contractFile) ? readFileSync(contractFile, "utf8") : null) : undefined;
  const state = approvalState({ root, branch, acceptanceText: text, contractText, checks: project.verify.checks });
  return !state.approved && !state.stale;
}

/** 分支已被删除（例如合并后清理了 Worktree）时，只要还有到期而未登记的合并后验收义务，就仍然要接着做。 */
function missingBranchOwed({ root, branch, status, escalations }) {
  const mainCommit = gitOk(root, ["rev-parse", "--verify", `${status.mainRef}^{commit}`]);
  const binding = escalationBinding(root, branch, mainCommit);
  const open = binding.pending;
  if (open.length === 0) return null;
  if (escalatedAtBinding(branch, binding, escalations)) return humanResult(branch, "已上报合并后验收阻塞，等待人工答复");
  const item = open[0];
  return {
    branch,
    status,
    dirty: [],
    missing: `合并后验收待完成：${[...new Set(open.map((entry) => entry.checkId))].join("、")}`,
    summary: "合并后验收待完成",
    next: `${item.howToVerify}；成功后运行 harness attest --branch ${branch} --check ${item.checkId} --command "<实际命令>" --report <报告>`,
  };
}

/** 判断一个分支还欠什么。返回 null 表示不需要 Agent 接着做；要人处理的事返回 { branch, human }。 */
function owedBy({ project, root, branch, escalations, worktrees, sessionBranches }) {
  const status = branchStatus({ cwd: root, branch });
  if (status.codes.includes("branch_missing")) {
    // 合并后清理掉的阶段分支：先看合并后验收，再看所属方案的下一阶段。
    const pending = missingBranchOwed({ root, branch, status, escalations });
    if (pending && !pending.human) return pending;
    const mainCommit = gitOk(root, ["rev-parse", "--verify", `${status.mainRef}^{commit}`]);
    const gone = { ...status, mainCommit };
    return stageOwed({ project, root, branch, status: gone, sessionBranches, owed: (missing, next, summary) => ({ branch, status: gone, dirty: [], missing, next, summary }) }) ?? pending;
  }
  const worktree = worktrees.get(branch) ?? null;
  const dirty = dirtyPaths(worktree);
  // 方案交出后停下等用户同意实施，正是规则要求的；已经动了代码却从没授权时，同样要等用户。
  // 材料在授权后改过不算等用户起步：awaitingApproval 已把这种状态排除，实施可以继续。
  if (status.codes.includes("plan_unapproved") || awaitingApproval({ root, branch, status, worktree, dirty })) {
    return humanResult(branch, "方案已交，等你同意实施");
  }
  const candidates = escalations.filter((item) => item.context?.branch === branch && item.context?.bindingStatus !== "unbound" && typeof item.context?.head === "string");
  if (candidates.length > 0) {
    const binding = escalationBinding(root, branch, status.mainCommit);
    if (binding.head === status.branchCommit && escalatedAtBinding(branch, binding, candidates)) {
      return humanResult(branch, "已上报阻塞，等待人工答复");
    }
  }
  const owed = (missing, next, summary) => ({ branch, status, dirty, missing, next, ...(summary && { summary }) });
  // 分支已经在主分支里，但 Worktree 里还有没提交的改动：典型情况是新分支上改了文件就结束了。
  if (status.merged) {
    if (status.postMerge?.pending.length > 0) {
      const item = status.postMerge.pending[0];
      return owed(`合并后验收待完成：${status.postMerge.pending.map((entry) => entry.id).join("、")}`, `${item.howToVerify}；成功后运行 harness attest --branch ${branch} --check ${item.id} --command "<实际命令>" --report <报告>`, "合并后验收待完成");
    }
    if (dirty.length > 0) {
      const sample = dirty.slice(0, 3).join("、") + (dirty.length > 3 ? " 等" : "");
      return owed(`任务 Worktree 里有 ${dirty.length} 个文件没有提交（${sample}）`, `属于本任务的提交后按 harness status --branch ${branch} 的提示验证和交付，不属于的清理掉或在回复里说明`, `任务 Worktree 里有 ${dirty.length} 个文件没有提交`);
    }
    return stageOwed({ project, root, branch, status, sessionBranches, owed });
  }
  const pending = AGENT_STEPS.filter((code) => status.codes.includes(code));
  if (pending.length > 0) {
    const result = owed(`还差 ${status.blockers.join("、")}`, nextStep(pending[0], status));
    // 缺验证或缺评审时，Agent 可能还在实施；提示照给门禁的下一步，同时说明验收没做完时先继续实现。
    if (IMPLEMENTING_STEPS.has(pending[0])) result.implementing = true;
    return result;
  }
  const continuation = status.submitted?.current ? status.submitted.continuation : null;
  if (continuation?.human) return humanResult(branch, continuation.next, `${continuation.summary}，待人工处理远端提交问题`);
  // 授权材料改过要人在交付前确认：实施已经完成的部分不受影响，提醒用户处理这项确认。
  if (status.codes.includes("plan_reconfirm")) {
    return humanResult(branch, `核心授权契约或验收清单在授权后改过，交付前需要你确认新内容；Agent 先运行 harness approve --branch ${branch} 展示差异，再按预览给出的命令在你的终端确认`);
  }
  // 剩下的都要人来做（门禁改动确认、主 Worktree 不洁净），交给 Agent 的汇报说明。
  if (status.blockers.length > 0) {
    return humanResult(branch, `门禁改动或主 Worktree 状态待人工确认（${status.blockers.join("、")}）`);
  }
  if (status.delivery.mode === "remote") {
    if (status.submitted?.current && status.submitted.stage === "ready") return null;
    if (continuation) return owed(continuation.summary, continuation.next);
    return owed("门禁已经齐备，还没有提交 PR/MR", `harness submit --branch ${branch}`);
  }
  const hint = status.pushTarget ? `（合并后会推送到 ${status.pushTarget.remote}/${status.pushTarget.mainRef}，属于已确认的交付授权，不需要另行请示）` : "";
  return owed("门禁已经齐备，还没有合并", `harness merge --branch ${branch}${hint}`);
}

/**
 * 已合入的阶段分支：所属方案还有没开始或没交付的后续阶段时，Agent 要接着做；
 * 方案级授权失效时不生成欠项，交给用户重新授权。下一阶段的分支本会话正在做时，由那条分支自己的核对负责。
 */
function stageOwed({ project, root, branch, status, sessionBranches, owed }) {
  const link = approvalRecord(root, branch)?.stages;
  if (!link) return null;
  const progress = stageProgress({ root, link, mainCommit: status.mainCommit });
  if (progress.invalid) return humanResult(branch, formatProgress(progress), "方案后续阶段需要用户重新授权");
  // 本阶段还没合入（例如没合并就删掉了分支）时，不提示后续阶段。
  if (!progress.stages.find((item) => item.id === link.stage)?.landed) return null;
  const next = progress.next;
  if (!next) return null;
  if (next.open.length > 0) {
    if (next.open.some((name) => sessionBranches.has(name))) return null;
    return owed(`方案 ${progress.file} 的下一阶段 ${next.id} 在分支 ${next.open[0]} 上还没有交付`, `接着完成分支 ${next.open[0]}：harness status --branch ${next.open[0]}`, "方案的下一阶段还没有交付");
  }
  return owed(`方案 ${progress.file} 还有后续阶段 ${next.id}（${next.title}）没有开始`, nextStageStep({ project, progress, mainRef: status.mainRef }), "方案还有后续阶段没有开始");
}

/** 进展指纹：分支顶端、正式拒绝轮次、阻塞项、欠项与未提交文件的内容。 */
function fingerprint(owed, worktrees) {
  const parts = owed.map(({ branch, status, dirty, missing, next }) => {
    const path = worktrees.get(branch);
    const hash = createHash("sha256");
    // 只改了文件还没提交时，内容变化同样算进展；未跟踪的文件 git diff 看不到，直接读内容。
    for (const rel of [...dirty].sort()) {
      const file = join(path, rel);
      hash.update(`${rel}\0`);
      try {
        if (statSync(file).isFile()) hash.update(readFileSync(file));
      } catch {
        hash.update("(deleted)");
      }
    }
    const postMerge = (status.postMerge?.completed ?? []).join(",");
    return [branch, status.branchCommit, status.codes.join(","), status.reviewRejects ?? 0, postMerge, missing, next, hash.digest("hex")].join(":");
  });
  return createHash("sha256").update(parts.sort().join("\n")).digest("hex");
}

export function formatStopReason(owed, human = []) {
  const lines = ["[harness] 收尾检查：本会话推进过的任务还没有交付完成，接着做，不要结束这一轮。"];
  for (const { branch, missing, next } of owed) lines.push(`- ${branch}：${missing}；下一步 ${next}`);
  if (human.length > 0) lines.push(`另外需要用户处理：${human.join("；")}；在回复里向用户说明。`);
  if (owed.some((item) => item.implementing)) {
    lines.push("验收清单还有未实现的条目时，先继续实现并提交，实现完成后再运行 harness verify；暂时不该验证不是结束这一轮的理由。");
  }
  lines.push(
    "harness 命令经项目入口 .harness/bin/harness 运行。",
    "按 .harness/rules/harness.md 的“一次任务”连续推进到合并（远程交付到 submit）；轮次长短、耗时与上下文大小都不是停下的理由。",
    "每一轮以工具调用推进；回应客户端的进度提醒后继续调用工具，不要只用文字汇报就结束。",
    "需要人决定时，参考 .harness/rules/core.md 的基础停止条件与 .harness/config.json 的 escalate.triggers，先运行 harness escalate open 写明阻塞与选项（context.branch 填任务分支），再结束这一轮并向用户说明。",
    "用户在本轮明确要求暂停时，在回复里照录用户原话说明为什么停下。",
  );
  return lines.join("\n");
}

/** 放行时给用户看的通知：会话停在哪、还欠什么、拦了几次、怎么恢复。 */
export function formatReleaseNotice(owed, blocks, idle) {
  const items = owed.map(({ branch, missing }) => `${branch} ${missing}`).join("；");
  const fallback = idle.fallback ? `（stop.idleBlocks 配置无效，已按 ${idle.limit} 处理）` : "";
  return `会话没有交付就结束了：${items}。收尾检查已连续拦截 ${blocks} 次仍没有进展，本次放行${fallback}。发送“继续”即可让 Agent 接着做。`;
}

function humanLine({ branch, text }) {
  return `${branch}：${text}`;
}

function legacyCovers(legacyNotice, item) {
  const line = humanLine(item);
  return legacyNotice === line || legacyNotice.startsWith(`${line}；`) || legacyNotice.endsWith(`；${line}`) || legacyNotice.includes(`；${line}；`);
}

function readHumanMap(value) {
  const map = {};
  let changed = false;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [branch, text] of Object.entries(value)) {
      if (typeof branch === "string" && typeof text === "string") map[branch] = text;
      else changed = true;
    }
  } else if (value !== undefined) {
    changed = true;
  }
  return { map, changed };
}

function analyzeStop({ project, root, state, onError }) {
  const escalations = listEscalations(root, "open");
  const worktrees = new Map(worktreeEntries(root).map((entry) => [entry.branch, entry.path]));
  const sessionBranches = new Set(state?.branches && typeof state.branches === "object" && !Array.isArray(state.branches) ? Object.keys(state.branches) : []);
  const results = [...sessionBranches]
    .map((branch) => {
      try {
        return owedBy({ project, root, branch, escalations, worktrees, sessionBranches });
      } catch (error) {
        // 判断不了的分支不困住会话，同时保留诊断并继续核对其他任务。
        if (typeof onError === "function") onError(branch, error);
        return null;
      }
    })
    .filter(Boolean);
  return { worktrees, results };
}

function stopHuman(results) {
  return results.filter((item) => item.human).map(({ branch, human: text, summary }) => ({ branch, text, ...(summary && { summary }) }));
}

/** 只读返回尚未提示过的待人工事项，供 Claude Desktop 的 wrap_up 提问通知一并展示并记为已提示。 */
export function unnotifiedHuman({ project, root, client, session }) {
  if (!project || !root || !session) return [];
  const state = readSession(root, { client, session });
  if (!state) return [];
  const { results } = analyzeStop({ project, root, state });
  const human = stopHuman(results);
  const notified = readHumanMap(state.notifiedHuman).map;
  const covered = readHumanMap(state.questionCovered).map;
  const legacyNotice = typeof state.lastNotice === "string" ? state.lastNotice : null;
  return human.filter((item) =>
    notified[item.branch] !== item.text &&
    covered[item.branch] !== item.text &&
    !(legacyNotice !== null && legacyCovers(legacyNotice, item)),
  );
}

/**
 * 客户端的 Stop 事件调用。返回 { decision: "allow" | "block", reason }。
 * 同一会话的进展指纹不变时，最多拦截 stop.idleBlocks 次（缺省 3），之后放行并在账本记 stop.unresolved，避免把会话困在循环里；
 * 第一次放行时返回 notice，由钩子入口展示给用户，harness status 也会显示这次未上报的结束。
 */
export function stopCheck({ cwd, client, session }) {
  const project = loadGuardProject(cwd);
  if (!project || !session) return { decision: "allow", human: [] };
  const root = project.root;
  const state = readSession(root, { client, session });
  if (!state) return { decision: "allow", human: [] };

  const { worktrees, results } = analyzeStop({
    project,
    root,
    state,
    onError: (branch, error) => appendLedger(root, { event: "stop.error", branch, error: bindingProblem(root, error), client }),
  });
  const owed = results.filter((item) => !item.human);
  const human = stopHuman(results);

  let stateChanged = false;
  // 旧版记录只有整段 lastNotice；迁移为按分支记录已提示事项，避免部分事项变化后重复发送未变化的事项。
  const legacyNotice = typeof state.lastNotice === "string" ? state.lastNotice : null;
  if (Object.hasOwn(state, "lastNotice")) {
    delete state.lastNotice;
    stateChanged = true;
  }
  const storedNotified = readHumanMap(state.notifiedHuman);
  const storedCovered = readHumanMap(state.questionCovered);
  const notified = storedNotified.map;
  const covered = storedCovered.map;
  let notifiedChanged = storedNotified.changed;
  let coveredChanged = storedCovered.changed;
  const currentHuman = new Map(human.map((item) => [item.branch, item.text]));
  // 要人处理的问题消除或内容变化后忘掉对应已提示记录，同一问题再出现时重新提示。
  const pruneHumanMap = (map) => {
    let changed = false;
    for (const [branch, itemText] of Object.entries(map)) {
      if (currentHuman.get(branch) !== itemText) {
        delete map[branch];
        changed = true;
      }
    }
    return changed;
  };
  notifiedChanged = pruneHumanMap(notified) || notifiedChanged;
  coveredChanged = pruneHumanMap(covered) || coveredChanged;
  if (legacyNotice !== null && human.length > 0) {
    for (const item of human) {
      if (legacyCovers(legacyNotice, item) && notified[item.branch] !== item.text) {
        notified[item.branch] = item.text;
        notifiedChanged = true;
      }
    }
  }
  for (const [branch, itemText] of Object.entries(covered)) {
    if (notified[branch] !== itemText) {
      notified[branch] = itemText;
      notifiedChanged = true;
    }
  }
  const fresh = human.filter((item) => notified[item.branch] !== item.text);
  const visible = human.filter((item) => covered[item.branch] !== item.text);
  const freshText = fresh.map(humanLine);
  const visibleText = visible.map(humanLine);
  const freshNotice = fresh.length > 0 ? `${freshText.join("；")}。` : undefined;
  const syncHumanMaps = () => {
    if (coveredChanged) {
      if (Object.keys(covered).length > 0) state.questionCovered = covered;
      else delete state.questionCovered;
      stateChanged = true;
    }
    if (notifiedChanged) {
      if (Object.keys(notified).length > 0) state.notifiedHuman = notified;
      else delete state.notifiedHuman;
      stateChanged = true;
    }
  };
  const markFreshNotified = () => {
    for (const item of fresh) {
      if (notified[item.branch] !== item.text) {
        notified[item.branch] = item.text;
        notifiedChanged = true;
      }
    }
  };
  if (owed.length === 0) {
    // 只差人来处理时放行；每条提示只给一次，不在每次结束时重复。
    if (state.lastBlock) {
      delete state.lastBlock;
      stateChanged = true;
    }
    if (fresh.length > 0) markFreshNotified();
    syncHumanMaps();
    if (stateChanged) saveSession(root, state);
    return {
      decision: "allow",
      owed,
      notice: freshNotice,
      human,
      notifyHuman: fresh,
    };
  }

  const print = fingerprint(owed, worktrees);
  if (state.lastBlock?.fingerprint === print) {
    if (state.lastBlock.unresolved) {
      if (fresh.length > 0) markFreshNotified();
      syncHumanMaps();
      if (stateChanged) saveSession(root, state);
      return { decision: "allow", owed, unresolved: true, notice: freshNotice, human, notifyHuman: visible };
    }
    // 旧版会话记录没有 blocks，或记录被改坏时，当作已经拦过一次。
    const recorded = state.lastBlock.blocks;
    const blocks = Number.isInteger(recorded) && recorded >= 1 ? recorded : 1;
    const idle = idleBlocksSetting(project.config);
    if (blocks < idle.limit) {
      state.lastBlock.blocks = blocks + 1;
      syncHumanMaps();
      saveSession(root, state);
      appendLedger(root, { event: "stop.block", branches: owed.map((item) => item.branch), client });
      return { decision: "block", reason: formatStopReason(owed, visibleText), owed, human };
    }
    for (const { branch, status, missing } of owed) {
      appendLedger(root, { event: "stop.unresolved", branch, head: status.branchCommit, missing, blocks, client });
    }
    state.lastBlock.unresolved = true;
    if (fresh.length > 0) markFreshNotified();
    syncHumanMaps();
    saveSession(root, state);
    return {
      decision: "allow",
      owed,
      unresolved: true,
      notice: formatReleaseNotice(owed, blocks, idle),
      human,
      notifyHuman: visible,
    };
  }

  state.lastBlock = { fingerprint: print, at: new Date().toISOString(), blocks: 1 };
  syncHumanMaps();
  saveSession(root, state);
  appendLedger(root, { event: "stop.block", branches: owed.map((item) => item.branch), client });
  return { decision: "block", reason: formatStopReason(owed, visibleText), owed, human };
}

/** Stop 放行且确实需要人处理时发送通知，通知异常不能影响钩子结果。 */
export async function afterStop(outcome, { cwd, client, session, sessionName, env, home, fetchImpl } = {}) {
  if (outcome?.decision !== "allow" || !outcome.notice) return;
  try {
    const { notifyBestEffort } = await import("../notify/notify.mjs");
    // 本机提示可能带文件路径、阶段标题和执行细节，外发时优先使用专门的简短摘要。
    const items = [
      ...(Array.isArray(outcome.notifyHuman) ? outcome.notifyHuman : outcome.human ?? []).map(({ branch, text, summary }) => ({ branch, text: summary ?? text })),
      ...(outcome.unresolved
        ? (outcome.owed ?? []).map(({ branch, missing, summary }) => ({ branch, text: summary ?? missing }))
        : []),
    ];
    const branch = [...new Set(items.map((item) => item.branch))].join("、");
    await notifyBestEffort({
      cwd,
      kind: outcome.unresolved ? "stalled" : "waiting",
      items,
      client,
      branch,
      session,
      sessionName,
      env,
      home,
      fetchImpl,
    });
  } catch {
    // 通知处理异常不能影响钩子的门禁结果。
  }
}
