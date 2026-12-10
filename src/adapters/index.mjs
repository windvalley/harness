import { existsSync, statSync } from "node:fs";
import { resolve, relative, sep } from "node:path";
import { currentBranch, isLinkedWorktree, locatePath, repoRoot } from "../lib/git.mjs";
import { loadGuardProject, mainBranch } from "../lib/config.mjs";
import { appendLedger } from "../lib/store.mjs";
import { evaluateCall, formatDenial } from "../policy/engine.mjs";
import { resolvePolicy } from "../policy/resolve.mjs";
import { planWriteAllow, worktreePlanPending } from "../plan/plan.mjs";
import { callBranches, noteSession } from "../stop/session.mjs";

export function hookContext(adapter, payload) {
  const specific = adapter.context?.(payload) ?? {};
  const cwd = specific.cwd || payload?.cwd || process.cwd();
  const session = specific.session_id ?? payload?.session_id;
  const sessionName = specific.session_name ?? payload?.session_name;
  return {
    cwd,
    session: typeof session === "string" && session ? session : null,
    sessionName: typeof sessionName === "string" && sessionName.trim() ? sessionName.trim() : null,
  };
}

export function contextFor(root) {
  let linkedWorktree = false;
  let branch = "";
  try {
    linkedWorktree = isLinkedWorktree(root);
    branch = currentBranch(root);
  } catch {
    linkedWorktree = false;
  }
  return {
    linkedWorktree,
    onMainBranch: ["main", "master"].includes(branch),
    branch,
  };
}

// 哪类调用需要先确定落点。写入一律要：路径规则（例如入口保护 .harness/bin/**）按落点所在 Worktree 的相对路径判定，
// 会话停在主 Worktree 时改嵌套在其目录下的 Linked Worktree，不能按主 Worktree 算相对路径。
// 读与命令只有带 when 条件或按忽略放行的规则才关心，其余情况不多花 git 调用。
function locatedKinds(resolved) {
  const kinds = new Set(["write"]);
  for (const rule of resolved.rules) {
    if (!rule.when && !rule.allowIgnored) continue;
    if (rule.kind === "read-protect") kinds.add("read");
    if (rule.kind === "shell-forbid" || rule.kind === "shell-secret-access") kinds.add("shell");
    if (rule.kind === "write-protect" && rule.includeShell) kinds.add("shell");
  }
  return kinds;
}

function placeContext(base, place) {
  if (place.outsideRepo) return { ...base, outsideRepo: true };
  return { ...base, root: place.root, linkedWorktree: place.linkedWorktree, onMainBranch: place.onMainBranch, branch: place.branch };
}

/**
 * 一次读写真正落在哪个 Worktree：会话停在主 Worktree 时，也可能改 Linked Worktree 里的文件。
 * 按落点重算上下文，路径改为相对落点所在 Worktree 判定。
 */
function locatePathCall(call, root, base, kinds) {
  if (!kinds.has(call.kind) || !call.path || (call.kind !== "write" && call.kind !== "read")) {
    return { root, call, context: base };
  }
  const place = locatePath(root, resolve(root, call.path), { checkIgnore: true });
  if (place.outsideRepo) return { root, call, context: placeContext(base, place) };
  return { root: place.root, call: { ...call, path: place.path }, context: { ...placeContext(base, place), ignored: place.ignored } };
}

/**
 * 命令里 cd、git -C 去到的目录换成那里的上下文。目录不存在时 cd 会失败，
 * 之后的命令在哪执行取决于分隔符，返回 null 按无法确定处理。
 */
function shellLocator(root, base, planPendingNow) {
  const cache = new Map();
  return (dir) => {
    if (!cache.has(dir)) {
      const exists = existsSync(dir) && statSync(dir).isDirectory();
      cache.set(dir, exists ? withPlanCheck(placeContext(base, locatePath(root, dir)), planPendingNow) : null);
    }
    return cache.get(dir);
  };
}

/** 命令的写入目标落在哪个 Worktree：与显式编辑工具共用同一套落点判定，含被忽略文件的例外。 */
function shellTargetLocator(root, base, planPendingNow) {
  return (abs) => {
    const place = locatePath(root, abs, { checkIgnore: true });
    if (place.outsideRepo) {
      // .git 内部不是 Worktree，但直接改写引用、配置或钩子会绕过 git 钩子与受控合并。
      // 仍按本仓库的相对路径（.git/...）交给写保护规则判定，而不是当仓库外放行。
      const inside = gitInternalRelative(root, abs);
      if (inside) return { root, path: abs, context: withPlanCheck(base, planPendingNow, root), relPath: inside };
      return { outsideRepo: true };
    }
    return { root: place.root, path: place.path, context: withPlanCheck({ ...placeContext(base, place), ignored: place.ignored }, planPendingNow) };
  };
}

