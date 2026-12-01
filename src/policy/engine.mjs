import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { commonDir } from "../lib/git.mjs";
import { matchAny } from "../lib/glob.mjs";
import { branchNameProblems, resolveBranchRule } from "./branch-name.mjs";

const WRAPPERS = new Set([
  "sudo",
  "xargs",
  "env",
  "time",
  "nohup",
  "command",
  "exec",
  "nice",
  "ionice",
  "timeout",
]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const MAX_NESTING = 3;

export function toRelative(root, filePath) {
  if (!filePath) return "";
  const abs = isAbsolute(filePath) ? filePath : resolve(root, filePath);
  const rel = relative(root, abs);
  return rel.startsWith("..") ? abs : rel.split("\\").join("/");
}

export function readGeneratedHeader(root, rel, patterns) {
  const abs = resolve(root, rel);
  if (!existsSync(abs)) return null;
  let head = "";
  try {
    head = readFileSync(abs, "utf8").slice(0, 1024);
  } catch {
    return null;
  }
  return patterns.find((pattern) => new RegExp(pattern).test(head)) ?? null;
}

function deny(rule, detail) {
  return {
    decision: "deny",
    rule: rule.id,
    reason: rule.reason,
    fix: rule.fix,
    detail,
  };
}

function rulesOfKind(policy, kind) {
  return (policy.rules ?? []).filter((rule) => rule.kind === kind);
}

/**
 * 规则的放行范围：固定写在 allow 里的，加上按项目配置算出来的（例如方案目录跟着 intent.plan.markers 走）。
 * 动态范围放在 context.allowExtra 里，由调用方按落点所在项目算好，规则文件不必随项目配置改。
 */
function allowList(rule, context) {
  const extra = context.allowExtra?.[rule.id];
  if (!extra || extra.length === 0) return rule.allow ?? [];
  return [...(rule.allow ?? []), ...extra];
}

export function evaluatePath({ policy, root, relPath, access, content, existingHeader, context = {}, viaShell = false }) {
  for (const rule of rulesOfKind(policy, access === "read" ? "read-protect" : "write-protect")) {
    // 命令写文件只适用声明了 includeShell 的规则，其余写保护规则的语义仍只针对写文件类工具。
    if (viaShell && !rule.includeShell) continue;
    if (!ruleApplies(rule, context)) continue;
    // 允许写入被 Git 忽略的本机文件；交付时再按目标 tree 检查它们是否会被覆盖。
    if (rule.allowIgnored && context.ignored) continue;
    const allow = allowList(rule, context);
    if (matchAny(relPath, rule.paths ?? []) && !matchAny(relPath, allow)) {
      return deny(rule, relPath);
    }
  }
  if (access === "write" && !viaShell) {
    for (const rule of rulesOfKind(policy, "generated-header")) {
      if (!matchAny(relPath, rule.paths ?? [])) continue;
      const header = existingHeader ?? readGeneratedHeader(root, relPath, rule.headerPatterns ?? []);
      if (header) return deny(rule, relPath);
    }
    if (typeof content === "string") {
      for (const rule of rulesOfKind(policy, "content-forbid")) {
        if (!matchAny(relPath, rule.paths ?? [])) continue;
        for (const pattern of rule.patterns ?? []) {
          if (new RegExp(pattern, "i").test(content)) return deny(rule, `${relPath}: ${pattern}`);
        }
      }
    }
  }
  return { decision: "allow" };
}

const SHELL_REDIRECT = /&>>?|<<<|<<-?|<>|<&|>>|>&|>\||[<>]/y;
const REDIRECT_WORD = /(?:"(?:[^"\\]|\\[\s\S])*"|'[^']*'|\\[\s\S]|[^\s;"'\\&|<>()`])+/y;
const PIPE_OPERATORS = new Set(["|", "|&"]);

function readRedirect(command, start) {
  SHELL_REDIRECT.lastIndex = start;
  const op = SHELL_REDIRECT.exec(command)[0];
  let end = start + op.length;
  while (/[ \t]/.test(command[end] ?? "") || command.startsWith("\\\n", end)) {
    end += command[end] === "\\" ? 2 : 1;
  }
  REDIRECT_WORD.lastIndex = end;
  const word = command[end] === "#" ? "" : (REDIRECT_WORD.exec(command)?.[0] ?? "");
  return { op, word, end: end + word.length };
}

// 引号和转义也是 Shell 词的一部分；这里只还原静态值，不执行任何展开。
function redirectValue(word, { delimiter = false } = {}) {
  let value = "";
  let quote = "";
  for (let i = 0; i < word.length; i++) {
    const ch = word[i];
    if (ch === "\\" && quote !== "'") {
      const next = word[i + 1];
      if (next === undefined) return null;
      if (quote && !"\\\"$`\n".includes(next)) value += ch;
      else {
        if (next !== "\n") value += next;
        i += 1;
      }
    } else if (quote && ch === quote) quote = "";
    else if (!quote && (ch === "'" || ch === '"')) quote = ch;
    else if (!delimiter && (quote === '"' ? "$`!".includes(ch) : !quote && "$`*?[]{}!".includes(ch))) return null;
    else if (!delimiter && i === 0 && ch === "~") {
      if (word.length > 1 && word[1] !== "/") return null;
      value += homedir();
    } else value += ch;
  }
  return quote ? null : value;
}

