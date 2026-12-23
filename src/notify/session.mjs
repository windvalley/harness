import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const METADATA_TIMEOUT_MS = 2000;
const SAFE_SESSION = /^[A-Za-z0-9._-]+$/;

function text(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function claudeTitle(file) {
  try {
    const at = statSync(file).mtimeMs;
    const title = text(JSON.parse(readFileSync(file, "utf8"))?.customTitle);
    return title ? { title, at } : null;
  } catch {
    return null;
  }
}

function claudeLabel({ session, env, home }) {
  const configDir = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  const projectsDir = join(configDir, "projects");
  // 合并通知的 cwd 是主 Worktree，会话可能从 Linked Worktree 或任意目录启动；
  // 会话标识全局唯一，扫描各项目目录找标题，同一会话有多份时取最近修改的有效标题。
  let entries;
  try {
    entries = readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return null;
  }
  let best = null;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const found = claudeTitle(join(projectsDir, entry.name, session, "custom-title.json"));
    if (found && (!best || found.at > best.at)) best = found;
  }
  return best?.title ?? null;
}

function codexLabel({ session, env, home }) {
  const configDir = env.CODEX_HOME || join(home, ".codex");
  const lines = readFileSync(join(configDir, "session_index.jsonl"), "utf8").split("\n");
  let label = null;
  for (const line of lines) {
    if (!line.startsWith("{")) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.id === session) label = text(entry.thread_name) ?? label;
    } catch {
      // 索引单行损坏不影响其他记录。
    }
  }
  return label;
}

function dshLabel({ session, env, home }) {
  const configDir = env.DSH_HOME || join(home, ".dsh");
  const file = join(configDir, "storages", "session_projcache", "sessions", `${session}.json`);
  return text(JSON.parse(readFileSync(file, "utf8"))?.record?.rows?.title?.val);
}

function antigravityLabel({ session, home, spawnImpl }) {
  const file = join(home, ".gemini", "antigravity", "conversation_summaries.db");
  const query = `SELECT title, preview FROM conversation_summaries WHERE conversation_id = '${session}' LIMIT 1;`;
  const result = spawnImpl("sqlite3", ["-readonly", "-json", file, query], {
    encoding: "utf8",
    timeout: METADATA_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) return null;
  const [entry] = JSON.parse(result.stdout);
  return text(entry?.title) ?? text(entry?.preview);
}

/** 通用入口可显式传名称；内置客户端从各自记录读取，失败时保留会话标识。 */
export function sessionLabel({ client, session, sessionName, env = process.env, home = homedir(), spawnImpl = spawnSync }) {
  const explicit = text(sessionName);
  if (explicit) return explicit;
  if (typeof session !== "string" || !SAFE_SESSION.test(session)) return session;
  try {
    if (client === "claude") return claudeLabel({ session, env, home }) ?? session;
    if (client === "codex") return codexLabel({ session, env, home }) ?? session;
    if (client === "dsh") return dshLabel({ session, env, home }) ?? session;
    // Node 20 没有内置 SQLite，Antigravity 摘要通过系统 sqlite3 只读查询。
    if (client === "antigravity") return antigravityLabel({ session, home, spawnImpl }) ?? session;
  } catch {
    return session;
  }
  return session;
}