/** 目标是否在本仓库的 .git 目录里；是则返回相对仓库根的路径（.git/...），否则 null。 */
function gitInternalRelative(root, abs) {
  const rel = relative(resolve(root), resolve(abs));
  if (rel === ".git" || rel.startsWith(`.git${sep}`)) return rel.split(sep).join("/");
  return null;
}

/** 把「方案是否待授权」的判断带进上下文，按落点所在 Worktree 求值；仓库外没有可判断的对象。 */
function withPlanCheck(context, planPendingNow, placeRoot = context.root ?? "") {
  if (context.outsideRepo) return context;
  const root = placeRoot || context.root || "";
  return { ...context, planPendingNow: () => planPendingNow(root, context.branch) };
}

function noteBranches(touched, options) {
  try {
    for (const branch of callBranches(options)) touched.add(branch);
  } catch {
    // 推算不出分支时不记，拦截判定照常进行。
  }
}

/**
 * 适配器契约：
 *   name                 客户端标识
 *   normalize(payload)   返回 { call, tool } 或 null（无法识别的工具放行）
 *   formatDeny(text)     返回 { exitCode, stdout, stderr }
 *   context(payload)     可选，提取 cwd、session_id 与通知展示的 session_name；缺省读载荷的同名字段
 *   formatAllow()        可选，客户端要求显式放行 JSON 时返回输出
 *   formatError(text)    可选，把载荷或配置错误转成客户端原生拒绝结果
 *   skipStop(payload)    可选，客户端尚有后台工作等情况下不做收尾检查
 *   formatStop(output)   可选，转换收尾检查的放行、提示与继续语义
 * call.kind 取 shell / write / read / search，所有客户端都归一到这四类；commit 只由 git 的 pre-commit 产生。
 * 本机共用的 DSH 插件（assets/dsh/index.mjs）按项目锁定的版本导入这里的 guard 与 adapters/dsh.mjs 的 dsh，
 * 两个文件的路径、导出名、参数与返回结构是跨版本接口，改动要兼容已发布的插件。
 */
export function guard({ adapter, payload, log = () => {} }) {
  const { cwd, session } = hookContext(adapter, payload);
  let project;
  try {
    project = loadGuardProject(cwd);
  } catch (error) {
    return { decision: "error", message: error.message };
  }
  if (!project) return { decision: "allow" };

  const normalized = adapter.normalize(payload, { root: project.root });
  if (!normalized) return { decision: "allow" };

  const resolved = resolvePolicy(project.policy);
  // plan-first 规则的可写范围跟着项目配置走：随版本分发的规则里只有默认目录，项目改过方案目录时在这里补上。
  const planRules = resolved.rules.filter((rule) => rule.when === "plan-pending");
  const planAllow = planRules.length > 0 ? planWriteAllow(project.config) : [];
  const allowExtra = Object.fromEntries(planRules.map((rule) => [rule.id, planAllow]));
  // 方案待授权只约束写入：按落点所在 Worktree 的分支与工作区判断，只有启用了相应规则才多花这几次 git 调用。
  // 命令的写入目标与解释器行内脚本也要跟着这段上下文走，否则 shell 写入可以绕过 plan-first；
  // 计算本身按 Worktree 记忆化，一次工具调用最多付一次 git 开销，且只有真的求值 plan-pending 规则时才发生。
  const planPendingBy = new Map();
  const planPendingNow = (placeRoot, placeBranch) => {
    if (planRules.length === 0) return false;
    const key = `${placeRoot}\0${placeBranch}`;
    if (!planPendingBy.has(key)) {
      planPendingBy.set(key, worktreePlanPending({ root: placeRoot, branch: placeBranch, project }));
    }
    return planPendingBy.get(key);
  };
  const context = { ...contextFor(project.root), allowExtra };
  const kinds = locatedKinds(resolved);
  // 一次调用可能涉及多个文件（例如 Codex 的 apply_patch），逐个判定，任一被拒即拒。
  const calls = normalized.call.paths
    ? normalized.call.paths.map((path) => ({ ...normalized.call, path, paths: undefined }))
    : [normalized.call];

  // Agent 常用 cd <目录> && ... 或 git -C <目录> 在别的 Worktree 里执行命令，带条件的规则按每段实际所在的目录判定。
  const locate = kinds.has("shell") ? shellLocator(project.root, context, planPendingNow) : undefined;
  const locateTarget = kinds.has("shell") ? shellTargetLocator(project.root, context, planPendingNow) : undefined;
  // 带会话标识的客户端顺带记下这次调用涉及的任务分支，供收尾检查使用。
  const touched = new Set();
  let result = { decision: "allow" };
  for (const call of calls) {
    const located = locatePathCall(call, project.root, context, kinds);
    const locatedContext = withPlanCheck(located.context, planPendingNow, located.root);
    if (session) noteBranches(touched, { root: project.root, call: located.call, context: locatedContext, cwd: resolve(cwd) });
    result = evaluateCall({
      policy: resolved, root: located.root, call: located.call, context: locatedContext,
      cwd: resolve(cwd), locate, locateTarget, mainRef: mainBranch(project),
    });
    if (result.decision === "deny") break;
  }
  if (session && touched.size > 0) {
    try {
      noteSession(project.root, { client: adapter.name, session, branches: [...touched] });
    } catch {
      // 关联只服务收尾检查，写入失败不能影响这次拦截判定。
    }
  }

  if (result.decision === "deny") {
    appendLedger(project.root, {
      event: "policy.deny",
      rule: result.rule,
      tool: normalized.tool,
      client: adapter.name,
    });
    log(`[harness] ${adapter.name} 拦截 ${result.rule}`);
    return { decision: "deny", result, adapter, normalized };
  }
  return { decision: "allow" };
}

