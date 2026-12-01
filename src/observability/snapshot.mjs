import { computeMetrics } from "../golden/metrics.mjs";
import { loadCurrentProject, deliverySettings, mainBranch } from "../lib/config.mjs";
import { redact } from "../lib/redact.mjs";
import { scanRecords } from "../lib/store.mjs";
import { resolvePolicy } from "../policy/resolve.mjs";
import { doctor } from "../install/doctor.mjs";
import { conformance } from "../conformance.mjs";
import { openPostMergeObligations } from "../status.mjs";
import { listProjects } from "./projects.mjs";
import { readObservedLedger } from "./ledger.mjs";
import { captureHealth, readHealthHistory } from "./health.mjs";
import { buildTaskFunnel } from "./analysis.mjs";

export const SNAPSHOT_SCHEMA = 1;
const WINDOW_DAYS = new Set([7, 30, 90]);

function errorWarning(code, error) {
  return { code, detail: redact(error?.message ?? String(error)) };
}

function activeDays(events, cutoff) {
  return new Set(events.filter((event) => Date.parse(event.at) >= cutoff).map((event) => event.at.slice(0, 10))).size;
}

function eventTimeline(events) {
  return events.slice(-30).reverse().map((event) => ({
    id: event.id ?? null,
    at: event.at,
    event: event.event,
    outcome: event.verdict ?? event.status ?? event.outcome ?? null,
    branch: event.branch ?? null,
    taskId: event.taskId ?? null,
    checkId: event.checkId ?? null,
    rule: event.rule ?? null,
    client: event.client ?? null,
    failed: Array.isArray(event.failed) ? event.failed : [],
    harnessVersion: event.harnessVersion ?? null,
  }));
}

const HEATMAP_TYPES = ["verify", "review", "merge", "submit.ready", "policy.deny", "escalate.open"];

function heatmapType(event) {
  if (event.event === "review") return event.outcome === "exploratory" ? null : "review";
  return HEATMAP_TYPES.includes(event.event) ? event.event : null;
}

// 按 UTC 日与事件类型计数；counts 为 null 表示当日账本没有任何关键事件，与「有记录但该类型为 0」区分
function buildDailyActivity(events, { cutoff, now }) {
  const byDay = new Map();
  for (const event of events) {
    const time = Date.parse(event.at);
    if (!Number.isFinite(time) || time < cutoff || time > now) continue;
    const key = new Date(time).toISOString().slice(0, 10);
    if (!byDay.has(key)) byDay.set(key, { total: 0, counts: Object.fromEntries(HEATMAP_TYPES.map((type) => [type, 0])) });
    const bucket = byDay.get(key);
    bucket.total += 1;
    const type = heatmapType(event);
    if (type) bucket.counts[type] += 1;
  }
  const days = [];
  const start = Date.parse(`${new Date(cutoff).toISOString().slice(0, 10)}T00:00:00.000Z`);
  for (let time = start; time <= now; time += 86_400_000) {
    const date = new Date(time).toISOString().slice(0, 10);
    const bucket = byDay.get(date);
    days.push({ date, total: bucket?.total ?? 0, counts: bucket?.counts ?? null });
  }
  return { timezone: "UTC", types: HEATMAP_TYPES, days };
}

function configSummary(project) {
  const resolved = resolvePolicy(project.policy);
  const checks = project.verify.checks ?? [];
  return {
    sourceRef: project.sourceRef ?? "worktree",
    sourceCommit: project.sourceCommit ?? null,
    bootstrap: Boolean(project.bootstrap),
    mainBranch: mainBranch(project),
    delivery: deliverySettings(project.config),
    rules: resolved.rules.length,
    checks: checks.length,
    automaticChecks: checks.filter((check) => check.tier !== "extended" && check.tier !== "advisory").length,
    automaticCheckIds: checks.filter((check) => check.tier !== "extended" && check.tier !== "advisory").map((check) => check.id),
    extendedChecks: checks.filter((check) => check.tier === "extended").length,
    requireReview: project.config.merge?.requireReview !== false,
    requireEvidence: project.config.merge?.requireEvidence !== false,
  };
}

function healthSummary(root) {
  const doctorReport = doctor({ cwd: root });
  const conformanceReport = conformance({ cwd: root });
  return {
    doctor: {
      ok: doctorReport.ok,
      checks: doctorReport.checks.map((check) => ({ id: check.id, ok: check.ok, verified: check.verified ?? null, detail: redact(check.detail) })),
    },
    conformance: {
      ok: conformanceReport.ok,
      pendingCount: conformanceReport.pendingCount,
      failedCount: conformanceReport.failedCount,
      checks: conformanceReport.checks.map((check) => ({ id: check.id, layer: check.layer, ok: check.ok, pending: Boolean(check.pending), detail: redact(check.detail) })),
    },
  };
}

