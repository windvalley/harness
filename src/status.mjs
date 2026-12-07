import { acceptancePath, deliveryAt, deliverySettings, gatePaths, loadGateProject, mainBranch } from "./lib/config.mjs";
import { matchAny } from "./lib/glob.mjs";
import { changedPaths, gitOk, isAncestor, mainWorktreeRoot, refExists, showBlob } from "./lib/git.mjs";
import { redact } from "./lib/redact.mjs";
import { agentAfterConsent, humanExecutes } from "./lib/next-step.mjs";
import { readRecord } from "./lib/store.mjs";
import { confirmSubjects, readDecision } from "./confirm/subject.mjs";
import { EVIDENCE_KIND } from "./verify/verify.mjs";
import { readAttestation } from "./verify/attestation.mjs";
import { requiredEvidenceProblems } from "./verify/required.mjs";
import { collectObligations, staleClosedObligations } from "./verify/obligation.mjs";
import { landedIn } from "./lib/landed.mjs";
import { REVIEW_KIND, branchReviewHistory, branchReviewStall, describeReviewStall, stalledReviewGuidance, reviewerSummary } from "./review/review.mjs";
import { reviewWaiverState } from "./review/waiver.mjs";
import { mergePushTarget, planMergeResult, reuseDecision, reviewStaleFiles } from "./merge/merge.mjs";
import { mainWorktreeReadiness } from "./merge/main-worktree.mjs";
import { approvalRecord, approvalState, assessRisk, formatRevisionCount, planEnforced, reapprovalGuidance, revisionSummary } from "./plan/plan.mjs";
import { formatProgress, stageProgress } from "./plan/stages.mjs";
import { latestSubmit, sameSubmitTarget } from "./delivery/record.mjs";
import { deliveryForSubmit, submitContinuation } from "./delivery/submit.mjs";
import { platformRepo } from "./delivery/platform.mjs";
import { unresolvedStop } from "./stop/session.mjs";
import { commitRangeProblems, commitRuleErrorAt } from "./policy/commit-message.mjs";
import { assertBranchPolicy, branchRuleErrorAt } from "./policy/branch-name.mjs";
import { resolvePolicy } from "./policy/resolve.mjs";
import { FLAG_HITS, PITFALL_FILE, pitfallSummary } from "./pitfall/pitfall.mjs";