/** 按 Shell 分隔符切开命令；非直接模式额外保留重定向与去掉重定向的命令。 */
function tokenizeCommand(command, { direct = false } = {}) {
  const items = [];
  const heredocs = [];
  let current = "";
  let redirects = [];
  let quote = "";
  let wordStart = 0;
  const flush = (op) => {
    if (current.trim()) {
      let from = 0;
      const parts = redirects.map((redir) => {
        const part = current.slice(from, redir.start);
        from = redir.end;
        return part;
      });
      parts.push(current.slice(from));
      items.push({ seg: current.trim(), body: parts.join(" ").trim(), redirects });
    }
    current = "";
    redirects = [];
    wordStart = 0;
    if (op) items.push({ op });
  };
  const endLine = (at) => {
    // 管道右侧允许先换行或写注释，这些换行不结束管道。
    flush(!current.trim() && PIPE_OPERATORS.has(items.at(-1)?.op) ? undefined : "\n");
    for (const { tag, tabs } of heredocs.splice(0)) {
      // Here-document 正文是输入，不是命令；支持同一行声明多个正文。
      while (at < command.length) {
        const next = command.indexOf("\n", at + 1);
        const end = next === -1 ? command.length : next;
        const line = command.slice(at + 1, end);
        at = end;
        if ((tabs ? line.replace(/^\t+/, "") : line) === tag) break;
      }
    }
    return at;
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "\\" && quote !== "'") {
      const next = command[++i];
      if (next === undefined) {
        if (direct) return [];
        current += ch;
        break;
      }
      if (next !== "\n") current += ch + next;
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "#" && (direct ? (!current || /\s$/.test(current)) : wordStart === current.length)) {
      i = command.indexOf("\n", i);
      if (i === -1) break;
      i = endLine(i);
      continue;
    }
    // 提前校验只看直接命令，不在子 shell、重定向、管道或条件分支里推测参数和目录。
    if (direct && ("`(){}<>|".includes(ch) || (ch === "&" && command[i + 1] !== "&"))) return [];
    if (!direct && (ch === "<" || ch === ">" || (ch === "&" && command[i + 1] === ">"))) {
      const { op, word, end } = readRedirect(command, i);
      const start = ch !== "&" && /^\d+$/.test(current.slice(wordStart)) ? wordStart : current.length;
      current += command.slice(i, end);
      redirects.push({ op, word, start, end: current.length });
      if (word && (op === "<<" || op === "<<-")) {
        heredocs.push({ tag: redirectValue(word, { delimiter: true }), tabs: op === "<<-" });
      }
      wordStart = current.length;
      i = end - 1;
      continue;
    }
    if (ch === "&" || ch === "|") {
      const next = command[i + 1];
      const paired = next === ch || (ch === "|" && next === "&");
      if (paired) i += 1;
      flush(paired ? ch + next : ch);
      continue;
    }
    if (ch === "\n") {
      i = endLine(i);
      continue;
    }
    if (ch === ";" || ch === "(" || ch === ")" || ch === "`") {
      flush(ch);
      continue;
    }
    if (ch === "{" && (i === 0 || /\s/.test(command[i - 1])) && /\s/.test(command[i + 1] ?? " ")) {
      flush(ch);
      continue;
    }
    if (ch === "}" && /\s|;/.test(command[i - 1] ?? " ") && (i === command.length - 1 || /[\s;]/.test(command[i + 1]))) {
      flush(ch);
      continue;
    }
    current += ch;
    if (/\s/.test(ch)) wordStart = current.length;
  }
  if (direct && quote) return [];
  flush();
  return items;
}

function splitCommands(command) {
  return tokenizeCommand(command).filter((item) => item.seg);
}

function stripEnvAssignments(segment) {
  return segment.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, "");
}

