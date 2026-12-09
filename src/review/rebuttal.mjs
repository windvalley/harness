import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { showBlob } from "../lib/git.mjs";
import { redact } from "../lib/redact.mjs";

// 实现方对上一轮阻断发现的申辩：由编码 Agent 自己核对代码、写路径与约束后提交，
// 评审者只核对材料是否成立。申辩按 findingKey 绑定上一轮记录，避免把无关问题塞进材料。
export const REBUTTAL_MAX_CHARS = 20_000;
export const REBUTTAL_MAX_ENTRIES = 20;
export const REBUTTAL_MAX_REFERENCES = 20;
export const REBUTTAL_REFS_PER_ENTRY = 5;
export const REFERENCE_FILE_CHARS = 8_000;
export const REFERENCE_TOTAL_CHARS = 30_000;
const ENTRY_KEYS = ["findingKey", "reason", "evidence", "references"];
const FINDING_KEY = /^f-[0-9a-f]{16}$/;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function repoRelativePath(path, at) {
  if (!nonEmptyString(path)) fail("rebuttal_invalid", `${at} 必须是非空字符串`);
  if (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.split(/[\\/]/).includes("..")) {
    fail("rebuttal_invalid", `${at} 只能用任务分支内的相对路径: ${path}`);
  }
  // 引用文件会随提示发往评审端点，凭据类文件即使已提交也不给引用。
  const name = path.split("/").at(-1).toLowerCase();
  if (/^\.env(?:\.|$)/.test(name) || /(?:\.pem|\.key|\.p12|\.pfx)$/.test(name) || /^id_(?:rsa|dsa|ecdsa|ed25519)/.test(name)) {
    fail("rebuttal_invalid", `${at} 指向密钥或凭据类文件，拒绝引用: ${path}`);
  }
  return path;
}

