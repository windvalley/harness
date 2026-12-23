import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, locatePath, refExists } from "../lib/git.mjs";
import { dataDir, existingDataDir, readLedger } from "../lib/store.mjs";
import { locateSegments } from "../policy/engine.mjs";

// 会话与任务分支的关联：实时拦截看到 Agent 在哪些任务分支上动过手，收尾检查就核对哪些分支。
// 会话常停在主 Worktree、用 cd 去任务 Worktree 干活，所以不按会话目录判断，而按每次调用实际落在哪个分支记录。

// 推进交付的 harness 命令；Agent 按规则都会写 --branch。只列计划、只做核对的 --plan 与 --dry-run 不算。
const DELIVERY_STEP = /(?:^|[\s/])harness(?:\.mjs)?\s+(?:approve|verify|review|merge|submit)\b/;
const PREVIEW_FLAG = /\s--(?:plan|dry-run)\b/;
const BRANCH_FLAG = /\s--branch(?:=|\s+)("[^"]+"|'[^']+'|[^\s;&|]+)/;
// 会话记录保留的天数，过期的在新会话写入时顺带清掉。
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// 分支活动时间的最短刷新间隔；同一分支十分钟内的重复调用不重复写文件，切回其他分支时立即刷新。
const LAST_REFRESH_MS = 10 * 60 * 1000;
// 允许的时钟偏差；比当前时间还晚这么多的记录视为不可信，不参与推断。
const CLOCK_SKEW_MS = 5 * 60 * 1000;

function taskBranch(branch) {
  return branch && !["main", "master"].includes(branch) ? branch : null;
}

// 引号里的文字（提交信息、--note 原话）不是命令，提到 harness review 也不算推进交付。
function maskQuoted(text) {
  return text.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""');
}

/**
 * 一次工具调用涉及的任务分支。
 * 写文件按落点所在 Worktree 的分支；命令里认推进交付的 harness 命令（--branch）与 git commit（按它执行的目录）。
 */