function stripGitGlobalOptions(segment) {
  return segment.replace(
    /\bgit\s+(?:(?:-C\s+(?:"[^"]*"|'[^']*'|\S+)|-c\s+\S+|--git-dir(?:=|\s+)\S+|--work-tree(?:=|\s+)\S+|--no-pager|-P|--no-optional-locks|--literal-pathspecs)\s+)+/g,
    "git ",
  );
}

function normalizeRm(segment) {
  const tokens = segment.split(/\s+/);
  let index = -1;
  if (tokens[0] === "rm") index = 0;
  else if (WRAPPERS.has(tokens[0])) index = tokens.slice(0, 12).indexOf("rm");
  if (index < 0) return segment;
  const rest = tokens.slice(index + 1);
  for (const arg of rest) {
    if (arg === "--") break;
    if (arg === "--recursive" || /^-[A-Za-z]*[rR][A-Za-z]*$/.test(arg)) return `rm -r ${rest.join(" ")}`;
  }
  return segment;
}

export function normalizeSegment(segment) {
  return normalizeRm(stripGitGlobalOptions(stripEnvAssignments(segment.trim())));
}

function verbOf(normalized) {
  const tokens = normalized.split(/\s+/);
  let i = 0;
  while (i < tokens.length && (WRAPPERS.has(tokens[i]) || tokens[i].startsWith("-"))) i += 1;
  const first = (tokens[i] ?? "").split("/").pop();
  return first === "git" && tokens[i + 1] ? `git ${tokens[i + 1]}` : first;
}

function nestedCommands(segment) {
  const out = [];
  const shell = segment.match(/^(?:[A-Za-z_]\w*=\S*\s+)*(\S+)\s+(?:-\S+\s+)*-\w*c\w*\s+(["'])([\s\S]*)\2\s*$/);
  if (shell && SHELLS.has(shell[1].split("/").pop())) out.push(shell[3]);
  const evaluated = segment.match(/^eval\s+(["'])([\s\S]*)\1\s*$/);
  if (evaluated) out.push(evaluated[2]);
  for (const sub of segment.matchAll(/\$\(([^()]*)\)/g)) out.push(sub[1]);
  return out;
}

export function expandSegments(command, depth = 0) {
  const result = [];
  for (const { seg: raw, body } of splitCommands(command)) {
    result.push({ raw, norm: normalizeSegment(body) });
    if (depth < MAX_NESTING) {
      for (const inner of nestedCommands(body)) result.push(...expandSegments(inner, depth + 1));
    }
  }
  return result;
}

// 一个词能否静态确定成路径：变量、命令替换、通配符、cd - 与 ~user 都不能，返回 null。
function literalWord(word) {
  if (/^'[^']*'$/.test(word)) return word.slice(1, -1);
  if (/^"(?:[^"\\]|\\.)*"$/.test(word)) {
    const inner = word.slice(1, -1);
    return /[$`\\]/.test(inner) ? null : inner;
  }
  if (/[$`\\*?[\]{}"'!]/.test(word) || word === "-" || /^~[^/]/.test(word)) return null;
  return word.replace(/^~(?=\/|$)/, homedir());
}

function resolveDir(base, word) {
  const text = literalWord(word);
  if (text === null) return null;
  if (isAbsolute(text)) return resolve(text);
  return base === null ? null : resolve(base, text);
}

function physicalDirectory(base, text) {
  if (text === null || (base === null && !isAbsolute(text))) return null;
  try {
    // 保留路径中的 ..，让文件系统先处理它前面的符号链接。
    const dir = realpathSync.native(isAbsolute(text) ? text : `${base}${sep}${text}`);
    return statSync(dir).isDirectory() ? dir : null;
  } catch {
    return null;
  }
}

const WORD = /"(?:[^"\\]|\\.)*"|'[^']*'|\S+/g;
// 同一个 shell 词可以包含引号，例如 --reason="里边的 -b 不是选项"。
const DIRECT_WORD = /(?:"(?:[^"\\]|\\.)*"|'[^']*'|\\.|[^\s"'\\])+/g;
const CONTROL_PREFIX = /^(?:(?:if|then|else|elif|do|while|until|!|time|builtin|command)\s+)+/;

/** cd 类命令改到哪个目录：不是 cd 返回 undefined，目录无法确定返回 null。 */
function cdTarget(norm, dir, { direct = false } = {}) {
  const match = norm.replace(CONTROL_PREFIX, "").match(/^(cd|pushd|popd)(?:\s+(.*))?$/s);
  if (!match) return undefined;
  if (match[1] === "popd") return null;
  const words = (match[2] ?? "").match(direct ? DIRECT_WORD : WORD) ?? [];
  if (direct) {
    if (match[1] !== "cd") return null;
    let physicalMode = false;
    while (words.length > 0) {
      const option = literalWord(words[0]);
      if (!option?.startsWith("-")) break;
      words.shift();
      if (option === "--") break;
      if (!/^-[LP]+$/.test(option)) return null;
      physicalMode = option.endsWith("P");
    }
    if (words.length !== 1) return null;
    const text = literalWord(words[0]);
    if (!text || (process.env.CDPATH && !isAbsolute(text) && !/^\.\.?(?:\/|$)/.test(text))) return null;
    const physical = physicalDirectory(dir, text);
    if (physicalMode) return physical;
    // 逻辑 cd 会先折叠 ..；两种路径得到不同目录时不推定 shell 的逻辑工作目录。
    const logical = resolveDir(dir, words[0]);
    return physical !== null && physicalDirectory(null, logical) === physical ? logical : null;
  }
  while (/^-[LPe@]+$|^--$/.test(words[0] ?? "")) words.shift();
  if (words.length === 0) return match[1] === "cd" ? homedir() : null;
  if (words.length > 1) return null;
  return resolveDir(dir, words[0]);
}

const GIT_GLOBAL_OPTIONS =
  /\bgit\s+((?:(?:-C\s+(?:"[^"]*"|'[^']*'|\S+)|-c\s+\S+|--git-dir(?:=|\s+)\S+|--work-tree(?:=|\s+)\S+|--no-pager|-P|--no-optional-locks|--literal-pathspecs)\s+)+)/;

const INDIRECT_SHELL = /^(?:\.\s|(?:source|eval|exec|export|unset|set|if|then|elif|else|fi|while|until|for|select|case|esac|function|do|done)\b)/;

/** git 命令实际作用的目录：-C 依次叠加；--git-dir、--work-tree 与 GIT_DIR 之类的环境变量让目录无法确定。 */
function gitDirOf(raw, dir, { direct = false } = {}) {
  if (/(?:^|\s)GIT_(?:DIR|WORK_TREE)=/.test(raw)) return null;
  const command = direct ? stripEnvAssignments(raw).replace(/^command\s+/, "") : raw;
  const options = command.match(GIT_GLOBAL_OPTIONS);
  if (!options || (direct && options.index !== 0)) return dir;
  if (/--git-dir|--work-tree/.test(options[1])) return null;
  let current = dir;
  for (const option of options[1].matchAll(/-C\s+("[^"]*"|'[^']*'|\S+)/g)) {
    if (!direct) {
      current = resolveDir(current, option[1]);
      continue;
    }
    const path = literalWord(option[1]);
    if (path === "") continue;
    current = physicalDirectory(current, path);
    if (current === null) break;
  }
  return current;
}

/**
 * 逐段标出命令实际在哪个目录执行（null 表示无法静态确定）。
 * cd 改变同一 shell 里后续段的目录；括号子 shell、反引号、bash -c、eval 与 $() 里的 cd 不外溢；
 * 管道或后台执行的 cd 是否生效取决于 shell，之后的目录记为无法确定。
 */
export function locateSegments(command, start, { direct = false, depth = 0 } = {}) {
  const items = tokenizeCommand(command, { direct });
  const result = [];
  const stack = [];
  let dir = start;
  let inBacktick = false;
  for (let i = 0; i < items.length; i++) {
    const { seg, body, redirects, op } = items[i];
    if (op === "(" || (op === "`" && !inBacktick)) stack.push(dir);
    if ((op === ")" || (op === "`" && inBacktick)) && stack.length) dir = stack.pop();
    if (op === "`") inBacktick = !inBacktick;
    if (!seg) continue;
    const norm = normalizeSegment(body);
    if (direct && (INDIRECT_SHELL.test(norm) || /(?:^|\s)(?:CDPATH|GIT_COMMON_DIR)=/.test(seg))) return [];
    const at = gitDirOf(body, dir, { direct });
    const pipedIn = PIPE_OPERATORS.has(items[i - 1]?.op);
    result.push({ raw: seg, norm, dir: at, shellDir: dir, redirects, pipedIn });
    if (!direct && depth < MAX_NESTING) {
      for (const inner of nestedCommands(body)) result.push(...locateSegments(inner, dir, { depth: depth + 1 }));
    }
    const target = cdTarget(direct ? stripEnvAssignments(seg) : norm, dir, { direct });
    if (target === undefined) continue;
    const next = items[i + 1]?.op;
    const detached = pipedIn || PIPE_OPERATORS.has(next) || items[i - 1]?.op === "&" || next === "&";
    dir = detached ? null : target;
  }
  return result;
}

const SIMPLE_BRANCH_OPTIONS = /^(?:-[qftl]+|--(?:no-)?(?:quiet|force|track|lock|checkout|guess-remote|relative-paths|guess|progress|ignore-other-worktrees)|--track=(?:direct|inherit))$/;

function branchCreationName(norm) {
  const match = norm.match(/^(?:command\s+)?git\s+(worktree\s+add|switch|checkout)\s+/);
  if (!match) return null;
  const args = norm.slice(match[0].length).match(DIRECT_WORD) ?? [];
  const worktree = match[1].startsWith("worktree");
  const switching = match[1] === "switch";
  const shortFlag = switching ? /^-[qf]*c(.*)$/s : /^-[qf]*b(.*)$/s;
  let name = null;
  let positional = 0;
  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    const word = literalWord(raw);
    if (word === "--") {
      if (match[1] === "checkout" && i < args.length - 1) return null;
      positional += args.length - i - 1;
      break;
    }

    const arg = word ?? raw;
    const short = arg.match(shortFlag);
    const long = switching ? arg.match(/^--create=(.*)$/s) : null;
    if (short || long || (switching && word === "--create")) {
      // 重复选项可能改写名称；@{-N} 会由 Git 按切换历史展开。
      if (name !== null) return null;
      const attached = long?.[1] ?? (short?.[1] || null);
      const operand = attached ?? args[++i] ?? "";
      name = word !== null && attached !== null ? attached : literalWord(operand);
      if (!name || name.startsWith("-") || /^@\{-\d+\}$/.test(name)) return null;
    } else if (worktree && word === "--reason") {
      if (args[++i] === undefined || literalWord(args[i]) === null) return null;
    } else if (worktree && arg.startsWith("--reason=")) {
      if (word === null && literalWord(raw.slice("--reason=".length)) === null) return null;
    } else if (word !== null && !word.startsWith("-")) {
      positional += 1;
    } else if (!SIMPLE_BRANCH_OPTIONS.test(word ?? "")) {
      // 未知参数、-B/-C、--detach 等不在这一层推测。
      return null;
    }
  }
  if (worktree ? positional < 1 || positional > 2 : positional > 1) return null;
  return name;
}

function evaluateBranchCreation({ policy, command, root, cwd = root, workdir, mainRef }) {
  if (!rulesOfKind(policy, "branch-name").length) return { decision: "allow" };
  const start = workdir === undefined ? cwd : physicalDirectory(cwd, workdir);
  if (start === null) return { decision: "allow" };
  let projectCommonDir;
  for (const { norm, dir } of locateSegments(command, start, { direct: true })) {
    if (dir === null) continue;
    const name = branchCreationName(norm);
    if (!name) continue;
    // 分支建在执行 git 的仓库，不在 worktree add 的目标路径所在的仓库。
    if (dir !== cwd) {
      try {
        if (commonDir(dir) !== (projectCommonDir ??= commonDir(root))) continue;
      } catch {
        continue;
      }
    }
    let spec;
    try {
      spec = resolveBranchRule(policy);
    } catch (error) {
      return deny({ id: "branch-name", reason: "分支命名规则不能用", fix: "请修正 .harness/policy.json 中的 branch-name 规则" }, error.message);
    }
    const [problem] = branchNameProblems({ spec, name, mainRef });
    if (problem) return deny(spec.rule, spec.example ? `${problem}；示例：${spec.example}` : problem);
  }
  return { decision: "allow" };
}

export function ruleApplies(rule, context) {
  if (!rule.when) return true;
  // 无法确定在哪个 Worktree 执行时按最严格处理：所有带条件的规则都适用。
  if (context.unknownPlace) return true;
  // 落在本仓库所有 Worktree 之外（用户目录、/tmp、别的仓库）时，按 Worktree 与分支区分的规则都不适用。
  if (context.outsideRepo) return false;
  if (rule.when === "linked-worktree") return Boolean(context.linkedWorktree);
  if (rule.when === "main-worktree") return !context.linkedWorktree;
  if (rule.when === "on-main") return Boolean(context.onMainBranch);
  if (rule.when === "not-on-main") return !context.onMainBranch;
  // 方案是否待授权要读工作区，实时拦截里按需计算：只有真的求值 plan-pending 规则时才付这份 git 开销。
  if (rule.when === "plan-pending") {
    return typeof context.planPendingNow === "function" ? Boolean(context.planPendingNow()) : Boolean(context.planPending);
  }
  return true;
}

function maskQuoted(text) {
  return text.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
}

/**
 * 去掉引号与反斜杠后的写法，用来拦住 harness "confirm" --yes、git "stash"、git push origin ma\in 这类拆写。
 * 只在被引用的内容不含空白时拆开：那是一个词（命令名、子命令、引用名），不是提交信息或正文。
 * 含空白的引号内容（提交信息、--note 原话）换成空串，提到被禁命令时不误拦。
 */
function unquoteWords(text) {
  return text
    .replace(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g, (match, double, single) => {
      const inner = double ?? single ?? "";
      return /\s/.test(inner) ? '""' : inner.replace(/\\([\s\S])/g, "$1");
    })
    .replace(/\\([\s\S])/g, "$1");
}

const UNKNOWN_PLACE_NOTE =
  "无法确定这段命令在哪个目录执行，按最严格处理；cd 写成绝对路径，或用 git -C <绝对路径>";

/**
 * 给每段配上它执行时的上下文。没有 locate 时整条命令共用 context（黄金任务、check 按声明的位置判定）；
 * 有 locate 时从 cwd 出发推算每段的目录，交给 locate 换成那里的上下文，换不出来按无法确定处理。
 */
function segmentsWithContext(command, { context, cwd, locate }) {
  if (!locate || !cwd) return expandSegments(command).map((segment) => ({ ...segment, context }));
  const unknown = { ...context, unknownPlace: true };
  return locateSegments(command, cwd).map(({ dir, ...segment }) => ({
    ...segment,
    context: dir === cwd ? context : dir === null ? unknown : (locate(dir) ?? unknown),
  }));
}

export function evaluateShell({ policy, command, context = {}, cwd, locate }) {
  const segments = segmentsWithContext(command, { context, cwd, locate });
  const whole = [{ raw: command, norm: command, context }];

  for (const rule of rulesOfKind(policy, "shell-forbid")) {
    const applies = (target) => ruleApplies(rule, target.context);
    // 整串规则带条件时，只要有一段落在条件成立的位置就适用。
    const targets =
      rule.scope === "whole" ? (applies(whole[0]) || segments.some(applies) ? whole : []) : segments.filter(applies);
    // 规则只因为无法确定目录才适用时，说明原因，免得提示与实际所在的 Worktree 对不上。
    const known = (target) => !target.context.unknownPlace && applies(target);
    const unsure = (target) =>
      Boolean(rule.when) && (rule.scope === "whole" ? !known(whole[0]) && !segments.some(known) : target.context.unknownPlace);
    for (const target of targets) {
      for (const pattern of rule.patterns ?? []) {
        const re = new RegExp(pattern);
        // 整串规则默认看原文与去掉引号后的写法，防止 harness "confirm" --yes 这类拆写绕过；
        // 规则声明 dequote="words" 时只看拆开单词后的文本：引号里成句的提交信息、--note 原话不算使用，
        // 而 HARNESS_MAIN_BYPASS=1 这类赋值和 git push origin "main" 这类引用名拆开后仍然命中。
        // 逐段规则先按引号内文字屏蔽匹配（提交信息提到被禁命令时不误拦），再补一次只拆单词的匹配，
        // 否则 git "stash"、git s\tash 这类在命令名上做引号或转义的写法会直接放行。
        const dequoted = rule.scope === "whole" && rule.dequote === "words";
        const hit =
          rule.scope === "whole"
            ? dequoted
              ? re.test(unquoteWords(target.raw))
              : re.test(target.raw) || re.test(target.raw.replace(/["'\\]/g, ""))
            : re.test(maskQuoted(target.raw)) || re.test(maskQuoted(target.norm)) ||
              re.test(unquoteWords(target.raw)) || re.test(unquoteWords(target.norm));
        if (hit) return deny(rule, unsure(target) ? `${target.raw}（${UNKNOWN_PLACE_NOTE}）` : target.raw);
      }
    }
  }

  for (const rule of rulesOfKind(policy, "shell-secret-access")) {
    const allowed = new Set(rule.allowVerbs ?? []);
    for (const target of segments) {
      if (!ruleApplies(rule, target.context)) continue;
      const verb = verbOf(target.norm);
      if (allowed.has(verb) || allowed.has(verb.split(" ")[0])) continue;
      for (const pattern of rule.patterns ?? []) {
        if (new RegExp(pattern).test(target.raw)) return deny(rule, target.raw);
      }
    }
  }
  return { decision: "allow" };
}

const INTERPRETERS = /^(?:python[\d.]*|pypy\d*|node(?:js)?|ruby|perl|php|deno|bun)$/;
const INLINE_FLAGS = /^(?:-[A-Za-z]*[ceEpr]|--eval|--print)$/;
// 复制、移动、建删文件一类命令的写入目标。
const WRITE_ALL_ARGS = new Set(["touch", "mkdir", "rmdir", "rm", "unlink", "truncate", "tee", "shred", "mkfifo", "mv"]);
const WRITE_LAST_ARG = new Set(["cp", "install", "ln", "rsync"]);
const WRITE_AFTER_MODE = new Set(["chmod", "chown", "chgrp"]);
const PATH_TOKEN = /(?:^|[\s"'=(,[])((?:~|\/)[^\s"'`;|&<>(),[\]]*)/g;
const MAX_PATH_TOKENS = 16;

function redirectWrites(redirects) {
  const targets = [];
  for (const { op, word } of redirects) {
    if (!word || !op.includes(">")) continue;
    const value = redirectValue(word);
    // >&2、>&- 与 >&2- 复制、关闭或移动描述符，不打开文件；>&文件名则会写文件。
    if (op === ">&" && /^(?:\d+-?|-)$/u.test(value ?? "")) continue;
    targets.push(value);
  }
  return targets;
}

/**
 * 一段命令里常见写文件命令的目标，以及目标无法确定的解释器行内脚本。
 * 这只覆盖认得出来的写法，不是对任意程序写入的完整限制。
 */
function shellWrites(norm, redirects, pipedIn) {
  const targets = [];
  const argv = norm.match(WORD) ?? [];
  let i = 0;
  while (i < argv.length && (WRAPPERS.has(argv[i]) || argv[i].startsWith("-"))) i += 1;
  const verb = (argv[i] ?? "").split("/").pop();
  const args = argv.slice(i + 1);
  const options = (list) => list.filter((word) => word.startsWith("-") && word !== "-");
  const plain = (list) => list.filter((word) => !word.startsWith("-") || word === "-");
  const targetDir = args.findIndex((word) => word === "-t" || word.startsWith("--target-directory"));
  if (WRITE_ALL_ARGS.has(verb)) targets.push(...plain(args));
  else if (WRITE_AFTER_MODE.has(verb)) targets.push(...plain(args).slice(1));
  else if (WRITE_LAST_ARG.has(verb)) {
    if (targetDir >= 0) {
      const flag = args[targetDir];
      targets.push(flag.includes("=") ? flag.split("=").slice(1).join("=") : (args[targetDir + 1] ?? ""));
    } else targets.push(...plain(args).slice(-1));
  } else if (verb === "dd") {
    for (const arg of args) if (arg.startsWith("of=")) targets.push(arg.slice(3));
  } else if (verb === "sed" && options(args).some((arg) => /^-[A-Za-z]*i|^--in-place/.test(arg))) {
    let scripted = false;
    const files = [];
    for (let k = 0; k < args.length; k++) {
      if (["-e", "-f", "--expression", "--file"].includes(args[k])) {
        scripted = true;
        k += 1;
      } else if (/^--(?:expression|file)=/.test(args[k])) scripted = true;
      else if (!args[k].startsWith("-")) files.push(args[k]);
    }
    targets.push(...(scripted ? files : files.slice(1)));
  } else if (verb === "find" && args.some((arg) => ["-delete", "-exec", "-execdir", "-ok", "-okdir"].includes(arg))) {
    const starts = [];
    for (const arg of args) {
      if (arg.startsWith("-") || arg === "(" || arg === "!") break;
      starts.push(arg);
    }
    targets.push(...(starts.length ? starts : ["."]));
  } else if (verb === "patch" || (verb === "git" && args[0] === "apply" && !args.some((arg) => /^--(?:check|stat|numstat|summary)$/.test(arg)))) {
    targets.push(".");
  }
  // 解释器带行内脚本（-c、-e、-、heredoc、管道喂入）：写到哪里取决于脚本内容，静态看不出来。
  let opaque = false;
  if (INTERPRETERS.test(verb)) {
    const script = plain(args).filter((word) => word !== "-");
    const stdin = pipedIn || redirects.some(({ op }) => op.startsWith("<"));
    opaque =
      args.some((arg) => INLINE_FLAGS.test(arg) || arg === "-") ||
      redirects.some(({ op }) => op.startsWith("<<")) ||
      (script.length === 0 && stdin && !args.some((arg) => /^-(?:V|h|v|-version|-help)$/.test(arg)));
  }
  return { targets, opaque };
}

function absolutePathTokens(command) {
  const found = new Set();
  for (const match of command.matchAll(PATH_TOKEN)) {
    const text = match[1].replace(/^~(?=\/|$)/, homedir());
    if (text.length > 1) found.add(resolve(text));
    if (found.size >= MAX_PATH_TOKENS) break;
  }
  return [...found];
}

/**
 * 命令实际写到哪里：按写入目标所在的 Worktree 与路径判定，不看当前目录，也不看分支名。
 * 目标静态确定不了的写入，在会落进受保护位置的目录里按最严格处理；其余位置放行，这是静态检查的边界。
 * 解释器行内脚本在条件成立的目录里一律拒；在别处执行时，命令文本引用了受保护位置的绝对路径也拒。
 */
function evaluateShellWrites({ policy, command, context, cwd, locate, locateTarget }) {
  if (!locate || !locateTarget || !cwd) return { decision: "allow" };
  const rules = rulesOfKind(policy, "write-protect").filter((rule) => rule.includeShell);
  if (rules.length === 0) return { decision: "allow" };
  const unknown = { ...context, unknownPlace: true };
  const placeOf = (dir) => (dir === null ? unknown : dir === cwd ? context : (locate(dir) ?? unknown));
  let tokensChecked = null;
  for (const { raw, norm, dir, shellDir, redirects, pipedIn } of locateSegments(command, cwd)) {
    const { targets, opaque } = shellWrites(norm, redirects, pipedIn);
    const here = placeOf(dir);
    const unsure = here.unknownPlace ? `（${UNKNOWN_PLACE_NOTE}）` : "";
    for (const rule of rules) {
      if (opaque) {
        if (ruleApplies(rule, here)) return deny(rule, `${raw}（解释器执行行内脚本，无法确定写入目标${unsure ? "，也" + UNKNOWN_PLACE_NOTE : ""}）`);
        tokensChecked ??= absolutePathTokens(command);
        for (const abs of tokensChecked) {
          const placed = locateTarget(abs);
          if (placed.outsideRepo) continue;
          const relPath = placed.relPath ?? toRelative(placed.root, placed.path);
          const result = evaluatePath({ policy: { rules: [rule] }, root: placed.root, relPath, access: "write", context: placed.context, viaShell: true });
          if (result.decision === "deny") return deny(rule, `${raw}（行内脚本无法确定写入目标，又引用了 ${abs}）`);
        }
      }
    }
    const paths = [...redirectWrites(redirects).map((value) => [value, shellDir]), ...targets.map((word) => [literalWord(word), dir])];
    for (const [value, base] of paths) {
      const abs = value === null ? null : isAbsolute(value) ? resolve(value) : base === null ? null : resolve(base, value);
      if (abs === null) {
        // 目标是变量、通配符或命令替换：只在会落进受保护位置的目录里拦。
        const place = placeOf(base);
        for (const rule of rules) {
          if (ruleApplies(rule, place)) return deny(rule, `${raw}（写入目标无法静态确定${place.unknownPlace ? "，也" + UNKNOWN_PLACE_NOTE : ""}）`);
        }
        continue;
      }
      const placed = locateTarget(abs);
      if (placed.outsideRepo) continue;
      // 写入目标就地给出相对路径时（例如 .git 内部），用它判定；其余按落点所在 Worktree 换算。
      const relPath = placed.relPath ?? toRelative(placed.root, placed.path);
      const result = evaluatePath({ policy, root: placed.root, relPath, access: "write", context: placed.context, viaShell: true });
      if (result.decision === "deny") return { ...result, detail: `${raw}（写入 ${abs}）` };
    }
  }
  return { decision: "allow" };
}

/** 提交本身是否允许：由 git 的 pre-commit 调用，对所有客户端与人都生效。 */
export function evaluateCommit({ policy, context = {} }) {
  for (const rule of rulesOfKind(policy, "commit-forbid")) {
    if (!ruleApplies(rule, context)) continue;
    return deny(rule, context.branch ? `当前分支 ${context.branch}` : "");
  }
  return { decision: "allow" };
}

function evaluateSearch({ policy, root, call, context }) {
  if (call.path) {
    const byPath = evaluatePath({ policy, root, relPath: toRelative(root, call.path), access: "read", context });
    if (byPath.decision === "deny") return byPath;
  }
  // 搜索工具常常只给 glob 不给路径：把项目自己的读保护范围当作 glob 一并比对，
  // 再补上文件名特征（私钥、凭据），自定义的 read-protect 规则才不会因为走搜索而失效。
  const glob = String(call.glob ?? "");
  if (!glob) return { decision: "allow" };
  for (const rule of rulesOfKind(policy, "read-protect")) {
    if (!ruleApplies(rule, context)) continue;
    const allow = allowList(rule, context);
    // 规则写成**/*.pem 时，glob 可能写成 *.pem：两边都按 glob 互相匹配，任一方向命中即算覆盖。
    const covered = matchAny(glob, rule.paths ?? []) || (rule.paths ?? []).some((pattern) => {
      try {
        return matchAny(pattern, [glob]);
      } catch {
        return false;
      }
    });
    if (covered && !matchAny(glob, allow)) return deny(rule, `glob=${glob}`);
  }
  if (/\.pem\b|\.key\b|id_rsa|credentials/.test(glob)) {
    const rule = rulesOfKind(policy, "read-protect")[0];
    if (rule) return deny(rule, `glob=${glob}`);
  }
  return { decision: "allow" };
}

/**
 * 统一入口：所有客户端先把调用归一为 call，再交给这里判定。
 * call.kind 取 shell / write / read / search / commit，客户端差异只留在适配器里；commit 由 git 的 pre-commit 产生。
 */
export function evaluateCall({ policy, root, call, context = {}, cwd, locate, locateTarget, mainRef = "main" }) {
  switch (call.kind) {
    case "shell": {
      const command = String(call.command ?? "");
      const forbidden = evaluateShell({ policy, command, context, cwd, locate });
      if (forbidden.decision === "deny") return forbidden;
      const branch = evaluateBranchCreation({ policy, command, root, cwd, workdir: call.workdir, mainRef });
      if (branch.decision === "deny") return branch;
      return evaluateShellWrites({ policy, command, context, cwd, locate, locateTarget });
    }
    case "write":
      return evaluatePath({
        policy,
        root,
        relPath: toRelative(root, call.path),
        access: "write",
        content: typeof call.content === "string" ? call.content : undefined,
        context,
      });
    case "read":
      return evaluatePath({ policy, root, relPath: toRelative(root, call.path), access: "read", context });
    case "search":
      return evaluateSearch({ policy, root, call, context });
    case "commit":
      return evaluateCommit({ policy, context });
    default:
      return { decision: "allow" };
  }
}

export function formatDenial(result, { client } = {}) {
  const lines = [`[harness] 已拦截: ${result.reason}`];
  if (result.detail) lines.push(`对象: ${result.detail}`);
  if (result.fix) lines.push(`正确做法: ${result.fix}`);
  lines.push(`规则: ${result.rule}`);
  if (client) lines.push(`客户端: ${client}`);
  return lines.join("\n");
}