// 确认记录绑定门禁内容摘要：与 confirm、merge、sync 用同一份算法，主分支前进或无关文件变化不会让确认失效。
function confirmFor({ root, project, getMergePlan }) {
  try {
    const tree = getMergePlan().resultTree;
    return readDecision(root, confirmSubjects({ root, project, tree }).gate.key);
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

/** 旧任务（0.16.0）只有证据、没有义务记录时，按当时的登记记录判断有没有完成。 */
function legacyClosedBy({ project, root }) {
  return ({ item, branch, tip }) => {
    const check = item.check ?? project.verify.checks.find((candidate) => candidate.id === item.id) ?? item;
    return readAttestation({ root, branch, check, head: tip }).ok;
  };
}

const uniqueBy = (items, key) => [...new Map(items.map((item) => [key(item), item])).values()];

/**
 * 最近几轮评审的阻断发现数，按时间顺序用 → 连起来，帮人判断继续修还是豁免。
 * 读不到历史（例如记录签名失效）时返回 null，不在状态里编造趋势。
 */
function blockingTrend(root, branch, mainCommit) {
  try {
    const counts = [];
    for (const record of branchReviewHistory(root, branch).slice(-5).reverse()) {
      if (landedIn(root, record.reviewedCommit, mainCommit)) break;
      counts.unshift((record.findings ?? []).filter((item) => item.status === "open").length);
    }
    return counts.length > 0 ? counts.join(" → ") : null;
  } catch {
    return null;
  }
}

/** 属于多阶段方案的分支多显示一行方案进度；授权失效时提示需要用户重新授权，读取出错时只降级为一行提示。 */
function stageStep({ root, branch, mainCommit, add }) {
  const link = approvalRecord(root, branch)?.stages;
  if (!link) return;
  let progress;
  try {
    progress = stageProgress({ root, link, mainCommit });
  } catch (error) {
    add("stages", "warn", `无法读取方案 ${link.file} 的进度：${error.message}`);
    return;
  }
  add("stages", progress.invalid ? "warn" : "info", formatProgress(progress));
}

function postMergeStatus({ project, root, branch, mainCommit, result, add }) {
  const due = collectObligations({ root, mainCommit, branch, legacyClosed: legacyClosedBy({ project, root }) }).filter((item) => item.due);
  const open = due.filter((item) => !item.closed);
  const pending = uniqueBy(open, (item) => item.checkId).map((item) => ({ id: item.checkId, howToVerify: item.howToVerify, attestationProblem: item.problem ?? "尚未登记" }));
  const pendingIds = new Set(pending.map((item) => item.id));
  const requirements = [...new Set(due.map((item) => item.checkId))];
  const completed = requirements.filter((id) => !pendingIds.has(id));
  result.postMerge = { requirements, pending, completed };
  result.complete = pending.length === 0;
  if (pending.length > 0) {
    const detail = pending.map((item) => `${item.id}（${item.howToVerify}）${item.attestationProblem === "尚未登记" ? "" : `；${item.attestationProblem}`}`).join("；");
    add("post-merge", "fail", `合并后验收待完成：${detail}`);
  } else if (requirements.length > 0) {
    add("post-merge", "done", `合并后验收已登记：${completed.join("、")}`);
  }
  // 已关闭的义务只提示、不阻塞：覆盖文件后来又被改过时，人可能想重跑一次这项验收。
  const stale = staleClosedObligations({ root, mainCommit }).filter((item) => !branch || item.branch === branch);
  if (stale.length > 0) {
    const detail = stale.map((item) => `${item.checkId}（分支 ${item.branch}，${item.closedAt.slice(0, 10)} 登记）`).join("、");
    add("post-merge:stale", "warn", `以下合并后验收之后主分支又改到它覆盖的文件，可按需重跑：${detail}`);
  }
  result.postMerge.stale = stale;
}

/** 全仓库到期且未关闭的合并后验收义务，供 status --post-merge、merge 与 sync 的提示使用。 */
export function openPostMergeObligations({ cwd }) {
  const project = loadGateProject(cwd, {});
  const root = project.root;
  const mainRef = mainBranch(project);
  const mainCommit = gitOk(root, ["rev-parse", "--verify", `${mainRef}^{commit}`]);
  const open = collectObligations({ root, mainCommit, legacyClosed: legacyClosedBy({ project, root }) }).filter((item) => item.due && !item.closed);
  // 已关闭但覆盖文件后来又被改过的验收：只提示，不影响“待完成”的判定与退出码。
  const stale = staleClosedObligations({ root, mainCommit });
  return { mainRef, open, stale };
}

export function formatObligations(open) {
  const lines = [];
  for (const item of open) {
    lines.push(`待验收 ${item.checkId}（分支 ${item.branch}）：${item.howToVerify}`);
    lines.push(`  登记: harness attest --branch ${item.branch} --check ${item.checkId} --command "<实际命令>" --report <报告>`);
    if (item.problem) lines.push(`  注意: ${item.problem}`);
  }
  return lines;
}

/** 已登记、之后又被主分支改到覆盖文件的验收；只作提示，不进待完成列表，也不改变退出码。 */
export function formatStaleObligations(stale) {
  return stale.map((item) => `建议复核 ${item.checkId}（分支 ${item.branch}，${item.closedAt.slice(0, 10)} 登记）：${item.howToVerify}`);
}

/**
 * 只读地汇总“这个分支现在能不能合并”。
 * 不跑任何检查、不调用评审，只读取已有记录并判断是否仍然有效。
 */
export function branchStatus({ cwd, branch }) {
  const project = loadGateProject(cwd, { branch });
  const root = project.root;
  const mainRef = mainBranch(project);
  // blockers 给人看，codes 给程序判断（例如收尾检查区分 Agent 能接着做的与要等人的）。
  const result = { branch, mainRef, delivery: deliverySettings(project.config), steps: [], ready: false, blockers: [], codes: [] };
  const add = (id, state, detail) => result.steps.push({ id, state, detail });
  const block = (code, label) => {
    result.codes.push(code);
    result.blockers.push(label);
  };

  if (!refExists(root, branch)) {
    add("branch", "fail", `分支不存在: ${branch}`);
    block("branch_missing", "分支不存在");
    return result;
  }
  const branchCommit = gitOk(root, ["rev-parse", "--verify", `${branch}^{commit}`]);
  const mainCommit = gitOk(root, ["rev-parse", "--verify", `${mainRef}^{commit}`]);
  result.branchCommit = branchCommit;
  result.mainCommit = mainCommit;

  if (landedIn(root, branchCommit, mainCommit)) {
    add("branch", "done", "该分支已经包含在主分支中");
    result.ready = true;
    result.merged = true;
    postMergeStatus({ project, root, branch, mainCommit, result, add });
    stageStep({ root, branch, mainCommit, add });
    return result;
  }
  add("branch", "ok", `待合入 ${branchCommit.slice(0, 10)} -> ${mainRef}`);
  let mergePlan;
  const getMergePlan = () => (mergePlan ??= planMergeResult({ project, root, branch }));

  let openingRemote = false;
  let deliveryConfirmed = false;
  try {
    const { settings, openedByBranch, resultTree } = deliveryForSubmit({ project, root, branch, branchCommit });
    openingRemote = openedByBranch;
    if (openingRemote) {
      // 切换远程交付的确认与 merge 共用门禁内容摘要；提出方写的交付设置就在合并结果里。
      deliveryConfirmed = readDecision(root, confirmSubjects({ root, project, tree: resultTree }).gate.key).ok;
      if (deliveryConfirmed) result.delivery = settings;
    }
  } catch (error) {
    add("delivery", "fail", error.message);
    block(error.code ?? "delivery_invalid", "无法确定交付设置");
  }
  const { delivery } = result;
  const when = delivery.mode === "remote" || openingRemote ? "提交前" : "合并前";

  try {
    const { spec, source } = assertBranchPolicy({ project, root, branch, requireBranch: true });
    let proposed = null;
    try {
      proposed = branchRuleErrorAt(root, getMergePlan().resultCommit);
    } catch {
      // 合并冲突由交付阶段处理，不把无法生成合并结果误判为命名配置错误。
    }
    if (proposed) {
      add("branch-name", "fail", `合并结果里的分支命名规则不能用：${proposed}`);
      block("branch_name_rule_invalid", "分支命名规则配置有误");
    } else {
      add("branch-name", spec ? "ok" : "skip", spec ? `分支 ${source.name} 符合命名规范` : "未启用分支命名规则");
    }
  } catch (error) {
    add("branch-name", "fail", error.message);
    block(error.code ?? "branch_name_rule_invalid", error.code === "bad_branch_name" ? "分支名称不符合规范" : "分支命名规则配置有误");
  }

  // 提交信息与合并同码：status 说可以交付时，merge 不应再以 bad_commit_message 拒绝。
  try {
    const messages = commitRangeProblems({
      root,
      resolved: resolvePolicy(project.policy),
      config: project.config,
      baseCommit: gitOk(root, ["merge-base", mainCommit, branchCommit]),
      branchCommit,
    });
    if (messages.length > 0) {
      add("commit-message", "fail", `分支上有提交不符合提交信息规范：${messages.slice(0, 3).join("；")}${messages.length > 3 ? " 等" : ""}。改写提交信息后重新 verify、review`);
      block("bad_commit_message", "提交信息不符合规范");
    } else {
      add("commit-message", "ok", "分支上的提交信息符合规范");
    }
    // 主分支的规则能用时，再看本分支改过的规则：写坏了合并会拒绝，这里提前报出来，由 Agent 在任务分支修正。
    // 与共同基线比，而不是与当前主分支比：主分支在分叉之后清理旧字段不算本分支改过规则。
    const branchRule = commitRuleErrorAt(root, branchCommit, { baseRef: gitOk(root, ["merge-base", mainCommit, branchCommit]) });
    if (branchRule) {
      add("commit-rule", "fail", `本分支里的提交信息规则不能用，合入后所有提交都会被拒绝：${branchRule}`);
      block("branch_commit_rule_invalid", "本分支的提交信息规则有误");
    }
  } catch (error) {
    // 规则写错或两处定义冲突时钩子与合并都会报错，这里同样算阻塞；改门禁配置要人确认，不归 Agent 自己接着做。
    add("commit-message", "fail", `无法判定提交信息: ${error.message}`);
    block("commit_rule_invalid", "提交信息规则配置有误");
  }

  // 本地交付能提前核对合并结果；远程交付以实际 sync 取得的远程 tree 为准。
  let target;
  if (delivery.mode === "local" && !openingRemote) {
    try {
      target = getMergePlan();
    } catch {
      // 无法生成合并结果时仍能报告主 Worktree 自身的问题。
    }
  }
  const { problems: mainProblems, notice } = mainWorktreeReadiness(project, mainWorktreeRoot(root), target);
  if (mainProblems.length > 0) {
    add("main-worktree", "fail", mainProblems.join("；"));
    block("main_worktree", "主 Worktree 未就绪");
  } else if (notice) {
    add("main-worktree", "warn", notice);
  } else {
    add(
      "main-worktree",
      "ok",
      delivery.mode === "remote"
        ? `主 Worktree 停在 ${mainRef} 且洁净，可以接收 harness sync`
        : `主 Worktree 停在 ${mainRef} 且洁净`,
    );
  }

  const evidence = readRecord(root, EVIDENCE_KIND, branchCommit);
  if (!evidence.ok) {
    add("evidence", "fail", `缺少验证证据：${evidence.reason}。运行 harness verify --branch ${branch}`);
    block("evidence_missing", "缺验证证据");
  } else if (evidence.record.status !== "passed") {
    const actions = {
      invalid_config: "修正检查配置并提交",
      required_uncovered: "补齐必验路径的检查配置并提交",
      missing_command: "安装缺少的工具并核对 PATH",
      missing_dependency: "补齐主 Worktree 的依赖",
      spawn_error: "核对检查工作目录、工具和执行权限",
      timeout: "诊断检查超时的原因",
      signal: "诊断检查进程被信号终止的原因",
      command_failed: "定位命令失败原因，修复本次改动造成的问题；环境问题按最小诊断处理",
      check_failed: "核对测试证据未满足的验收条件，修复后提交",
    };
    const items = [...(evidence.record.checks ?? []), ...(evidence.record.notExecuted ?? [])];
    const next = [...new Set(items.filter((item) => item.exit !== 0).map((item) => actions[item.reasonCode]).filter(Boolean))];
    result.evidenceNextStep = `${next.length ? next.join("；") : "定位验证失败或阻塞的原因"}，处理后运行 harness verify --branch ${branch}`;
    add("evidence", "fail", `证据状态是 ${evidence.record.status}；${result.evidenceNextStep}`);
    block("evidence_failed", "验证未通过");
  } else {
    const reuse = reuseDecision({ project, root, evidence: evidence.record, mainCommit });
    const pending = evidence.record.notExecuted?.length ?? 0;
    const advisory = evidence.record.advisory?.length ?? 0;
    if (reuse.configChanged) {
      add("evidence", "warn", "验证通过，但检查配置在验证之后有变化，合并时会按当前配置重新验证");
    } else if (reuse.evidenceReusable) {
      add("evidence", "ok", `验证通过，主分支自验证以来新增 ${reuse.mainDelta.length} 个文件，未波及已执行的检查，可直接复用`);
    } else {
      add("evidence", "warn", `验证通过，但主分支新增改动波及 ${reuse.rerunChecks.join(", ")}，合并时会重新核对`);
    }
    const external = evidence.record.attested ?? [];
    const recheck = external.filter((item) => reuse.configChanged || reuse.rerunChecks.includes(item.id));
    const current = external.filter((item) => !recheck.includes(item));
    if (current.length > 0) add("evidence:attested", "ok", `已登记 ${current.length} 项外部证据`);
    if (recheck.length > 0) add("evidence:attested", "warn", `外部证据需重新核对：${recheck.map((item) => item.id).join("、")}，不能作为当前集成结果的有效证据`);
    if ((evidence.record.postMerge?.length ?? 0) > 0) add("evidence:postMerge", "info", `${evidence.record.postMerge.length} 项合并后验收不阻塞本次交付：${evidence.record.postMerge.map((item) => item.id).join("、")}`);
    const acceptanceText = showBlob(root, branchCommit, acceptancePath(project, branch)) ?? showBlob(root, mainCommit, acceptancePath(project, branch));
    let integrationHead = branchCommit;
    try {
      integrationHead = getMergePlan().resultCommit;
    } catch {
      // 有冲突时还没有实际集成结果，保留任务提交用于只读状态展示；交付会在冲突检查处拒绝。
    }
    const required = requiredEvidenceProblems({ project, root, branch, acceptanceText, evidence: evidence.record, head: integrationHead });
    result.requiredEvidence = required;
    for (const item of required) add("evidence:required", "fail", `${item.id}: ${item.reason}；${item.howToVerify}`);
    if (required.length > 0) block("evidence_incomplete", "必需证据不完整");
    if (pending > 0) add("evidence:notExecuted", "warn", `${pending} 项检查未执行，交付汇报里必须说明`);
    if (advisory > 0) add("evidence:advisory", "info", `${advisory} 项咨询项，仅提示`);
  }

  const review = readRecord(root, REVIEW_KIND, branchCommit);
  const blocking = review.ok ? (review.record.blocking ?? []) : [];
  const stale = review.ok ? reviewStaleFiles({ root, review: review.record, mainCommit, branchCommit }) : [];
  const stall = branchReviewStall({ root, branch, mainRef, config: project.config.review ?? {}, review });
  // 豁免可以覆盖“最近评审之后的新提交”，所以缺评审记录时也要查豁免；当前提交评审通过时不需要豁免。
  const waiver = review.ok && review.record.verdict === "approve"
    ? { waiver: null, usable: false, reason: null }
    : reviewWaiverState({ root, branch, branchCommit, mainCommit });
  const blockStalled = (detail) => {
    const trend = blockingTrend(root, branch, mainCommit);
    result.reviewStall = stall;
    add("review", "fail", `${detail}；${describeReviewStall(stall)}${trend ? `，近几轮阻断数 ${trend}` : ""}；${stalledReviewGuidance({ branch, branchCommit, stall })}`);
    block("review_stalled", "评审连续拒绝，待用户决定");
  };
  const waivedDetail = (detail) =>
    `${detail}；已由人${waiver.waiver.by ? `（${waiver.waiver.by}）` : ""}豁免评审，连续 ${waiver.waiver.rejectedRounds} 轮未通过，可以交付`;
  if (!review.ok) {
    if (waiver.usable) {
      add("review", "warn", waivedDetail(`缺少当前提交的正式评审：${review.reason}`));
    } else if (waiver.waiver) {
      add("review", "fail", `此前的人工豁免已失效：${waiver.reason}`);
      block("review_waiver_stale", "评审豁免已失效");
    } else if (stall) {
      blockStalled(`缺少有效独立评审：${review.reason}`);
    } else {
      add("review", "fail", `缺少独立评审：${review.reason}。运行 harness review --branch ${branch}`);
      block("review_missing", "缺独立评审");
    }
  } else if (review.record.verdict !== "approve" || blocking.length > 0) {
    const detail = `评审结论 ${review.record.verdict}${blocking.length ? `，${blocking.length} 条阻断级发现` : ""}`;
    if (waiver.usable) {
      add("review", "warn", waivedDetail(detail));
    } else if (waiver.waiver) {
      add("review", "fail", `${detail}；此前的人工豁免已失效：${waiver.reason}`);
      block("review_waiver_stale", "评审豁免已失效");
    } else if (stall) {
      blockStalled(detail);
    } else {
      add("review", "fail", detail);
      block("review_rejected", "评审未通过");
    }
  } else if (stale.length > 0) {
    add("review", "fail", `主分支在评审之后改了本分支也改过的文件（${stale.slice(0, 5).join("、")}${stale.length > 5 ? " 等" : ""}），在任务分支上 git merge ${mainRef} 后重新 verify、review`);
    block("review_stale", "评审之后主分支改了同一批文件");
  } else {
    add("review", "ok", `评审通过（需求符合度 ${review.record.requirementFit?.rating ?? "?"}，工程质量 ${review.record.engineeringQuality?.rating ?? "?"}，清单来源 ${review.record.acceptanceSource ?? "无"}，评审者 ${reviewerSummary(review.record)}）`);
  }
  const pendingFindings = (review.record?.findingHistory ?? []).filter((item) => item.status === "pending_recheck");
  if (pendingFindings.length > 0) add("review:history", "warn", `${pendingFindings.length} 条历史发现待复核：${pendingFindings.slice(0, 3).map((item) => item.findingKey).join("、")}`);
  const repeated = (review.record?.findingHistory ?? []).filter((item) => item.status === "open" && (item.rounds ?? 1) >= 3);
  if (repeated.length > 0) add("review:repeated", "warn", `同一阻断发现连续 ${Math.max(...repeated.map((item) => item.rounds))} 轮未解决：${repeated.map((item) => `${item.findingKey}（${item.summary}）`).join("；")}；停止盲目重试，说明已尝试路径并上报阻塞`);

  const riskBase = gitOk(root, ["merge-base", mainCommit, branchCommit]);
  const risk = assessRisk({ root, project, base: riskBase, head: branchCommit });
  let riskConfirmed = false;
  if (risk.confirmReasons.length > 0) {
    try {
      const tree = getMergePlan().resultTree;
      riskConfirmed = readDecision(root, confirmSubjects({ root, project, tree, sensitive: risk.sensitivePaths }).risk.key).ok;
    } catch {
      // 无法生成合并结果或读取命中内容时按待确认处理，与 merge 的判定一致。
      riskConfirmed = false;
    }
  }
  if (planEnforced(project.policy)) {
    if (risk.reasons.length === 0) {
      add("plan", "ok", `属于直接实施的范围（代码改动 ${risk.lines} 行），不需要实施授权`);
    } else {
      const state = approvalState({ root, branch, acceptanceText: showBlob(root, branchCommit, acceptancePath(project, branch)), at: branchCommit, checks: project.verify.checks });
      // 交付前的人工确认与缺授权分开：前者不冻结实施，也不该把 Agent 拦在实现中途。
      const guidance = reapprovalGuidance({ root, branch }) ?? `${agentAfterConsent("同意实施", `harness approve --branch ${branch} --yes --note "<用户原话>"`)}，用户无需执行命令`;
      const reconfirm = state.stale ? `实施可以继续，${when}需要人确认：${guidance}` : null;
      if (state.approved) {
        add("plan", "ok", `已有实施授权（${risk.reasons.join("；")}；依据：${redact(state.record.note)}）`);
        if (state.mechanical?.length > 0) {
          add("plan:mechanical", "info", `授权后删除的必需证据声明本来就不可执行（${state.mechanical.join("、")}），不算契约变化`);
        }
        let count = null;
        try {
          count = formatRevisionCount(revisionSummary({ root, record: state.record, at: branchCommit }));
        } catch (error) {
          count = `授权后修订摘要生成失败：${error.message}`;
        }
        if (count) add("plan:revisions", "info", count);
      } else if (state.stale) {
        // 实施已经拿到授权，材料改过只影响交付前的人工确认，不再冻结实施。
        add("plan", "warn", `${state.reason}；${reconfirm}`);
        block("plan_reconfirm", "交付前待确认授权材料");
      } else {
        add("plan", "fail", `${risk.reasons.join("；")}，${state.reason}：${guidance}`);
        block("plan_unapproved", "待实施授权");
      }
    }
  }
  stageStep({ root, branch, mainCommit, add });

  if (project.bootstrap) {
    // 首次接入：分支里的配置就是待确认的信任根，不论改了哪些文件都要人确认。
    const confirms = confirmFor({ root, project, getMergePlan });
    if (confirms.ok) add("gate", "ok", "首次接入的门禁配置已确认");
    else {
      add("gate", "fail", `首次接入，${when}需要人确认这份门禁配置：Agent 先运行 harness confirm --branch ${branch} 展示摘要；${humanExecutes(`harness confirm --branch ${branch} --yes`)}`);
      block("bootstrap_unconfirmed", "首次接入待确认");
    }
    if (delivery.mode === "remote") submitStep({ result, add, block, root });
    result.ready = result.blockers.length === 0;
    return result;
  }

  // 门禁改动：只判断本次分支改到的文件是否落在门禁范围，真正合并时以合并结果为准。
  const branchPaths = changedPaths(root, evidence.ok ? evidence.record.base : gitOk(root, ["merge-base", mainCommit, branchCommit]), branchCommit);
  const gate = gatePaths(project);
  const gateTouched = branchPaths.filter((path) => matchAny(path, gate));
  if (openingRemote) {
    if (deliveryConfirmed) add("gate", "ok", "切换远程交付已确认");
    else {
      add("gate", "fail", `切换远程交付，提交前需要人工确认：Agent 先运行 harness confirm --branch ${branch} 展示摘要；${humanExecutes(`harness confirm --branch ${branch} --yes`)}`);
      block("gate_unconfirmed", "远程交付设置待确认");
    }
  } else if (gateTouched.length === 0) {
    add("gate", "ok", "本次没有改动门禁配置与规则");
  } else {
    const confirms = confirmFor({ root, project, getMergePlan });
    const anyConfirm = confirms.ok;
    if (anyConfirm) add("gate", "ok", `门禁改动已确认（${gateTouched.length} 个文件）`);
    else {
      add("gate", "fail", `改动涉及门禁 ${gateTouched.length} 个文件，${when}需要人工确认：Agent 先运行 harness confirm --branch ${branch} 展示摘要；${humanExecutes(`harness confirm --branch ${branch} --yes`)}`);
      block("gate_unconfirmed", "门禁改动待确认");
    }
  }

  if (risk.active) {
    if (risk.observed.length > 0) add("risk", "ok", `观察模式，命中 ${risk.observed.length} 项（不拦截）：${risk.observed.join("；")}`);
    else if (risk.confirmReasons.length === 0) add("risk", "ok", "没有命中需要人确认的风险信号");
    else if (riskConfirmed) add("risk", "ok", `风险改动已确认（${risk.confirmReasons.join("；")}）`);
    else {
      add("risk", "fail", `${risk.confirmReasons.join("；")}，${when}需要人工确认：Agent 先运行 harness confirm --branch ${branch} 展示摘要；${humanExecutes(`harness confirm --branch ${branch} --yes`)}`);
      block("risk_unconfirmed", "风险改动待确认");
    }
  }

  const pitfalls = pitfallSummary(showBlob(root, branchCommit, PITFALL_FILE));
  if (pitfalls?.total > 0) {
    if (pitfalls.flagged.length > 0) {
      add("pitfalls", "warn", `坑位 ${pitfalls.total} 条，其中 ${pitfalls.flagged.length} 条命中满 ${FLAG_HITS} 次，建议由人固化为检查或规则：${pitfalls.flagged.join("、")}`);
    } else {
      add("pitfalls", "info", `坑位 ${pitfalls.total} 条，暂无需要固化的`);
    }
  }

  const acceptanceMode = project.config.intent?.mode ?? "checklist";
  const acceptanceRel = acceptancePath(project, branch);
  if (acceptanceMode === "off") {
    add("acceptance", "skip", "未启用验收清单要求");
  } else if (showBlob(root, branchCommit, acceptanceRel) !== null) {
    add("acceptance", "ok", `验收清单 ${acceptanceRel} 已随任务分支提交，评审逐条核对需求符合度`);
  } else if (showBlob(root, mainCommit, acceptanceRel) !== null) {
    add("acceptance", "ok", `验收清单 ${acceptanceRel} 在主分支上，评审逐条核对需求符合度`);
  } else if (acceptanceMode === "required") {
    add("acceptance", "fail", `缺少验收清单 ${acceptanceRel}：intent.mode 为 required，没有清单${delivery.mode === "remote" ? "不能提交" : "不能合并"}`);
    block("acceptance_missing", "缺验收清单");
  } else {
    add("acceptance", "warn", `没有验收清单 ${acceptanceRel}：评审只评工程质量，需求符合度记为 unknown`);
  }

  // 收尾检查放行过一次“没有进展又要结束”的会话，记在账本里，这里提醒人核对。
  const unresolved = unresolvedStop(root, branch, branchCommit);
  if (unresolved) add("stop", "warn", `有会话在 ${unresolved.at} 没有上报阻塞就结束了（当时${unresolved.missing}），核对它是否向你说明了原因`);

  if (delivery.mode === "remote") submitStep({ result, add, block, root });

  // 本地交付下这次合并会不会顺带推送：与 merge 用同一份判定，让 Agent 不必翻 config.json 也知道推送已在授权内。
  if (delivery.mode === "local") {
    try {
      const planned = getMergePlan();
      const after = deliveryAt(root, planned.resultCommit) ?? deliverySettings(undefined);
      const target = mergePushTarget({ bootstrap: project.bootstrap, before: delivery, after });
      if (target) result.pushTarget = { remote: target.remote, mainRef };
    } catch {
      // 分支已合入或有冲突时算不出合并结果，这时也就不提示推送。
    }
  }

  result.ready = result.blockers.length === 0;
  return result;
}

/**
 * 远程交付下还要看本机有没有把核对过的提交推上去；平台是否合入不查，只看本机记录。
 * current 表示记录的就是当前分支顶端，formatStatus 据此决定最后一行提示提交、补 PR/MR 还是等平台合并。
 */
function submitStep({ result, add, block, root }) {
  const { branch, branchCommit, mainCommit, mainRef, delivery } = result;
  const target = { ...delivery, branch, head: branchCommit, repo: platformRepo({ root, remote: delivery.remote }), baseRef: `${delivery.remote}/${mainRef}` };
  const record = latestSubmit(root, target);
  if (!record) {
    add("submit", "info", `还没有提交记录：门禁齐备后运行 harness submit --branch ${branch}`);
    return;
  }
  const { head, stage, url, createdAt } = record;
  const sameTarget = sameSubmitTarget(record, target);
  const needsReadback = stage === "ready" && (record.base !== mainCommit || record.requestHead !== head);
  result.submitted = { stage, url, current: head === branchCommit && sameTarget && !needsReadback };
  if (head !== branchCommit) {
    add("submit", "warn", `提交记录已过期：记录的是 ${head.slice(0, 10)}${url ? `（${url}）` : ""}，当前分支顶端是 ${branchCommit.slice(0, 10)}，需要重新 submit`);
  } else if (!sameTarget) {
    add("submit", "warn", "交付目标已变化，先核对当前设置，再重新 submit");
  } else if (needsReadback) {
    const cause = record.base !== mainCommit ? "主分支基线已变化" : "旧提交记录缺少平台源提交回读";
    add("submit", "warn", `${cause}，重新运行 harness submit --branch ${branch} 核对`);
  } else if (stage === "ready") {
    add("submit", "ok", `${url}（提交于 ${createdAt}）`);
  } else {
    const oldBase = record.failure === "base_stale" || record.failure === "base_diverged";
    const failure = oldBase && record.base !== mainCommit ? undefined : record.failure;
    const continuation = submitContinuation({ ...record, failure });
    result.submitted.continuation = continuation;
    add("submit", continuation.human ? "fail" : "warn", `${continuation.summary}，${continuation.next}`);
    if (continuation.human) block("submit_waiting_user", "待人工处理远端提交问题");
  }
}

export function formatStatus(status) {
  const mark = { ok: "ok", done: "ok", warn: "!!", fail: "FAIL", info: "-", skip: "-" };
  const lines = [`分支 ${status.branch} -> ${status.mainRef}`, ""];
  for (const step of status.steps) lines.push(`  [${mark[step.state] ?? step.state}] ${step.id}: ${step.detail}`);
  lines.push("");
  if (status.merged) {
    if (status.postMerge?.pending.length > 0) lines.push(`已合入主分支；合并后验收待完成：${status.postMerge.pending.map((item) => item.id).join("、")}`);
    else if (status.postMerge?.stale?.length > 0) lines.push(`交付与合并后验收均完成；另有一项验收之后主分支又改到它覆盖的文件，可按需重跑：${status.postMerge.stale.map((item) => item.checkId).join("、")}`);
    else if (status.postMerge?.requirements.length > 0) lines.push("交付与合并后验收均完成");
    else lines.push("已经包含在主分支中，无需再交付");
  } else if (status.delivery?.mode === "remote") {
    const submitted = status.submitted?.current ? status.submitted : null;
    if (!status.ready) lines.push(`还差 ${status.blockers.length} 步：${status.blockers.join("、")}`);
    else if (submitted?.stage === "ready") lines.push(`已提交：${submitted.url}，等平台合并；合入后运行 harness sync 更新本地主分支`);
    else if (submitted?.continuation) lines.push(`${submitted.continuation.summary}：${submitted.continuation.next}`);
    else lines.push(`可以提交：harness submit --branch ${status.branch}`);
  } else if (status.ready) {
    const target = status.pushTarget ? `（合并后推送到 ${status.pushTarget.remote}/${status.pushTarget.mainRef}，属于已确认的交付授权，不需要另行请示）` : "";
    lines.push(`可以合并：harness merge --branch ${status.branch}${target}`);
  } else lines.push(`还差 ${status.blockers.length} 步：${status.blockers.join("、")}`);
  return lines.join("\n");
}
