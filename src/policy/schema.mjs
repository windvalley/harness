import { globToRegExp } from "../lib/glob.mjs";

/**
 * 规则文件的加载期校验。
 * 引擎对缺字段是容错的（paths ?? []），拼错的 kind 或字段名会让规则静默失效：
 * 拦截看起来还在，实际什么都不做。这里把这类问题变成可报告的清单。
 *
 * 只报告、不改变判定：实时拦截在每次工具调用前运行，配置写坏时让所有调用都失败
 * 比放行一条失效的规则更糟。doctor、harness rules 与 conformance 负责把它们报出来。
 */

export const RULE_KINDS = [
  "read-protect",
  "write-protect",
  "content-forbid",
  "generated-header",
  "shell-forbid",
  "shell-secret-access",
  "commit-forbid",
  "commit-message",
  "branch-name",
];

// preset 由 resolvePolicy 写入，不是项目写的字段。
const INTERNAL = ["preset"];
const COMMON = ["id", "kind", "reason", "fix", ...INTERNAL];

const FIELDS = {
  "read-protect": ["paths", "allow", "when", "allowIgnored"],
  "write-protect": ["paths", "allow", "when", "allowIgnored", "includeShell", "layer"],
  "content-forbid": ["paths", "patterns", "when", "layer"],
  "generated-header": ["paths", "headerPatterns"],
  "shell-forbid": ["patterns", "scope", "when", "layer", "dequote"],
  "shell-secret-access": ["patterns", "allowVerbs", "when"],
  "commit-forbid": ["when"],
  "branch-name": ["pattern", "example"],
  "commit-message": [
    "lang", "langScope", "allowLatinTerms", "types", "header", "body",
    "ignore", "ignoreAuthors", "example", "pattern", "forbidPatterns",
  ],
};

const REQUIRED = {
  "read-protect": ["paths"],
  "write-protect": ["paths"],
  "content-forbid": ["paths", "patterns"],
  "generated-header": ["paths", "headerPatterns"],
  "shell-forbid": ["patterns"],
  "shell-secret-access": ["patterns"],
  "commit-forbid": [],
  "branch-name": ["pattern"],
  "commit-message": [],
};

const WHEN_VALUES = ["main-worktree", "linked-worktree", "on-main", "not-on-main", "plan-pending"];
const LAYERS = ["agent"];
const SCOPES = ["whole"];
const DEQUOTE_VALUES = ["words"];

const isStringList = (value) => Array.isArray(value) && value.every((item) => typeof item === "string");
const isBoolean = (value) => typeof value === "boolean";

function regexProblem(pattern) {
  try {
    new RegExp(pattern);
    return null;
  } catch (error) {
    return error.message;
  }
}

function globListProblem(list) {
  for (const glob of list) {
    try {
      globToRegExp(glob);
    } catch (error) {
      return `${glob}: ${error.message}`;
    }
  }
  return null;
}

/** 一条规则的问题列表；每条都写成「规则 id: 原因」，可以直接显示给人。 */
export function ruleProblems(rule, index = 0) {
  const at = rule?.id ? `${rule.id}` : `rules[${index}]`;
  const problems = [];
  if (!rule || typeof rule !== "object" || Array.isArray(rule)) return [`${at}: 规则必须是对象`];
  if (typeof rule.id !== "string" || rule.id.trim() === "") problems.push(`${at}: 缺少非空字符串 id`);
  if (typeof rule.kind !== "string") {
    problems.push(`${at}: 缺少 kind，这条规则不会生效`);
    return problems;
  }
  if (!RULE_KINDS.includes(rule.kind)) {
    const near = RULE_KINDS.find((kind) => kind.startsWith(rule.kind.slice(0, 4)) || rule.kind.startsWith(kind.slice(0, 4)));
    problems.push(`${at}: 未知的 kind「${rule.kind}」，这条规则不会生效${near ? `，是不是想写 ${near}` : ""}`);
    return problems;
  }
  const allowed = FIELDS[rule.kind];
  for (const key of Object.keys(rule)) {
    if (!COMMON.includes(key) && !allowed.includes(key)) problems.push(`${at}: kind 为 ${rule.kind} 的规则不认识字段 ${key}，它不会生效`);
  }
  for (const key of REQUIRED[rule.kind]) {
    if (rule[key] === undefined) problems.push(`${at}: 缺少 ${key}`);
  }
  for (const key of ["paths", "allow", "patterns", "headerPatterns", "allowVerbs"]) {
    if (rule[key] !== undefined && !isStringList(rule[key])) problems.push(`${at}: ${key} 必须是字符串数组`);
  }
  if (rule.paths !== undefined && isStringList(rule.paths)) {
    const bad = globListProblem(rule.paths);
    if (bad) problems.push(`${at}: paths 里有无法解析的 glob ${bad}`);
  }
  for (const key of ["patterns", "headerPatterns"]) {
    if (isStringList(rule[key])) {
      for (const pattern of rule[key]) {
        const bad = regexProblem(pattern);
        if (bad) problems.push(`${at}: ${key} 里的正则无法编译 ${pattern}: ${bad}`);
      }
    }
  }
  if (rule.kind === "branch-name" && rule.pattern !== undefined) {
    if (typeof rule.pattern !== "string") problems.push(`${at}: pattern 必须是字符串`);
    else {
      const bad = regexProblem(rule.pattern);
      if (bad) problems.push(`${at}: pattern 正则无法编译: ${bad}`);
    }
  }
  if (rule.example !== undefined && typeof rule.example !== "string") problems.push(`${at}: example 必须是字符串`);
  for (const key of ["allowIgnored", "includeShell"]) {
    if (rule[key] !== undefined && !isBoolean(rule[key])) problems.push(`${at}: ${key} 必须是布尔值`);
  }
  if (rule.dequote !== undefined && !DEQUOTE_VALUES.includes(rule.dequote)) {
    problems.push(`${at}: dequote 只能是 ${DEQUOTE_VALUES.join("、")}`);
  }
  if (rule.when !== undefined && !WHEN_VALUES.includes(rule.when)) {
    problems.push(`${at}: when 只能是 ${WHEN_VALUES.join("、")}，当前是 ${rule.when}`);
  }
  if (rule.layer !== undefined && !LAYERS.includes(rule.layer)) problems.push(`${at}: layer 只能是 ${LAYERS.join("、")}`);
  if (rule.scope !== undefined && !SCOPES.includes(rule.scope)) problems.push(`${at}: scope 只能是 ${SCOPES.join("、")}`);
  if (["read-protect", "write-protect", "content-forbid", "shell-forbid"].includes(rule.kind) &&
      typeof rule.reason !== "string") problems.push(`${at}: 缺少 reason，拒绝信息里会没有原因`);
  if (typeof rule.fix !== "string" && rule.kind !== "commit-message" && rule.kind !== "branch-name") {
    problems.push(`${at}: 缺少 fix，Agent 被拒后拿不到正确做法`);
  }
  return problems;
}

/** 一个项目策略里全部规则的问题；presets 只用于定位，规则本身来自 resolvePolicy 的结果。 */
export function policyProblems(resolved) {
  const problems = [];
  const seen = new Map();
  for (const [index, rule] of (resolved?.rules ?? []).entries()) {
    problems.push(...ruleProblems(rule, index));
    const id = rule?.id;
    if (typeof id === "string") seen.set(id, (seen.get(id) ?? 0) + 1);
  }
  for (const [id, count] of seen) {
    if (count > 1) problems.push(`${id}: 规则 id 重复 ${count} 次，只有最后一条生效`);
  }
  return problems;
}
