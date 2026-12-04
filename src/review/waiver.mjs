import { userInfo } from "node:os";
import { gitOk } from "../lib/git.mjs";
import { appendLedger, readRecord, writeRecord } from "../lib/store.mjs";
import { loadGateProject, mainBranch } from "../lib/config.mjs";
import { REVIEW_KIND, SAME_COMMIT_REJECT_LIMIT, branchReviewStall, describeReviewStall, resolveReviewStall, stalledReviewGuidance } from "./review.mjs";

export const REVIEW_WAIVER_KIND = "review-waiver";

/**
 * 人工豁免绑定的是分支在某个提交上的连续拒绝轮次。
 * 记录里写下被豁免的那份评审、当时的主分支，交付时由 reviewWaiverState 重新核对，任何一项变了都不再放行。
 * 豁免命令只打印给人看、由人在终端输入，Agent 侧由 gate-self 预设明确拦下，参数里不另加标记。
 */
export function reviewWaiver({ cwd, branch }) {
  const project = loadGateProject(cwd, { branch });
  const root = project.root;
  const mainRef = mainBranch(project);
  const branchCommit = gitOk(root, ["rev-parse", "--verify", `${branch}^{commit}`]);
  const reject = readRecord(root, REVIEW_KIND, branchCommit);
  const config = project.config.review ?? {};
  if (!reject.ok) {
    const stall = branchReviewStall({ root, branch, mainRef, config, review: reject });
    if (stall) throw new Error(`${describeReviewStall(stall)}；${stalledReviewGuidance({ branch, branchCommit, stall })}（${reject.reason}）`);
    throw new Error(`当前提交 ${branchCommit.slice(0, 10)} 缺少有效正式评审，不能豁免：${reject.reason}。先运行 harness verify --branch ${branch}，再运行 harness review --branch ${branch}`);
  }
  if (reject.record.verdict === "approve") throw new Error(`提交 ${branchCommit.slice(0, 10)} 的评审已通过，不需要豁免。`);
  const stall = resolveReviewStall(reject.record, config);
  if (!stall.stalled) {
    throw new Error(
      `同一分支只连续 ${stall.count} 轮评审未通过（阈值 ${stall.threshold} 轮，或同一提交被拒 ${SAME_COMMIT_REJECT_LIMIT} 次），尚未达到豁免阈值。继续修复并重新验证、评审。`,
    );
  }
  return { root, branchCommit, branch, mainRef, stall, reject: reject.record };
}

export function approveReviewWaiver({ cwd, branch, by = userInfo().username, note = "" }) {
  const { root, branchCommit, mainRef, stall, reject } = reviewWaiver({ cwd, branch });
  const baseCommit = reject.baseCommit ?? gitOk(root, ["merge-base", mainRef, branchCommit]);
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
    rejectedVerdict: reject.verdict,
    rejectionReasons: reject.rejectionReasons ?? [],
    blocking: (reject.blocking ?? []).length,
    waivedAt: new Date().toISOString(),
  });
  appendLedger(root, {
    event: "review.waive",
    branch,
    tree: branchCommit,
    by,
    rejectedRounds: stall.count,
    blocking: (reject.blocking ?? []).length,
  });
  return { record, baseCommit };
}

export function readReviewWaiver(root, { branchCommit }) {
  return readRecord(root, REVIEW_WAIVER_KIND, branchCommit);
}

/**
 * 判定一份豁免是否仍覆盖当前交付。豁免按提交绑定，提交变了就重新评审；
 * 主分支在豁免之后前进时，合并结果里有未看过评审的内容，需要重新核对。
 * 返回 { waiver, usable, reason }；不可用时 reason 给人看。
 */
export function reviewWaiverState({ root, branch, branchCommit, mainCommit }) {
  const found = readReviewWaiver(root, { branchCommit });
  if (!found.ok) return { waiver: null, usable: false, reason: found.reason };
  const waiver = found.record;
  if (waiver.branch !== branch) return { waiver, usable: false, reason: `豁免记录属于分支 ${waiver.branch}` };
  if (waiver.mainCommit !== mainCommit) {
    return { waiver, usable: false, reason: "主分支在豁免之后又前进了，按实际集成结果重新核对后再豁免" };
  }
  return { waiver, usable: true, reason: null };
}