// 统计所选窗口内的出现次数，并附上一同等长度窗口的次数；账本没覆盖上一窗口时无法比较，记为 null
function windowCounts(events, pick, { cutoff, now, previousComplete }) {
  const span = now - cutoff;
  const items = new Map();
  for (const event of events) {
    const time = Date.parse(event.at);
    if (!Number.isFinite(time) || time > now || time < cutoff - span) continue;
    for (const id of pick(event)) {
      if (!id) continue;
      if (!items.has(id)) items.set(id, { id, count: 0, previousCount: 0, lastAt: null, lastBranch: null });
      const item = items.get(id);
      if (time < cutoff) {
        item.previousCount += 1;
      } else {
        item.count += 1;
        if (!item.lastAt || event.at > item.lastAt) {
          item.lastAt = event.at;
          item.lastBranch = typeof event.branch === "string" ? event.branch : null;
        }
      }
    }
  }
  return [...items.values()]
    .filter((item) => item.count > 1)
    .map((item) => ({ ...item, previousCount: previousComplete ? item.previousCount : null }))
    .sort((a, b) => b.count - a.count || String(a.id).localeCompare(String(b.id)));
}

const INSIGHT_LIMIT = 8;
const DEFAULT_UNCERTAINTY = "提示只描述已记录现象，不自动推断根因";
// 只把形如普通检查 ID 的值写进可复制命令，避免把账本内容拼成任意 shell 片段
const SAFE_CHECK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

// 定向验证只能运行当前配置里的自动检查；extended、advisory 和验证时合成的检查（如 acceptance:post-merge）不能单独运行
function reproduceCommand(project, checkId) {
  if (!project.config) return { command: null, commandNote: "无法读取当前配置，不能确认这项检查能否单独运行" };
  if (!project.config.automaticCheckIds.includes(checkId) || !SAFE_CHECK_ID.test(checkId)) {
    return { command: null, commandNote: "不是可单独运行的自动检查（需要外部执行、已从配置移除，或由验证过程合成），请查看最近一次验证报告" };
  }
  return { command: `harness verify --check ${checkId}`, commandNote: null };
}

function buildInsights(project, days) {
  const insights = [];
  const overflow = {};
  const window = `最近 ${days} 天`;
  const add = (code, summary, command, evidence, uncertainty = DEFAULT_UNCERTAINTY, extra = {}) => {
    insights.push({ code, projectId: project.projectId, summary, command, commandNote: null, evidence, uncertainty, subject: null, count: null, previousCount: null, lastAt: null, lastBranch: null, ...extra });
  };
  const trend = (item) => ({ subject: item.id, count: item.count, previousCount: item.previousCount, lastAt: item.lastAt, lastBranch: item.lastBranch });
  for (const check of project.health?.doctor.checks ?? []) {
    if (!check.ok) add("doctor_check_failed", `${check.id} 当前未通过：${check.detail}`, "harness doctor", `采集时点 ${project.health.capturedAt}`, DEFAULT_UNCERTAINTY, { subject: check.id });
  }
  if (project.config?.automaticChecks === 0) {
    add("automatic_checks_missing", "没有可自动执行的验证检查", "harness conformance", "当前生效配置中的自动检查数为 0", "项目可能依赖外部证据，需结合实际研发流程判断");
  }
  const failing = project.repeatedFailedChecks;
  for (const item of failing.slice(0, INSIGHT_LIMIT)) {
    const { command, commandNote } = reproduceCommand(project, item.id);
    add(
      "verify_check_repeated",
      `检查 ${item.id} 在${window}的正式验证中失败 ${item.count} 次`,
      command,
      `${window}有 ${item.count} 次正式验证失败，最近一次在 ${item.lastBranch ?? "未记录分支"}`,
      `${DEFAULT_UNCERTAINTY}；建议命令在当前工作区只运行这一项检查，用来复现失败原因，结果不作为正式证据，当前改动需命中该检查`,
      { ...trend(item), commandNote },
    );
  }
  if (failing.length > INSIGHT_LIMIT) overflow.verify_check_repeated = failing.length - INSIGHT_LIMIT;
  const denied = project.policyByRule.filter((entry) => entry.count >= 3);
  for (const item of denied.slice(0, INSIGHT_LIMIT)) {
    add("policy_denials_repeated", `规则 ${item.id} 在${window}被拒绝 ${item.count} 次`, "harness rules", `${window}有 ${item.count} 条 policy.deny 事件`, "拒绝可能表示规则有效，也可能提示工作方式不匹配，需要人工复核", trend(item));
  }
  if (denied.length > INSIGHT_LIMIT) overflow.policy_denials_repeated = denied.length - INSIGHT_LIMIT;
  if (project.postMerge.pending.length > 0) {
    add("post_merge_pending", `${project.postMerge.pending.length} 项合并后验收待完成`, "harness status --post-merge", project.postMerge.pending.map((item) => `${item.branch}:${item.checkId}`).join("、"), "待办只反映当前本机记录", { count: project.postMerge.pending.length });
  }
  return { insights, overflow };
}