export function renderDenial({ result, adapter }) {
  return adapter.formatDeny(formatDenial(result, { client: adapter.name }));
}

/**
 * 手工判定一次调用（harness check）：与实时拦截尽量走同一条判定路径，落点、命令分段与方案状态都按真实调用处理。
 * 只读：不记会话里的任务分支，也不写 policy.deny 账本，避免一次自查影响收尾检查与度量。
 */
export function judgeCall({ adapter, payload, cwd = process.cwd() }) {
  let project;
  try {
    project = loadGuardProject(cwd);
  } catch (error) {
    return { decision: "error", message: error.message };
  }
  if (!project) return { decision: "allow", result: { decision: "allow", detail: "当前目录没有启用 harness 门禁" } };
  const normalized = adapter.normalize(payload, { root: project.root });
  if (!normalized) return { decision: "allow", result: { decision: "allow" } };

  const resolved = resolvePolicy(project.policy);
  const planRules = resolved.rules.filter((rule) => rule.when === "plan-pending");
  const planAllow = planRules.length > 0 ? planWriteAllow(project.config) : [];
  const allowExtra = Object.fromEntries(planRules.map((rule) => [rule.id, planAllow]));
  const planPendingBy = new Map();
  const planPendingNow = (placeRoot, placeBranch) => {
    if (planRules.length === 0) return false;
    const key = `${placeRoot}\0${placeBranch}`;
    if (!planPendingBy.has(key)) {
      planPendingBy.set(key, worktreePlanPending({ root: placeRoot, branch: placeBranch, project }));
    }
    return planPendingBy.get(key);
  };
  const base = { ...contextFor(project.root), ...(payload?.context ?? {}), allowExtra };
  const context = base;
  const kinds = locatedKinds(resolved);
  const calls = normalized.call.paths
    ? normalized.call.paths.map((path) => ({ ...normalized.call, path, paths: undefined }))
    : [normalized.call];
  const locate = kinds.has("shell") ? shellLocator(project.root, context, planPendingNow) : undefined;
  const locateTarget = kinds.has("shell") ? shellTargetLocator(project.root, context, planPendingNow) : undefined;
  let result = { decision: "allow" };
  for (const call of calls) {
    const located = locatePathCall(call, project.root, context, kinds);
    result = evaluateCall({
      policy: resolved, root: located.root, call: located.call, context: withPlanCheck(located.context, planPendingNow, located.root),
      cwd: resolve(cwd), locate, locateTarget, mainRef: mainBranch(project),
    });
    if (result.decision === "deny") break;
  }
  return { decision: result.decision, result };
}

export { repoRoot };