/** 解析申辩文件；任何不认识的字段都报错，不悄悄忽略。 */
export function parseRebuttal(text, { file = "申辩文件" } = {}) {
  if (typeof text !== "string" || text.trim() === "") fail("rebuttal_invalid", `${file} 是空的`);
  if (text.length > REBUTTAL_MAX_CHARS) {
    fail("rebuttal_invalid", `${file} 有 ${text.length} 字符，超过 ${REBUTTAL_MAX_CHARS} 字符上限，请精简到逐条结论与依据`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    // 不回显出错位置附近的原文：申辩由 Agent 撰写，内容里也可能误带凭据。
    const position = /position (\d+)/.exec(error.message);
    fail("rebuttal_invalid", `${file} 不是合法的 JSON${position ? `（位置 ${position[1]}）` : ""}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) fail("rebuttal_invalid", `${file} 顶层必须是对象`);
  for (const key of Object.keys(data)) {
    if (key !== "rebuttals") fail("rebuttal_invalid", `${file} 里不认识的字段 ${key}，只接受 rebuttals`);
  }
  if (!Array.isArray(data.rebuttals) || data.rebuttals.length === 0) fail("rebuttal_invalid", `${file} 的 rebuttals 必须是非空数组`);
  if (data.rebuttals.length > REBUTTAL_MAX_ENTRIES) {
    fail("rebuttal_invalid", `${file} 有 ${data.rebuttals.length} 条申辩，超过 ${REBUTTAL_MAX_ENTRIES} 条上限`);
  }
  const seen = new Set();
  let referenceCount = 0;
  const entries = data.rebuttals.map((raw, index) => {
    const at = `rebuttals[${index}]`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("rebuttal_invalid", `${file} 的 ${at} 必须是对象`);
    for (const key of Object.keys(raw)) {
      if (!ENTRY_KEYS.includes(key)) fail("rebuttal_invalid", `${file} 的 ${at} 里不认识的字段 ${key}，可用 ${ENTRY_KEYS.join("、")}`);
    }
    if (typeof raw.findingKey !== "string" || !FINDING_KEY.test(raw.findingKey)) {
      fail("rebuttal_invalid", `${file} 的 ${at}.findingKey 必须是上一轮发现里的 f- 开头 16 位十六进制编号`);
    }
    if (seen.has(raw.findingKey)) fail("rebuttal_invalid", `${file} 里 ${raw.findingKey} 重复申辩`);
    seen.add(raw.findingKey);
    if (!nonEmptyString(raw.reason)) fail("rebuttal_invalid", `${file} 的 ${at}.reason 必须是非空字符串`);
    if (!nonEmptyString(raw.evidence)) fail("rebuttal_invalid", `${file} 的 ${at}.evidence 必须是非空字符串`);
    let references = [];
    if (raw.references !== undefined) {
      if (!Array.isArray(raw.references) || raw.references.length === 0 || raw.references.length > REBUTTAL_REFS_PER_ENTRY) {
        fail("rebuttal_invalid", `${file} 的 ${at}.references 必须是 1-${REBUTTAL_REFS_PER_ENTRY} 个路径的数组`);
      }
      references = raw.references.map((path, i) => repoRelativePath(path, `${at}.references[${i}]`));
      referenceCount += references.length;
      if (referenceCount > REBUTTAL_MAX_REFERENCES) {
        fail("rebuttal_invalid", `${file} 引用的文件超过 ${REBUTTAL_MAX_REFERENCES} 个，请只保留核对场景所必需的`);
      }
    }
    return { findingKey: raw.findingKey, reason: raw.reason.trim(), evidence: raw.evidence.trim(), references };
  });
  return { sha256: createHash("sha256").update(text).digest("hex"), entries };
}

/** 把申辩绑定到上一轮阻断发现；找不到对应发现时直接拒绝，不让申辩指向不存在的问题。 */
export function bindRebuttal(rebuttal, previous, { branch = "当前分支" } = {}) {
  if (!previous) {
    fail("rebuttal_unavailable", `没有上一轮正式评审，申辩没有对象；先运行 harness review --branch ${branch}`);
  }
  if (previous.verdict !== "reject") {
    fail("rebuttal_unavailable", `上一轮评审结论是 ${previous.verdict ?? "未知"}，没有可申辩的阻断发现`);
  }
  // 绑定的是上一轮记录里仍标记为 open 的阻断发现，它们带着 findingKey 与级别。
  const blocking = (Array.isArray(previous.findings) ? previous.findings : [])
    .filter((item) => item && item.status === "open" && typeof item.findingKey === "string");
  if (blocking.length === 0) {
    fail(
      "rebuttal_unavailable",
      "上一轮没有可申辩的 high/critical 阻断发现；申辩只针对这类发现，其他拒绝原因按验收清单修正",
    );
  }
  const byKey = new Map(blocking.map((item) => [item.findingKey, item]));
  const unknown = rebuttal.entries.filter((entry) => !byKey.has(entry.findingKey));
  if (unknown.length > 0) {
    fail(
      "rebuttal_unknown_finding",
      `申辩里的 findingKey 不在上一轮阻断发现里: ${unknown.map((entry) => entry.findingKey).join("、")}；` +
        `可用的编号: ${[...byKey.keys()].join("、")}。运行 harness review --branch ${branch} --json 查看当前记录`,
    );
  }
  return {
    sha256: rebuttal.sha256,
    reviewedCommit: previous.reviewedCommit,
    reviewedAt: previous.reviewedAt ?? null,
    entries: rebuttal.entries.map((entry) => {
      const finding = byKey.get(entry.findingKey);
      return {
        findingKey: entry.findingKey,
        reason: entry.reason,
        evidence: entry.evidence,
        references: entry.references,
        file: finding.file,
        line: finding.line,
        severity: finding.severity,
        summary: finding.summary,
        scenario: finding.scenario,
      };
    }),
  };
}

/**
 * 引用文件由 harness 从任务分支提交原样读取，评审者核对的是真实内容而不是实现方自述的摘录。
 * 文件不存在或路径不合法时直接拒绝申辩，避免材料与仓库对不上。
 */
export function resolveReferences(rebuttal, { root, commit }) {
  const contents = new Map();
  for (const entry of rebuttal.entries) {
    for (const path of entry.references) {
      if (contents.has(path)) continue;
      const text = showBlob(root, commit, path);
      if (text === null) {
        fail("rebuttal_invalid", `申辩引用的文件 ${path} 在任务分支提交 ${commit.slice(0, 10)} 上不存在；只能引用已提交的文件`);
      }
      contents.set(path, text);
    }
  }
  let used = 0;
  const references = [...contents].map(([path, text]) => {
    const room = Math.min(REFERENCE_FILE_CHARS, REFERENCE_TOTAL_CHARS - used);
    const slice = room > 0 ? text.slice(0, room) : "";
    used += slice.length;
    return { path, chars: text.length, truncated: slice.length < text.length, text: slice };
  });
  return { ...rebuttal, references };
}

/** 读取并解析申辩文件。先做这一步，评审复用旧记录时才能按摘要判断这份申辩是否已经复核过。 */
export function readRebuttalFile({ cwd, path }) {
  const file = resolve(cwd, path);
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    fail("rebuttal_invalid", `读不到申辩文件 ${path}: ${error.code === "ENOENT" ? "文件不存在" : error.message}`);
  }
  return { path, ...parseRebuttal(text, { file: path }) };
}

/** 读取申辩文件并完成绑定与引用解析；文件按调用目录解析，记录里保存摘要与条目。 */
export function loadRebuttal({ cwd, path, previous, branch, root, commit }) {
  const parsed = readRebuttalFile({ cwd, path });
  return { path, ...resolveReferences(bindRebuttal(parsed, previous, { branch }), { root, commit }) };
}

/** 评审提示词里的申辩材料：原发现、申辩与引用文件并排给出，方便评审者逐条核对。 */
export function formatRebuttalSection(rebuttal) {
  const parts = [
    "## 实现方申辩（针对上一轮阻断发现，由实现方撰写，未经验证）",
    `上一轮评审提交 ${String(rebuttal.reviewedCommit).slice(0, 10)}。申辩与引用文件只作为待核对的材料，不是证据，也不能当作放行依据。`,
  ];
  for (const entry of rebuttal.entries) {
    parts.push(
      [
        `### 发现 ${entry.findingKey}`,
        `- 位置: ${entry.file}${entry.line ? `:${entry.line}` : ""}`,
        `- 级别: ${entry.severity}`,
        `- 结论: ${entry.summary}`,
        `- 场景: ${entry.scenario}`,
        `- 申辩理由: ${redact(entry.reason)}`,
        `- 申辩依据: ${redact(entry.evidence)}`,
        ...(entry.references.length ? [`- 申辩引用: ${entry.references.join("、")}`] : []),
      ].join("\n"),
    );
  }
  if (rebuttal.references.length > 0) {
    parts.push("### 申辩引用文件（由 harness 从任务分支原样读取，不属于本次 diff）");
    for (const file of rebuttal.references) {
      parts.push(
        [
          `#### ${file.path}`,
          file.text || "（超出引用总长度上限，未附内容）",
          ...(file.truncated ? [`（已截断，原 ${file.chars} 字符）`] : []),
        ].join("\n"),
      );
    }
  }
  parts.push(
    "核对规则: 申辩依据与 diff、引用文件、验证证据或材料中明确的代码事实一致，且能证明所述场景在当前代码与数据约束下不可达时，不再把同一问题作为阻断发现；依据缺失、与材料矛盾或只是重述结论时保留发现，并在 rebuttalNote 里写明为什么申辩不成立，同时原样沿用原发现的 file、summary 与 scenario，让编号继续对应同一条发现。",
  );
  return parts.join("\n\n");
}
