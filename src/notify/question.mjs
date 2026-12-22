import { createHash } from "node:crypto";
import { currentBranch, repoRoot } from "../lib/git.mjs";
import { loadGuardProject } from "../lib/config.mjs";
import { notifyBestEffort } from "./notify.mjs";
import { localTaskBranches, noteQuestion, noteQuestionHuman, sessionTaskBranches } from "../stop/session.mjs";

// 等待回答的工具在 PreToolUse 通知，否则用户回答前工具不会返回。
// Claude Desktop 的 wrap_up 会先展示卡片并返回回执，只有确认展示后才通知。
export const CLAUDE_WRAP_UP_TOOL = "mcp__ccd_turn__wrap_up";

// 工具名最后一段（MCP 工具形如 mcp__<server>__<tool>）按小写比较。
const ASK_TOOL_NAMES = new Set([
  "askuserquestion",
  "ask_user_question",
  "ask_user",
  "ask_question",
  "ask_question_to_user",
  "ask_followup_question",
  "request_user_input",
  "prompt_user",
  "wrap_up",
  "question",
  "clarify",
  "clarification",
]);
const ASK_TOOL_PATTERN = /(?:^|_)(?:ask|question|clarif|prompt)(?:_|$)/;

function text(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function labels(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((entry) => text(entry?.label) ?? text(entry?.title) ?? text(entry?.value))
    .filter(Boolean);
}

/** 提问类工具名：已知名称，或名字里带 ask / question / clarif / prompt 的工具（含 MCP 工具）。 */
export function isAskTool(tool) {
  if (typeof tool !== "string" || !tool) return false;
  const base = baseName(tool);
  return ASK_TOOL_NAMES.has(base) || ASK_TOOL_PATTERN.test(base);
}

function baseName(tool) {
  return String(tool).toLowerCase().split("__").at(-1);
}

/**
 * 从工具调用里取出等待用户回答的提问，返回 { text, options }；不是提问时返回 null。
 * 只认带问题正文的调用；只有单个 question 字段时还要求工具名是已知的提问工具，避免把检索参数当成提问。
 */
export function questionFrom(tool, input) {
  if (!isAskTool(tool) || !input || typeof input !== "object" || Array.isArray(input)) return null;
  const questions = Array.isArray(input.questions) ? input.questions.filter((item) => item && typeof item === "object") : null;
  const asked = text(input.ask);
  const single = text(input.question);
  const fromQuestions = questions?.map((item) => text(item.question) ?? text(item.prompt)).find(Boolean) ?? null;
  const body = asked ?? fromQuestions ?? single;
  if (!body) return null;
  const nested = (questions ?? []).flatMap((item) => labels(item.options));
  const options = [...new Set([...labels(input.actions), ...labels(input.options), ...nested])].slice(0, 6);
  // 只有单个 question 字段时：MCP 工具要么带选项，要么本来就是已知的提问工具，否则可能是检索参数。
  if (!asked && !questions && options.length === 0 && !ASK_TOOL_NAMES.has(baseName(tool))) return null;
  return { text: body, options };
}

/** 三种客户端载荷里工具名与输入的位置不同；不认识的形状返回 null。 */
export function callOf(payload) {
  if (typeof payload?.tool_name === "string") return { tool: payload.tool_name, input: payload.tool_input ?? {} };
  if (typeof payload?.toolCall?.name === "string") return { tool: payload.toolCall.name, input: payload.toolCall.args ?? {} };
  if (typeof payload?.name === "string") return { tool: payload.name, input: payload.arguments ?? payload.tool_input ?? {} };
  return null;
}

/** 同一会话里内容相同的问题只通知一次：指纹只看问题正文与选项，不看时间。 */
function questionFingerprint(tool, found) {
  return createHash("sha256").update([tool, found.text, ...found.options].join("\0")).digest("hex").slice(0, 32);
}

const ASCII_TOKEN = /[!-~]/;

function tokenBefore(text, end) {
  let start = end;
  while (start > 0 && ASCII_TOKEN.test(text[start - 1])) start -= 1;
  return text.slice(start, end);
}

function tokenAfter(text, start) {
  let end = start;
  while (end < text.length && ASCII_TOKEN.test(text[end])) end += 1;
  return text.slice(start, end);
}

/** 只按问题正文与选项里的完整任务分支名归因，避免前缀误选或把 recap 里提到的历史分支算进来。 */
function questionBranches(found, taskBranches) {
  if (taskBranches.length === 0) return [];
  const visible = [found.text, ...found.options].join("\n");
  const covered = [];
  const matched = new Set();
  for (const branch of [...taskBranches].sort((left, right) => right.length - left.length)) {
    let index = visible.indexOf(branch);
    while (index !== -1) {
      const end = index + branch.length;
      const prefix = tokenBefore(visible, index);
      const suffix = tokenAfter(visible, end);
      // 分支名允许的字符很多；同一 ASCII 词里前后还有字母数字时视为更长引用的一部分，句末点号等纯标点仍是边界。
      const remotePrefix = /^(?:refs\/heads\/|refs\/remotes\/[^/]+\/|[^/]+\/)$/.test(prefix);
      const prefixOk = prefix === "" || !/[A-Za-z0-9]/.test(prefix) || remotePrefix || prefix.endsWith("=");
      const suffixOk = suffix === "" || !/[A-Za-z0-9]/.test(suffix);
      const overlapped = covered.some(([start, stop]) => index >= start && end <= stop);
      if (!overlapped && prefixOk && suffixOk) {
        matched.add(branch);
        covered.push([index, end]);
        break;
      }
      index = visible.indexOf(branch, index + 1);
    }
  }
  return taskBranches.filter((branch) => matched.has(branch));
}

function wrapUpShown(response) {
  // wrap_up 成功也可能返回未展示卡片，确认回执的第一段文本表明卡片已显示。
  const first = Array.isArray(response) ? response[0] : null;
  const receipt = first?.type === "text" ? first.text : response;
  return text(receipt)?.startsWith("Shown in the next-step box.");
}

/** 尽力发送提问通知。识别失败、缺少会话标识、未接入项目或发送出错时直接返回。 */
export async function notifyQuestion({ adapter, payload, event = "pre-tool-use", cwd, session, sessionName, env = process.env, home, fetchImpl } = {}) {
  try {
    const call = callOf(payload);
    if (!call) return;
    const desktopWrapUp = adapter?.name === "claude" && call.tool === CLAUDE_WRAP_UP_TOOL;
    const postToolUse = event === "post-tool-use";
    if (postToolUse !== desktopWrapUp) return;
    if (postToolUse && (payload.hook_event_name !== "PostToolUse" || !wrapUpShown(payload.tool_response))) return;
    const found = questionFrom(call.tool, call.input);
    if (!found || !cwd || !session) return;
    let project;
    try {
      project = loadGuardProject(cwd);
    } catch {
      return;
    }
    if (!project) return;
    let root;
    let current;
    let taskBranches;
    try {
      root = repoRoot(cwd);
      current = currentBranch(root);
      taskBranches = sessionTaskBranches(root, { client: adapter?.name, session });
    } catch {
      return;
    }
    let humanItems = [];
    if (desktopWrapUp) {
      try {
        const { unnotifiedHuman } = await import("../stop/stop.mjs");
        humanItems = unnotifiedHuman({ project, root, client: adapter?.name, session });
      } catch {
        humanItems = [];
      }
    }
    const humanBranches = [...new Set(humanItems.map((item) => item.branch))];
    const candidates = [...new Set([...taskBranches, ...localTaskBranches(root)])];
    const mentioned = questionBranches(found, candidates);
    const selected = mentioned.length > 0 ? mentioned : humanBranches.length > 0 ? humanBranches : taskBranches.slice(0, 1);
    const branch = selected.length > 0 ? selected.join("、") : current;
    if (!noteQuestion(root, {
      client: adapter?.name,
      session,
      fingerprint: questionFingerprint(call.tool, found),
      toolUseId: postToolUse ? text(payload.tool_use_id) : null,
    })) return;
    const item = found.options.length > 0 ? `${found.text}（${found.options.join(" / ")}）` : found.text;
    const items = [item, ...humanItems.map(({ branch: itemBranch, text: itemText, summary }) => ({ branch: itemBranch, text: summary ?? itemText }))];
    const delivered = await notifyBestEffort({ cwd, kind: "question", items, client: adapter?.name, branch, session, sessionName: sessionName ?? payload?.session_name, env, home, fetchImpl });
    if (delivered && desktopWrapUp && humanItems.length > 0) {
      noteQuestionHuman(root, { client: adapter?.name, session, human: humanItems });
    }
  } catch {
    // 通知尽力而为，失败不影响这次工具调用。
  }
}