function projectSnapshot(project, { cutoff, now, includeHealth }) {
  const warnings = [];
  let ledger = { events: [], coverage: { exists: false }, warnings: [] };
  if (["active", "uninstalled"].includes(project.status)) {
    try {
      ledger = readObservedLedger(project.mainWorktree, { projectId: project.projectId });
      warnings.push(...ledger.warnings);
    } catch (error) {
      warnings.push(errorWarning("ledger_read_failed", error));
    }
  }
  const scopedEvents = ledger.events.filter((event) => Date.parse(event.at) >= cutoff);
  const days = Math.round((now - cutoff) / 86_400_000);
  const metrics = computeMetrics(ledger.events, { sinceDays: days, now });
  const firstEventTime = Date.parse(ledger.coverage.firstEventAt ?? "");
  const counting = { cutoff, now, previousComplete: Number.isFinite(firstEventTime) && firstEventTime <= cutoff - (now - cutoff) };
  const ofType = (type) => ledger.events.filter((event) => event.event === type);
  const snapshot = {
    projectId: project.projectId,
    displayName: project.displayName,
    commonDir: project.commonDir,
    mainWorktree: project.mainWorktree,
    status: project.status,
    state: warnings.some((warning) => warning.code === "ledger_read_failed") ? "read_failed" : !ledger.coverage.exists ? "no_data" : scopedEvents.length === 0 ? "no_activity" : "active",
    firstSeenAt: project.firstSeenAt,
    lastRegisteredAt: project.lastRegisteredAt,
    lastHarnessVersion: project.lastHarnessVersion ?? null,
    latestEventHarnessVersion: [...ledger.events].reverse().find((event) => event.harnessVersion)?.harnessVersion ?? null,
    activeDays: activeDays(ledger.events, cutoff),
    activityCount: scopedEvents.length,
    lastActivityAt: ledger.coverage.lastEventAt ?? null,
    metrics,
    recentEvents: eventTimeline(ledger.events),
    repeatedFailedChecks: windowCounts(ofType("verify"), (event) => (Array.isArray(event.failed) ? event.failed : []), counting),
    policyByRule: windowCounts(ofType("policy.deny"), (event) => [event.rule], counting),
    policyByClient: windowCounts(ofType("policy.deny"), (event) => [event.client], counting),
    coverage: ledger.coverage,
    warnings,
    config: null,
    health: null,
    records: null,
    postMerge: { pending: [] },
  };
  if (project.status === "active") {
    try {
      snapshot.config = configSummary(loadCurrentProject(project.mainWorktree));
    } catch (error) {
      warnings.push(errorWarning("config_read_failed", error));
    }
    if (includeHealth) {
      try {
        snapshot.health = { capturedAt: new Date(now).toISOString(), ...healthSummary(project.mainWorktree) };
      } catch (error) {
        warnings.push(errorWarning("health_read_failed", error));
      }
      try {
        snapshot.records = scanRecords(project.mainWorktree);
      } catch (error) {
        warnings.push(errorWarning("records_read_failed", error));
      }
      try {
        const obligations = openPostMergeObligations({ cwd: project.mainWorktree });
        snapshot.postMerge = {
          pending: obligations.open.map((item) => ({ checkId: item.checkId, branch: item.branch, howToVerify: redact(item.howToVerify ?? ""), problem: item.problem ? redact(item.problem) : null })),
          stale: (obligations.stale ?? []).map((item) => ({ checkId: item.checkId, branch: item.branch, closedAt: item.closedAt })),
        };
      } catch (error) {
        warnings.push(errorWarning("obligations_read_failed", error));
      }
    }
  }
  const built = buildInsights(snapshot, days);
  snapshot.insights = built.insights;
  snapshot.insightOverflow = built.overflow;
  Object.defineProperty(snapshot, "_events", { value: ledger.events, enumerable: false });
  snapshot.taskFunnel = buildTaskFunnel(snapshot);
  const delivered = snapshot.taskFunnel.tasks.filter((task) => task.delivery);
  snapshot.taskRates = {
    deliveredTasks: delivered.length,
    verifyPerDeliveredTask: delivered.length ? delivered.reduce((sum, task) => sum + task.verifyRuns, 0) / delivered.length : null,
    reviewPerDeliveredTask: delivered.length ? delivered.reduce((sum, task) => sum + task.reviewRuns, 0) / delivered.length : null,
  };
  return snapshot;
}

