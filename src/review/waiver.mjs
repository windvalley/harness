import { userInfo } from "node:os";
import { changedPaths, gitOk, isAncestor } from "../lib/git.mjs";
import { appendLedger, readRecord, writeRecord } from "../lib/store.mjs";
import { loadGateProject, mainBranch } from "../lib/config.mjs";
import {
  REVIEW_KIND,
  SAME_COMMIT_REJECT_LIMIT,
  branchReviewStall,
  lastBranchReview,
  resolveReviewStall,
} from "./review.mjs";

export const REVIEW_WAIVER_KIND = "review-waiver";

/**
 * 人工豁免绑定的是分支在评审停滞之后交付的版本，而不是“当前提交上必须已经有一份评审”。
 * 停滞之后 Agent 补的修复提交、记录人工验证的提交都属于同一个任务，要求每一版都再跑一轮正式评审，
 * 只会把“豁免并合并”变成又一轮评审等待。豁免时记下最近一次正式评审的提交与其后的改动范围，
 * 预览把它原样列给人看；交付时 reviewWaiverState 再用当前主分支核对这份范围是否仍然有效。
 * 豁免命令只打印给人看、由人在终端输入，Agent 侧由 gate-self 预设明确拦下，参数里不另加标记。
 */
export function reviewWaiver({ cwd, branch }) {
  const project = loadGateProject(cwd, { branch });
  const root = project.root;
  const mainRef = mainBranch(project);
  const branchCommit = gitOk(root, ["rev-parse", "--verify", `${branch}^{commit}`]);
  const current = readRecord(root, REVIEW_KIND, branchCommit);
  const config = project.config.review ?? {};
  if (current.ok) {
    if (current.record.verdict === "approve") throw new Error(`提交 ${branchCommit.slice(0, 10)} 的评审已通过，不需要豁免。`);
    const stall = resolveReviewStall(current.record, config);
    if (!stall.stalled) {
      throw new Error(
        `同一分支只连续 ${stall.count} 轮评审未通过（阈值 ${stall.threshold} 轮，或同一提交被拒 ${SAME_COMMIT_REJECT_LIMIT} 次），尚未达到豁免阈值。继续修复并重新验证、评审。`,
      );
    }
    return { root, branchCommit, branch, mainRef, stall, reject: current.record, waivedReview: current.record, sinceLastReview: null };
  }
  // 当前提交没有评审记录：分支历史达到停滞阈值时，豁免覆盖的是“最近一次正式评审之后的改动”。
  const stall = branchReviewStall({ root, branch, mainRef, config, review: current });
  if (!stall || !stall.canWaive) {
    throw new Error(`当前分支还没有达到评审停滞阈值，不能豁免：${current.reason}。先运行 harness verify --branch ${branch}，再运行 harness review --branch ${branch}`);
  }
  const lastReview = lastBranchReview(root, branch, mainRef);
  if (!reviewedBefore({ root, review: lastReview, branchCommit })) {
    throw new Error(`最近一次正式评审不在 ${branchCommit.slice(0, 10)} 的历史上（分支可能被重写或复用了分支名），不能按历史停滞豁免。请先运行 harness review --branch ${branch}`);
  }
  return {
    root,
    branchCommit,
    branch,
    mainRef,
    stall,
    reject: lastReview,
    waivedReview: lastReview,
    sinceLastReview: reviewGap({ root, review: lastReview, branchCommit }),
  };
}

/** 最近一次正式评审到待豁免提交之间的改动范围，给人工预览与豁免记录共用。 */
export function reviewGap({ root, review, branchCommit }) {
  const reviewedCommit = review.reviewedCommit;
  const commits = Number(gitOk(root, ["rev-list", "--count", `${reviewedCommit}..${branchCommit}`]));
  const files = changedPaths(root, reviewedCommit, branchCommit);
  return {
    reviewedCommit,
    commits,
    files: files.length,
    codeFiles: files.filter((path) => !/\.(md|txt|rst|adoc)$/i.test(path)).length,
    docFiles: files.filter((path) => /\.(md|txt|rst|adoc)$/i.test(path)).length,
  };
}

