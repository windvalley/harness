import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { mainWorktreeRoot } from "../lib/git.mjs";
import { redact } from "../lib/redact.mjs";

const DEFAULT_TIMEOUT_MS = 2000;
const MAX_MESSAGE_LENGTH = 800;
const CHANNEL_KINDS = new Set(["wecom", "feishu", "webhook"]);
const KIND_TITLES = {
  waiting: "需要你处理",
  question: "需要你回答",
  stalled: "会话被反复拦回后放行，可能卡住了",
  delivered: "任务已交付",
  failed: "本地已合并，后续步骤失败",
};

export function notifyFile(env = process.env, home = homedir()) {
  return env.HARNESS_NOTIFY_FILE || join(home, ".config", "harness", "notify.json");
}

function isHttps(value) {
  try {
    return typeof value === "string" && new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function validateConfig(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "顶层必须是对象";
  if (value.version !== 1) return "version 必须为 1";
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") return "enabled 必须是布尔值";
  if (value.timeoutMs !== undefined && (!Number.isInteger(value.timeoutMs) || value.timeoutMs < 1 || value.timeoutMs > DEFAULT_TIMEOUT_MS)) {
    return `timeoutMs 必须是 1 到 ${DEFAULT_TIMEOUT_MS} 之间的整数`;
  }
  if (!Array.isArray(value.channels) || value.channels.length === 0) return "channels 必须是非空数组";
  for (let index = 0; index < value.channels.length; index += 1) {
    const channel = value.channels[index];
    if (!channel || typeof channel !== "object" || Array.isArray(channel)) return `channels[${index}] 必须是对象`;
    if (!CHANNEL_KINDS.has(channel.kind)) return `channels[${index}].kind 不受支持`;
    const address = channel.kind === "webhook" ? channel.url : channel.webhook;
    if (!isHttps(address)) return `channels[${index}] 地址必须是 HTTPS 地址`;
  }
  return null;
}

/** 缺失配置时静默禁用；错误说明只包含字段名称，不包含配置原文。 */
export function loadNotifyConfig(file) {
  let value;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return { enabled: false };
    return { enabled: false, problem: "通知配置无法读取或解析" };
  }
  const issue = validateConfig(value);
  if (issue) return { enabled: false, problem: issue };
  return {
    enabled: value.enabled !== false,
    timeoutMs: value.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    channels: value.channels.map((channel, index) => ({
      name: typeof channel.name === "string" && channel.name.trim() ? channel.name.trim() : `${channel.kind}-${index + 1}`,
      kind: channel.kind,
      ...(channel.kind === "webhook" ? { url: channel.url } : { webhook: channel.webhook }),
    })),
  };
}

function truncate(text, limit) {
  const chars = Array.from(String(text ?? ""));
  if (chars.length <= limit) return chars.join("");
  if (limit <= 3) return chars.slice(0, Math.max(0, limit)).join("");
  return `${chars.slice(0, limit - 3).join("")}...`;
}

function safeText(value) {
  return redact(String(value ?? ""))
    // 仅保留 PR/MR 链接的站点和路径；其他 URL 可能是带访问凭据的机器人或服务地址。
    .replace(/https?:\/\/[^\s'"<>，。；、）】]+/gi, (address) => {
      try {
        const url = new URL(address);
        if (/\/(?:pull|merge_requests)\/\d+$/.test(url.pathname)) return `${url.origin}${url.pathname}`;
      } catch {
        // 无法解析的地址也不外发。
      }
      return "[url]";
    })
    .replace(/(\b(?:key|signature|sig)\s*=\s*)[^&\s'"，。；、）】]+/gi, "$1***")
    .replace(/(^|[\s(（【\[{：:=])(?:"(?:\/|~\/|[A-Za-z]:[\\/])[^"\n]*"|'(?:\/|~\/|[A-Za-z]:[\\/])[^'\n]*')/g, "$1[path]")
    .replace(/(^|[\s'"(（【\[{：:=])(?:\/(?!\/)|~\/|[A-Za-z]:[\\/])[^\s'",;，。；、)）】\]}]+/g, "$1[path]")
    .replace(/\s+/g, " ").trim();
}

function itemText(item) {
  if (typeof item === "string") return safeText(item);
  if (!item || typeof item !== "object") return "";
  return [safeText(item.branch), safeText(item.text)].filter(Boolean).join("：");
}

// 通知面向人阅读，使用发送进程的本机时区，省略毫秒和偏移。
export function formatLocalTime(date = new Date(), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    calendar: "iso8601",
    numberingSystem: "latn",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const fields = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${fields.year}-${fields.month}-${fields.day} ${fields.hour}:${fields.minute}:${fields.second}`;
}

function sessionLabel({ cwd, client, session, env, home }) {
  if (client !== "claude" || !cwd || typeof session !== "string" || !/^[A-Za-z0-9._-]+$/.test(session)) return session;
  try {
    const configDir = env.CLAUDE_CONFIG_DIR || join(home ?? homedir(), ".claude");
    const projectDir = resolve(cwd).replace(/[^A-Za-z0-9]/g, "-");
    const file = join(configDir, "projects", projectDir, session, "custom-title.json");
    const title = JSON.parse(readFileSync(file, "utf8"))?.customTitle;
    return typeof title === "string" && title.trim() ? title.trim() : session;
  } catch {
    return session;
  }
}

export function buildMessage({ kind, project, client, branch, session, items = [], at = formatLocalTime() }) {
  const title = `[harness] ${KIND_TITLES[kind]}`;
  const safeProject = truncate(safeText(project || "未知项目"), 100);
  const safeClient = truncate(safeText(client), 40);
  const safeBranch = truncate(safeText(branch), 120);
  const safeSession = truncate(safeText(session), 100);
  const safeAt = truncate(safeText(at), 40);
  const lines = [title, `项目：${safeProject}`];
  if (safeClient) lines.push(`客户端：${safeClient}`);
  if (safeBranch) lines.push(`分支：${safeBranch}`);
  if (safeSession) lines.push(`会话：${safeSession}`);
  lines.push(`时间：${safeAt}`);
  const header = lines.join("\n");
  const entries = items.map(itemText).filter(Boolean);
  let body = "";
  if (entries.length > 0) {
    // 提问通知同样按“在等”列出，读的人一眼看到问题正文与可选答案。
    const label = kind === "waiting" || kind === "question" ? "\n在等：" : "\n事项：";
    const budget = MAX_MESSAGE_LENGTH - Array.from(header + label).length;
    // 在总长度预算内优先保留各项摘要。
    const itemLimit = Math.min(240, Math.max(24, Math.floor(budget / entries.length) - 3));
    body = label + truncate(entries.map((entry) => `\n- ${truncate(entry, itemLimit)}`).join(""), budget);
  }
  return {
    title,
    text: header + body,
    kind,
    project: safeProject,
    ...(safeClient ? { client: safeClient } : {}),
    branch: safeBranch,
    session: safeSession,
    at: safeAt,
  };
}

function bodyFor(channel, message) {
  if (channel.kind === "wecom") return { msgtype: "markdown", markdown: { content: message.text } };
  if (channel.kind === "feishu") return { msg_type: "text", content: { text: message.text } };
  return message;
}

async function postChannel(channel, message, signal, fetchImpl) {
  const response = await fetchImpl(channel.kind === "webhook" ? channel.url : channel.webhook, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(bodyFor(channel, message)),
    redirect: "error",
    signal,
  });
  if (response?.ok !== true) {
    return Number.isInteger(response?.status) ? `HTTP ${response.status}` : "无效 HTTP 响应";
  }
  if (channel.kind === "webhook") {
    await response.body?.cancel();
    return null;
  }
  // 两种机器人除了 HTTP 状态，还用应用层返回码表示消息是否已接收。
  const data = await response.json();
  const code = channel.kind === "wecom" ? data?.errcode : data?.code ?? data?.StatusCode;
  return code === 0 ? null : "机器人未确认接收";
}

async function sendChannel(channel, message, timeoutMs, fetchImpl) {
  const controller = new AbortController();
  let timer;
  let error;
  try {
    error = await Promise.race([
      postChannel(channel, message, controller.signal, fetchImpl).catch(() => "网络请求或响应读取失败"),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          resolve("通知请求超时");
          controller.abort();
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  return error ? { name: channel.name, ok: false, error } : { name: channel.name, ok: true };
}

/** 并发发送所有通道，从请求到读完响应都受同一时间预算约束。 */
export async function deliver(config, message, { fetchImpl = globalThis.fetch } = {}) {
  if (!config.enabled) return [];
  const results = await Promise.allSettled(config.channels.map((channel) => sendChannel(channel, message, config.timeoutMs, fetchImpl)));
  return results.map((result, index) => result.status === "fulfilled"
    ? result.value
    : { name: config.channels[index].name, ok: false, error: "通知处理失败" });
}

function writeDiagnostic(text) {
  process.stderr.write(`[harness] 通知未发送: ${text}\n`);
}

/** 通知异常只在本机输出简短诊断，永远不向门禁或交付命令抛出错误。 */
export async function notifyBestEffort({ cwd, kind, items = [], client, session, branch, at, env = process.env, home, fetchImpl = globalThis.fetch } = {}) {
  try {
    if (env.HARNESS_NOTIFY === "off") return;
    const config = loadNotifyConfig(notifyFile(env, home));
    if (config.problem) writeDiagnostic(config.problem);
    if (!config.enabled) return;
    let project;
    try {
      project = basename(mainWorktreeRoot(cwd));
    } catch {
      project = basename(String(cwd || "未知项目"));
    }
    const label = sessionLabel({ cwd, client, session, env, home });
    const message = buildMessage({ kind, project, client, branch, session: label, items, at });
    const results = await deliver(config, message, { fetchImpl });
    const failed = results.filter((item) => !item.ok);
    if (failed.length > 0) {
      const reasons = [...new Set(failed.map((item) => item.error))].join("、");
      writeDiagnostic(`${failed.length}/${results.length} 个通道失败（${reasons}）`);
    }
  } catch {
    try {
      writeDiagnostic("通知处理失败");
    } catch {
      // 连诊断输出失败也不影响门禁或交付。
    }
  }
}