function emptyCoverage() {
  return {
    registeredProjects: 0,
    readSucceededProjects: 0,
    readFailedProjects: 0,
    noDataProjects: 0,
    noActivityProjects: 0,
    missingProjects: 0,
    unreadableProjects: 0,
    invalidProjects: 0,
    uninstalledProjects: 0,
    parsedEvents: 0,
    invalidLines: 0,
    invalidTimestamps: 0,
    legacyEvents: 0,
    duplicateEvents: 0,
    unknownEvents: 0,
    firstEventAt: null,
    lastEventAt: null,
    limitations: ["registered_projects_only", "workflow_events_only", "ledger_is_best_effort", "unsigned_ledger"],
  };
}

export function buildSnapshot({ days = 30, now = Date.now(), includeHealth = true, captureHealth: shouldCaptureHealth = false } = {}) {
  if (!WINDOW_DAYS.has(days)) throw new Error("时间范围只支持 7、30、90 天");
  const timestamp = typeof now === "number" ? now : new Date(now).getTime();
  if (!Number.isFinite(timestamp)) throw new Error("采集时间无效");
  const cutoff = timestamp - days * 86_400_000;
  const warnings = [];
  let registered;
  try {
    registered = listProjects();
  } catch (error) {
    registered = [];
    warnings.push(errorWarning("registry_read_failed", error));
  }
  const projects = registered.map((project) => projectSnapshot(project, { cutoff, now: timestamp, includeHealth: includeHealth || shouldCaptureHealth }));
  for (const project of projects) {
    if (shouldCaptureHealth) captureHealth(project, timestamp);
    const history = readHealthHistory(project.projectId);
    project.healthHistory = history.samples;
    warnings.push(...history.warnings.map((warning) => ({ ...warning, projectId: project.projectId })));
  }
  const allEvents = projects.flatMap((project) => project._events.map((event) => ({
    ...event,
    tree: event.tree ? `${project.projectId}:${event.tree}` : event.tree,
  })));
  const metrics = computeMetrics(allEvents, { sinceDays: days, now: timestamp });
  const coverage = emptyCoverage();
  coverage.registeredProjects = registered.length;
  for (const project of projects) {
    if (project.state === "read_failed") coverage.readFailedProjects += 1;
    else if (["active", "uninstalled"].includes(project.status)) coverage.readSucceededProjects += 1;
    if (project.state === "no_data") coverage.noDataProjects += 1;
    if (project.state === "no_activity") coverage.noActivityProjects += 1;
    for (const key of ["missing", "unreadable", "invalid", "uninstalled"]) {
      if (project.status === key) coverage[`${key}Projects`] += 1;
    }
    for (const key of ["parsedEvents", "invalidLines", "invalidTimestamps", "legacyEvents", "duplicateEvents", "unknownEvents"]) {
      coverage[key] += project.coverage[key] ?? 0;
    }
    if (project.coverage.firstEventAt && (!coverage.firstEventAt || project.coverage.firstEventAt < coverage.firstEventAt)) coverage.firstEventAt = project.coverage.firstEventAt;
    if (project.coverage.lastEventAt && (!coverage.lastEventAt || project.coverage.lastEventAt > coverage.lastEventAt)) coverage.lastEventAt = project.coverage.lastEventAt;
    warnings.push(...project.warnings.map((warning) => ({ ...warning, projectId: project.projectId })));
  }
  return {
    schemaVersion: SNAPSHOT_SCHEMA,
    generatedAt: new Date(timestamp).toISOString(),
    timeRange: { days, since: new Date(cutoff).toISOString(), until: new Date(timestamp).toISOString(), weekBoundary: "UTC_MONDAY" },
    projects,
    metrics,
    dailyActivity: buildDailyActivity(allEvents, { cutoff, now: timestamp }),
    coverage,
    warnings,
    insights: projects.flatMap((project) => project.insights),
    insightOverflow: projects.reduce((sum, project) => {
      for (const [code, count] of Object.entries(project.insightOverflow)) sum[code] = (sum[code] ?? 0) + count;
      return sum;
    }, {}),
    healthHistory: projects.flatMap((project) => project.healthHistory.map((sample) => ({ projectId: project.projectId, ...sample }))),
    taskFunnel: {
      tasks: projects.flatMap((project) => project.taskFunnel.tasks),
      unlinkedEvents: projects.reduce((sum, project) => sum + project.taskFunnel.unlinkedEvents, 0),
    },
  };
}