/** 最近一次正式评审必须真的在当前提交的历史上，否则“停滞”不能代表这一版分支的评审结论。 */
function reviewedBefore({ root, review, branchCommit }) {
  return review?.reviewedCommit && isAncestor(root, review.reviewedCommit, branchCommit);
}

export function approveReviewWaiver({ cwd, branch, by = userInfo().username, note = "" }) {
  const { root, branchCommit, mainRef, stall, reject, waivedReview, sinceLastReview } = reviewWaiver({ cwd, branch });
  const gap = sinceLastReview ?? {
    reviewedCommit: branchCommit,
    commits: 0,
    files: 0,
    codeFiles: 0,
    docFiles: 0,
  };
  const baseCommit = reject?.baseCommit ?? gitOk(root, ["merge-base", mainRef, branchCommit]);
  const record = writeRecord(root, REVIEW_WAIVER_KIND, branchCommit, {
    branch,
    branchCommit,
    mainRef,
    mainCommit: gitOk(root, ["rev-parse", "--verify", `${mainRef}^{commit}`]),
    baseCommit,
    reason: "人工豁免评审",
    note,
    by,
    rejectedRounds: stall.count,
    rejectedVerdict: reject?.verdict ?? "reject",
    rejectionReasons: reject?.rejectionReasons ?? [],
    blocking: (reject?.blocking ?? []).length,
    lastReviewedCommit: waivedReview?.reviewedCommit ?? null,
    sinceLastReview: gap,
    waivedAt: new Date().toISOString(),
  });
  appendLedger(root, {
    event: "review.waive",
    branch,
    tree: branchCommit,
    by,
    rejectedRounds: stall.count,
    blocking: (reject?.blocking ?? []).length,
    sinceLastReview: gap.commits,
  });
  return { record, baseCommit };
}

export function readReviewWaiver(root, { branchCommit }) {
  return readRecord(root, REVIEW_WAIVER_KIND, branchCommit);
}

/**
 * 判定一份豁免是否仍覆盖当前交付。
 * 豁免按提交绑定：分支有了新提交就重新决定。
 * 主分支在豁免之后前进时，只有两边都改了同一批文件，合并结果里才会出现豁免时没核对过的内容；
 * 主分支无关的前进不改变交付内容，豁免继续有效。没有 lastReviewedCommit 的旧记录按原语义处理。
 * 返回 { waiver, usable, reason }；不可用时 reason 给人看。
 */
export function reviewWaiverState({ root, branch, branchCommit, mainCommit }) {
  const found = readReviewWaiver(root, { branchCommit });
  if (!found.ok) return { waiver: null, usable: false, reason: found.reason };
  const waiver = found.record;
  if (waiver.branch !== branch) return { waiver, usable: false, reason: `豁免记录属于分支 ${waiver.branch}` };
  if (waiver.mainCommit === mainCommit) return { waiver, usable: true, reason: null };
  if (!waiver.lastReviewedCommit) {
    return { waiver, usable: false, reason: "主分支在豁免之后又前进了，重新预览并确认豁免后再交付" };
  }
  const base = waiver.sinceLastReview?.baseCommit ?? waiver.baseCommit;
  const mainDelta = changedPaths(root, waiver.mainCommit, mainCommit);
  const branchFiles = new Set(base ? changedPaths(root, base, branchCommit) : []);
  const overlap = mainDelta.filter((path) => branchFiles.has(path));
  if (overlap.length > 0) {
    return {
      waiver,
      usable: false,
      reason: `主分支在豁免之后改了本分支也改过的文件（${overlap.slice(0, 5).join("、")}${overlap.length > 5 ? " 等" : ""}），重新预览并确认豁免后再交付`,
    };
  }
  return { waiver, usable: true, reason: null };
}
