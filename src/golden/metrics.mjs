import { readLedger } from "../lib/store.mjs";

function weekKey(iso) {
  const date = new Date(iso);
  const day = (date.getUTCDay() + 6) % 7;
  const monday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - day));
  return monday.toISOString().slice(0, 10);
}

function emptyBucket() {
  return {
    merges: 0,
    submits: 0,
    syncs: 0,
    verifyRuns: 0,
    targetedVerifyRuns: 0,
    verifyReused: 0,
    verifyDurationMs: 0,
    verifyDurations: [],
    reviews: 0,
    exploratoryReviews: 0,
    reviewPreflightBlocked: 0,
    reviewRejected: 0,
    reviewWaivers: 0,
    reviewWaivedRounds: 0,
    planAmendments: 0,
    planReapprovals: 0,
    policyDenials: 0,
    escalationsOpened: 0,
    escalationsAnswered: 0,
    postMergeFailures: 0,
    confirmations: 0,
    goldenRuns: 0,
    goldenLastPassRate: null,
    reviewCostUsd: 0,
    reviewCostSamples: 0,
    reviewCostMissing: 0,
    verifyTrees: 0,
    verifyFirstPass: 0,
  };
}

export function computeMetrics(events, { sinceDays, now = Date.now() } = {}) {
  const cutoff = sinceDays ? now - sinceDays * 86_400_000 : 0;
  const scoped = events.filter((event) => new Date(event.at).getTime() >= cutoff);
  const weeks = new Map();
  const total = emptyBucket();
  const firstVerifyByTree = new Map();
  for (const event of events) {
    if (event.event === "verify" && event.tree && !firstVerifyByTree.has(event.tree)) firstVerifyByTree.set(event.tree, event);
  }

  for (const event of scoped) {
    const week = weekKey(event.at);
    if (!weeks.has(week)) weeks.set(week, emptyBucket());
    const buckets = [weeks.get(week), total];
    for (const bucket of buckets) {
      switch (event.event) {
        case "merge":
          bucket.merges += 1;
          break;
        case "submit.ready":
          bucket.submits += 1;
          break;
        case "sync":
          bucket.syncs += 1;
          break;
        case "verify":
          bucket.verifyRuns += 1;
          bucket.verifyReused += event.reused ?? 0;
          bucket.verifyDurationMs += event.durationMs ?? 0;
          if (Number.isFinite(event.durationMs)) bucket.verifyDurations.push(event.durationMs);
          break;
        case "verify.targeted":
          bucket.targetedVerifyRuns += 1;
          bucket.verifyDurationMs += event.durationMs ?? 0;
          if (Number.isFinite(event.durationMs)) bucket.verifyDurations.push(event.durationMs);
          break;
        case "review":
          if (event.outcome === "exploratory") bucket.exploratoryReviews += 1;
          else {
            bucket.reviews += 1;
            if (event.verdict === "reject") bucket.reviewRejected += 1;
          }
          bucket.reviewCostUsd += event.costUsd ?? 0;
          if (Number.isFinite(event.costUsd)) bucket.reviewCostSamples += 1;
          else bucket.reviewCostMissing += 1;
          break;
        case "review.waive":
          bucket.reviewWaivers += 1;
          bucket.reviewWaivedRounds += event.rejectedRounds ?? 0;
          break;
        case "review.preflight":
          bucket.reviewPreflightBlocked += 1;
          break;
        case "plan.amend":
          bucket.planAmendments += 1;
          break;
        case "plan.approve":
          if (event.approvalKind === "reapproval") bucket.planReapprovals += 1;
          break;
        case "policy.deny":
          bucket.policyDenials += 1;
          break;
        case "escalate.open":
          bucket.escalationsOpened += 1;
          break;
        case "escalate.answer":
          bucket.escalationsAnswered += 1;
          break;
        case "merge.post_failed":
          bucket.postMergeFailures += 1;
          break;
        case "confirm.approve":
          bucket.confirmations += 1;
          break;
        case "golden":
          bucket.goldenRuns += 1;
          bucket.goldenLastPassRate = event.passRate;
          break;
        default:
          break;
      }
    }
    if (event.event === "verify" && event.tree && firstVerifyByTree.get(event.tree) === event) {
      for (const bucket of buckets) {
        bucket.verifyTrees += 1;
        if (event.status === "passed") bucket.verifyFirstPass += 1;
      }
    }
  }

  const rate = (num, den) => (den === 0 ? null : Number((num / den).toFixed(3)));
  const finish = (bucket) => {
    const { verifyDurations, ...metrics } = bucket;
    const ordered = [...verifyDurations].sort((a, b) => a - b);
    const middle = Math.floor(ordered.length / 2);
    const median = ordered.length === 0 ? null : ordered.length % 2 === 0 ? (ordered[middle - 1] + ordered[middle]) / 2 : ordered[middle];
    return {
      ...metrics,
      verifyDurationMedianMs: median,
      verifyDurationAverageMs: ordered.length === 0 ? null : bucket.verifyDurationMs / ordered.length,
      reviewCostUsd: Number(bucket.reviewCostUsd.toFixed(4)),
      verifyFirstPassRate: rate(bucket.verifyFirstPass, bucket.verifyTrees),
      reviewRejectRate: rate(bucket.reviewRejected, bucket.reviews),
    };
  };
  return {
    total: finish(total),
    weeks: [...weeks.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([week, bucket]) => ({ week, ...finish(bucket) })),
  };
}

export function metrics(root, options) {
  return computeMetrics(readLedger(root), options);
}

export function formatMetrics(result) {
  const pct = (value) => (value === null ? "-" : `${(value * 100).toFixed(0)}%`);
  const lines = ["周起始      合并 提交 同步 验证首过率 复用检查 评审拒绝率 策略拦截 门禁确认 黄金通过率"];
  for (const week of result.weeks) {
    lines.push(
      [
        week.week.padEnd(11),
        String(week.merges).padStart(4),
        String(week.submits).padStart(4),
        String(week.syncs).padStart(4),
        pct(week.verifyFirstPassRate).padStart(9),
        String(week.verifyReused).padStart(8),
        pct(week.reviewRejectRate).padStart(9),
        String(week.policyDenials).padStart(8),
        String(week.confirmations).padStart(8),
        pct(week.goldenLastPassRate).padStart(9),
      ].join(" "),
    );
  }
  const t = result.total;
  lines.push(`过程: 定向验证 ${t.targetedVerifyRuns}，探索性评审 ${t.exploratoryReviews}，预检阻塞 ${t.reviewPreflightBlocked}，评审豁免 ${t.reviewWaivers}(累计未通过轮数 ${t.reviewWaivedRounds})，契约修订 ${t.planAmendments}，重新授权 ${t.planReapprovals}，实际验证耗时 ${(t.verifyDurationMs / 1000).toFixed(1)} 秒`);
  lines.push(
    `合计: 本地合并 ${t.merges}，PR/MR 提交 ${t.submits}，同步 ${t.syncs}，验证 ${t.verifyRuns} 次(复用检查 ${t.verifyReused} 项)，评审拒绝率 ${pct(t.reviewRejectRate)}，` +
      `策略拦截 ${t.policyDenials}，上报 ${t.escalationsOpened}(已答复 ${t.escalationsAnswered})，` +
      `门禁确认 ${t.confirmations}，评审花费 $${t.reviewCostUsd}`,
  );
  return lines.join("\n");
}
