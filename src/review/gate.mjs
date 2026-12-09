import { changedPaths, gitOk } from "../lib/git.mjs";
import { redact } from "../lib/redact.mjs";
import { readRecord } from "../lib/store.mjs";
import { resolveBranchSource } from "../policy/branch-name.mjs";
import { chunkedRecordProblem } from "./chunks.mjs";
import { REVIEW_KIND, REVIEW_LIMIT_NEXT, branchReviewLimit, describeReviewLimit, lastBranchReview, reviewRoundLimit, reviewerSummary } from "./review.mjs";

function reviewStaleFiles({ root, record, mainCommit, branchCommit }) {
  const base = record.baseCommit ?? gitOk(root, ["merge-base", mainCommit, branchCommit]);
  const mainDelta = changedPaths(root, base, mainCommit);
  if (mainDelta.length === 0) return [];
  const branchFiles = new Set(changedPaths(root, base, branchCommit));
  return mainDelta.filter((path) => branchFiles.has(path));
}

/** status、merge、submit 共用的只读评审判定。 */
export function checkReviewGate({ project, root, branch, mainRef, mainCommit, branchCommit }) {
  if (project.config.merge?.requireReview === false) return { state: "skip", detail: "独立评审门禁已关闭（merge.requireReview: false）" };

  const settings = reviewRoundLimit(project.config.review ?? {});
  const fallback = settings.fallback ? `；review.consecutiveRejects 配置无效，按默认 ${settings.threshold} 轮处理` : "";
  const fail = (code, label, detail) => ({ state: "fail", code, label, detail: `${detail}${fallback}` });
  const current = readRecord(root, REVIEW_KIND, branchCommit);
  if (current.ok && current.record.reviewedCommit === branchCommit && current.record.verdict === "approve") {
    const { record } = current;
    const blocked = record.blocking?.length ?? 0;
    const problem = chunkedRecordProblem(record);
    if (blocked || problem) return fail("review_rejected", "评审未通过", `独立评审未通过：${problem ?? `仍有 ${blocked} 条阻断级发现`}；修复后重新运行 harness review --branch ${branch}`);
    const stale = reviewStaleFiles({ root, record, mainCommit, branchCommit });
    if (stale.length > 0) {
      return fail("review_stale", "评审之后主分支改了同一批文件",
        `主分支在评审之后改了本分支也改过的文件（${stale.slice(0, 12).join("、")}${stale.length > 12 ? " 等" : ""}），在任务分支上 git merge ${mainRef} 后重新 verify、review`);
    }
    return {
      state: "ok", record,
      detail: `评审通过（需求符合度 ${record.requirementFit?.rating ?? "?"}，工程质量 ${record.engineeringQuality?.rating ?? "?"}，清单来源 ${record.acceptanceSource ?? "无"}，评审者 ${reviewerSummary(record)}${record.incremental ? `，增量评审（基线 ${record.incremental.inheritedCommit.slice(0, 10)}，已合入）` : ""}）${fallback}`,
    };
  }

  if (current.code === "missing" || (current.ok && current.record.verdict === "reject" && current.record.reviewedCommit === branchCommit)) {
    const branchRef = resolveBranchSource(root, branch)?.ref ?? branch;
    const record = lastBranchReview({ root, branchRef, mainCommit, branchCommit });
    const limit = branchReviewLimit(record, current, settings, branchCommit);
    if (limit) return { state: "warn", record, limit, detail: `${describeReviewLimit(limit)}；最近一轮评审者：${reviewerSummary(record)}；${REVIEW_LIMIT_NEXT}` };
  }
  if (current.ok && current.record.reviewedCommit === branchCommit) {
    const { record } = current;
    return {
      ...fail("review_rejected", "评审未通过", `独立评审未通过：评审结论 ${record.verdict}${record.blocking?.length ? `，${record.blocking.length} 条阻断级发现` : ""}；修复后重新运行 harness review --branch ${branch}`),
      record,
    };
  }
  return fail("review_missing", "缺独立评审", `缺少有效独立评审：${current.reason ?? "记录与当前提交不一致"}。运行 harness review --branch ${branch}`);
}

/** 只写到本地命令的收尾输出，避免把评审者生成的文本写到平台描述。 */
export function logDeliveryReview({ review, reviewLimit }, label, log) {
  if (reviewLimit) {
    const excerpt = (text) => redact(text).replace(/\s+/g, " ").trim().slice(0, 200);
    log(`[${label}] 收尾汇报请说明：${describeReviewLimit(reviewLimit)}，本次交付不代表评审通过`);
    if (review.rejectionReasons?.length) log(`[${label}] 拒绝原因：${review.rejectionReasons.join("、")}`);
    if (review.rejectionReasons?.some((reason) => reason.startsWith("requirement_")) && review.requirementFit?.evidence) {
      log(`[${label}] 需求符合度：${excerpt(review.requirementFit.evidence)}`);
    }
    const findings = review.blocking ?? [];
    for (const item of findings.slice(0, 3)) {
      log(`[${label}] [${item.severity}] ${excerpt(item.file)}${item.line ? `:${item.line}` : ""} ${excerpt(item.summary)}（${excerpt(item.scenario)}）`);
    }
    if (findings.length > 3) log(`[${label}] 另有 ${findings.length - 3} 条阻断发现，详见本地签名评审记录`);
  }
  // Agent 常用 tail 截取输出，评审者摘要放在末尾。
  if (review) log(`[${label}] 汇报时写一行代码评审的评审者: ${reviewerSummary(review)}`);
}