export function callBranches({ root, call, context, cwd }) {
  if (call.kind === "write") {
    const branch = context.outsideRepo ? null : taskBranch(context.branch);
    return branch ? [branch] : [];
  }
  if (call.kind !== "shell" || !call.command) return [];
  const branches = new Set();
  for (const segment of locateSegments(String(call.command), cwd)) {
    const command = maskQuoted(segment.norm);
    if (DELIVERY_STEP.test(command)) {
      if (PREVIEW_FLAG.test(command)) continue;
      const flag = segment.norm.match(BRANCH_FLAG);
      const branch = taskBranch(flag?.[1].replace(/^["']|["']$/g, ""));
      if (branch) branches.add(branch);
    } else if (/^git\s+commit\b/.test(command) && segment.dir) {
      const place = locatePath(root, segment.dir);
      const branch = place.outsideRepo ? null : taskBranch(place.branch);
      if (branch) branches.add(branch);
    }
  }
  return [...branches];
}

function sessionsDir(root) {
  const dir = join(dataDir(root), "sessions");
  mkdirSync(dir, { recursive: true });
  return dir;
}

function sessionFile(root, client, session) {
  const key = createHash("sha256").update(`${client}:${session}`).digest("hex").slice(0, 32);
  return join(sessionsDir(root), `${key}.json`);
}

export function readSession(root, { client, session }) {
  const file = sessionFile(root, client, session);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function saveSession(root, state) {
  const file = sessionFile(root, state.client, state.session);
  // 并行的工具调用会同时写，先写临时文件再改名，读到的总是完整内容。
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(temp, file);
}

function pruneSessions(root) {
  const dir = sessionsDir(root);
  const now = Date.now();
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    try {
      if (now - statSync(file).mtimeMs > SESSION_TTL_MS) rmSync(file, { force: true });
    } catch {
      // 并发清理时文件可能已经不在。
    }
  }
}

/**
 * 记下会话涉及的任务分支。
 * since 只在该分支首次出现时写入；last 随活动刷新，交付通知按它判断哪个会话最近还在推进该分支。
 * 同一分支十分钟内的重复调用不再写文件；切回其他分支时立即刷新 last，保证最近活动时间可用来归因。
 */
export function noteSession(root, { client, session, branches }) {
  if (!session || branches.length === 0) return;
  const existing = readSession(root, { client, session });
  const state = existing ?? { client, session, branches: {} };
  // 记录同时服务收尾检查，缺失的字段按空补齐，避免旧记录让写入出错。
  if (!state.branches || typeof state.branches !== "object") state.branches = {};
  const at = new Date().toISOString();
  const now = Date.now();
  let changed = false;
  for (const branch of branches) {
    const touched = state.branches[branch];
    if (!touched) {
      state.branches[branch] = { since: at, last: at };
      state.lastBranch = branch;
      changed = true;
      continue;
    }
    const last = Date.parse(touched.last ?? "");
    if (!Number.isFinite(last) || now - last >= LAST_REFRESH_MS || state.lastBranch !== branch) {
      touched.last = at;
      state.lastBranch = branch;
      changed = true;
    }
  }
  if (!changed) return;
  if (!existing) pruneSessions(root);
  saveSession(root, state);
}

function claimQuestionToolUse(root, { client, session, toolUseId }) {
  const key = createHash("sha256").update(JSON.stringify([client, session, toolUseId])).digest("hex");
  const file = join(sessionsDir(root), `${key}.question`);
  try {
    // 多个进程重放同一回执时只有一个能创建标记。标记随会话文件一起清理。
    writeFileSync(file, "", { flag: "wx" });
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
}

// 工具调用涉及的任务分支，按最近活动时间倒序；旧记录缺少 last 时退回 since；没有记录或读取失败时返回空数组。
export function sessionTaskBranches(root, { client, session }) {
  if (!session) return [];
  try {
    const state = readSession(root, { client, session });
    if (!state?.branches || typeof state.branches !== "object" || Array.isArray(state.branches)) return [];
    const now = Date.now();
    return Object.entries(state.branches)
      .filter(([branch]) => taskBranch(branch) && refExists(root, `refs/heads/${branch}`))
      .map(([branch, touched], index) => {
        const at = Date.parse(touched?.last ?? touched?.since ?? "");
        const trusted = Number.isFinite(at) && at <= now + CLOCK_SKEW_MS ? at : Number.NEGATIVE_INFINITY;
        return { branch, index, at: trusted };
      })
      .sort((left, right) => right.at - left.at || left.index - right.index)
      .map(({ branch }) => branch);
  } catch {
    return [];
  }
}

/** 本地任务分支名称，供提问正文明确提到分支但会话尚未记录时归因使用；读取失败时返回空数组。 */
export function localTaskBranches(root) {
  try {
    const result = git(root, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]);
    if (result.status !== 0) return [];
    return result.stdout.split("\n").map((branch) => branch.trim()).filter((branch) => taskBranch(branch)).sort();
  } catch {
    return [];
  }
}

/**
 * 记下提问，返回这次是否需要通知。
 * 同一回执或紧接着出现的相同问题只通知一次。写入失败按需要通知处理。
 */
export function noteQuestion(root, { client, session, fingerprint, toolUseId }) {
  if (!session || !fingerprint) return false;
  try {
    const existing = readSession(root, { client, session });
    if (!existing) pruneSessions(root);
    if (toolUseId && !claimQuestionToolUse(root, { client, session, toolUseId })) return false;
    if (existing?.lastQuestion === fingerprint) return false;
    const state = existing ?? { client, session, branches: {} };
    // 记录同时服务收尾检查，缺失的字段按空补齐，避免旧记录让收尾检查出错。
    if (!state.branches || typeof state.branches !== "object") state.branches = {};
    state.lastQuestion = fingerprint;
    saveSession(root, state);
  } catch {
    return true;
  }
  return true;
}

/** 提问通知实际送达后，把随通知一并列出的待人工事项记为已提示；记录失败时后续 Stop 最多多提醒一次。 */
export function noteQuestionHuman(root, { client, session, human }) {
  if (!session || !Array.isArray(human) || human.length === 0) return;
  try {
    const state = readSession(root, { client, session });
    if (!state) return;
    const covered = human.filter((item) => item && typeof item.branch === "string" && item.branch && typeof item.text === "string" && item.text);
    if (covered.length === 0) return;
    const notified = { ...(state.notifiedHuman && typeof state.notifiedHuman === "object" && !Array.isArray(state.notifiedHuman) ? state.notifiedHuman : {}) };
    const questionCovered = { ...(state.questionCovered && typeof state.questionCovered === "object" && !Array.isArray(state.questionCovered) ? state.questionCovered : {}) };
    for (const item of covered) {
      notified[item.branch] = item.text;
      questionCovered[item.branch] = item.text;
    }
    state.notifiedHuman = notified;
    state.questionCovered = questionCovered;
    saveSession(root, state);
  } catch {
    // 记录失败不改变已发出的通知结果。
  }
}

/** 收尾检查放行过的“没有上报阻塞就结束”：只认针对分支当前顶端的最后一次，分支之后有新提交就不再提示。 */
export function unresolvedStop(root, branch, head) {
  const last = readLedger(root)
    .filter((event) => event.event === "stop.unresolved" && event.branch === branch)
    .at(-1);
  return last && last.head === head ? last : null;
}

// 交付命令由 Agent 执行，进程里没有客户端与会话上下文；会话记录已按分支记下客户端和会话标识，可据此反查。
// 适配器标识都是小写字母开头的小写标识，形状不符的记录不参与推断。
const CLIENT_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

/**
 * 最近还在该任务分支上活动的会话所用的客户端标识与会话标识。
 * 按 last（旧记录没有时退回 since）取最近的一条；超过保留期或时间戳来自未来的记录不参与推断。
 * 记录缺少可用的会话标识时 session 为 null，客户端仍照常返回，通知只省略会话字段。
 * 查询只读：数据目录或会话目录不存在、不可读时直接返回 null，不创建它们，通知省略对应字段。
 */
export function sessionForBranch(root, branch) {
  const name = taskBranch(String(branch ?? "").trim());
  if (!name) return null;
  let dir;
  let entries;
  try {
    dir = join(existingDataDir(root), "sessions");
    entries = readdirSync(dir);
  } catch {
    // 数据目录或会话目录还不存在，或者被同名文件占住；推断只是可选的补充信息，直接放弃。
    return null;
  }
  const now = Date.now();
  let best = null;
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    try {
      const state = JSON.parse(readFileSync(join(dir, entry), "utf8"));
      const touched = state?.branches?.[name];
      if (!touched) continue;
      // 旧记录只有 since，只能退回首次触达时间；新记录带 last，按最近活动排序。
      const at = Date.parse(touched.last ?? touched.since ?? "");
      // 时间戳缺失、非法或明显来自未来的记录不参与推断。
      if (!Number.isFinite(at) || at > now + CLOCK_SKEW_MS) continue;
      if (now - at > SESSION_TTL_MS) continue;
      if (best && at <= best.at) continue;
      if (typeof state.client !== "string" || !CLIENT_NAME.test(state.client)) continue;
      const session = typeof state.session === "string" && state.session.trim() ? state.session : null;
      best = { at, client: state.client, session };
    } catch {
      // 损坏或并发清理中的记录不参与推断。
    }
  }
  return best ? { client: best.client, session: best.session } : null;
}
