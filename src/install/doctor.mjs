import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { deliverySettings, loadCurrentProject, mainBranch, trustedMainRef } from "../lib/config.mjs";
import { commonDir, git, isLinkedWorktree, mainWorktreeRoot, repoRoot } from "../lib/git.mjs";
import { keyStatus } from "../lib/store.mjs";
import { mainWorktreeReadiness } from "../merge/main-worktree.mjs";
import { chunkConcurrency, commandExists, describePlan, maxDiffChars, planReviewers, resolveBackend } from "../review/review.mjs";
import { loadLocalReviewers } from "../review/reviewers.mjs";
import { resolvePolicy } from "../policy/resolve.mjs";
import { findCommitRule, isStructuredRule, legacyConfigFields, resolveCommitRule, unknownRuleFields } from "../policy/commit-message.mjs";
import { resolveBranchRule } from "../policy/branch-name.mjs";
import { policyProblems } from "../policy/schema.mjs";
import { extendedChecks, verifyConfigProblems } from "../verify/verify.mjs";
import { packageVersion, MARK_START } from "./managed.mjs";
import { leftoverWorktrees } from "../worktree/clean.mjs";
import { CLAUDE_WRAP_UP_TOOL } from "../notify/question.mjs";
import { findOpen, platformRepo, platformStatus } from "../delivery/platform.mjs";
import { describeRegistration, dshRegistrations } from "./dsh.mjs";
import { installLocation, pendingInstallState } from "./install-transaction.mjs";
import { liveLockHolders } from "./install-lock.mjs";
import {
  currentHooksConfig,
  dshPluginDir,
  dshPluginStale,
  gitHooksDir,
  HOOK_NAMES,
  hooksPathState,
  isHarnessClientHook,
  projectVersionPin,
  shimPath,
} from "./install.mjs";
import { isVersion, verifyVersion, versionDir } from "./version-store.mjs";

// 读取 Codex 用户配置里是否已有本项目钩子的 trusted_hash 记录；event 是 Codex 记录信任时用的事件名，每个事件各信任一次。
// 路径要按真实路径比较：git 常返回 /private/var/...，用户配置里可能写成 /var/...，两者是同一目录。
export function codexTrustState(root, event = "pre_tool_use") {
  const file = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml");
  if (!existsSync(file)) return false;
  const text = readFileSync(file, "utf8");
  const candidates = new Set([root]);
  try {
    const real = realpathSync(root);
    candidates.add(real);
    // macOS 上 /var 与 /private/var 是同一目录的两种写法，两种都要比对。
    candidates.add(real.replace(/^\/private\//, "/"));
  } catch {
    // 软链接解析失败时只比对原始路径。
  }
  for (const candidate of candidates) {
    const marker = `[hooks.state."${candidate}/.codex/hooks.json:${event}:`;
    const index = text.indexOf(marker);
    if (index < 0) continue;
    const section = text.slice(index, index + 800);
    if (/trusted_hash\s*=\s*"sha256:/.test(section)) return true;
  }
  return false;
}

// Linked Worktree 的路径没登记过时，看主 Worktree 是否已信任同样内容的钩子；只用于 doctor 不误报，不放宽任何门禁。
function mainCodexTrust(root, event) {
  try {
    if (!isLinkedWorktree(root)) return false;
    const main = mainWorktreeRoot(root);
    const own = join(root, ".codex", "hooks.json");
    const base = join(main, ".codex", "hooks.json");
    if (!existsSync(own) || !existsSync(base)) return false;
    if (readFileSync(own, "utf8") !== readFileSync(base, "utf8")) return false;
    return codexTrustState(main, event);
  } catch {
    return false;
  }
}

function hookInstalled(file) {
  return existsSync(file) && readFileSync(file, "utf8").includes("# harness:hook");
}

/**
 * git 钩子是否就位。项目接管了钩子目录时，检查的是 git 实际执行的那一份：
 * core.hooksPath 必须指向主 Worktree 里的钩子目录，否则停在旧分支的 Worktree 会跳过钩子。
 */
function gitHookChecks(root) {
  const hooks = currentHooksConfig(root);
  if (!hooks) {
    const hooksDir = gitHooksDir(root);
    return HOOK_NAMES.map((name) => {
      const file = join(hooksDir, name);
      return { id: `git:${name}`, ok: hookInstalled(file), detail: hookInstalled(file) ? file : `${file} 未接入或未生效` };
    });
  }
  const state = hooksPathState({ root, hooks });
  const current = state.current ?? "(未设置)";
  const checks = [
    {
      id: "git:hooksPath",
      ok: state.state === "ok",
      detail:
        state.state === "ok"
          ? `core.hooksPath 指向主 Worktree 的 ${state.target}，所有 Worktree 执行这一份钩子`
          : state.state === "pending"
            ? `主 Worktree 里还没有生成的 ${hooks.hooksDir}，core.hooksPath 仍是 ${current}；接入分支合入主分支后由 harness merge 自动切换`
            : `core.hooksPath 是 ${current}，应为 ${state.target}；运行 harness install --local 修正，否则停在旧分支的 Worktree 不经过门禁`,
    },
  ];
  for (const name of HOOK_NAMES) {
    const file = join(state.target, name);
    checks.push({ id: `git:${name}`, ok: hookInstalled(file), detail: hookInstalled(file) ? file : `${file} 未生成，在主 Worktree 运行 harness install --local` });
  }
  if (hooks.projectHooks) {
    const present = HOOK_NAMES.filter((name) => existsSync(join(root, hooks.projectHooks, name)));
    const notExecutable = present.filter((name) => (statSync(join(root, hooks.projectHooks, name)).mode & 0o111) === 0);
    checks.push({
      id: "git:project-hooks",
      ok: notExecutable.length === 0,
      detail:
        notExecutable.length > 0
          ? `${hooks.projectHooks}/ 下 ${notExecutable.join("、")} 没有可执行权限，提交时会被拒绝；chmod +x 后提交`
          : present.length > 0
            ? `${hooks.projectHooks}/ 下的 ${present.join("、")} 在 harness 检查通过后执行，跟着当前 Worktree 的检出走`
            : `${hooks.projectHooks}/ 下没有项目钩子`,
    });
  }
  return checks;
}

function matchesClaudeWrapUp(matcher) {
  if (matcher === undefined || matcher === "" || matcher === "*") return true;
  if (typeof matcher !== "string") return false;
  if (/^[\w,| -]+$/.test(matcher)) return matcher.split(/[|,]/).some((name) => name.trim() === CLAUDE_WRAP_UP_TOOL);
  try {
    return new RegExp(matcher).test(CLAUDE_WRAP_UP_TOOL);
  } catch {
    return false;
  }
}

/** 检查客户端配置里的拦截、收尾检查和提问通知。 */
function clientHookInstalled(file) {
  const entries = (list) => (list ?? []).filter((entry) => (entry.hooks ?? []).some((item) => isHarnessClientHook(item.command)));
  const has = (list) => entries(list).length > 0;
  // 旧版匹配范围只有拦截关心的几个工具，提问通知收不到；通用匹配或包含提问工具的匹配都算覆盖。
  const coversQuestion = (list) => entries(list).some((entry) => {
    const matcher = typeof entry.matcher === "string" ? entry.matcher : "";
    return matcher === "" || matcher === "*" || /AskUserQuestion|mcp__/.test(matcher);
  });
  const missing = { guard: false, stop: false, question: false, postQuestion: false };
  if (!existsSync(file)) return missing;
  try {
    const hooks = JSON.parse(readFileSync(file, "utf8"))?.hooks ?? {};
    const postQuestion = Array.isArray(hooks.PostToolUse) && hooks.PostToolUse.some((entry) => (
      matchesClaudeWrapUp(entry?.matcher) && Array.isArray(entry?.hooks) && entry.hooks.some((item) => (
        isHarnessClientHook(item?.command) && /hook\s+--client\s+claude\s+--event[=\s]+post-tool-use\s*$/.test(item.command)
      ))
    ));
    return { guard: has(hooks.PreToolUse), stop: has(hooks.Stop), question: coversQuestion(hooks.PreToolUse), postQuestion };
  } catch {
    return missing;
  }
}

function antigravityHookInstalled(file) {
  if (!existsSync(file)) return { guard: false, stop: false, question: false };
  try {
    const config = JSON.parse(readFileSync(file, "utf8"));
    const has = (list) => (list ?? []).some((entry) => (entry.hooks ?? [entry]).some((item) => /hook\s+--client\s+antigravity\b/.test(item.command)));
    const groups = Object.values(config).filter((group) => group && typeof group === "object" && !Array.isArray(group) && group.enabled !== false);
    const pre = groups.flatMap((group) => group.PreToolUse ?? []);
    const coversQuestion = pre.some((entry) => {
      const matcher = entry?.matcher;
      return has([entry]) && (matcher === undefined || matcher === "*" || /AskUserQuestion|mcp__/.test(String(matcher)));
    });
    return { guard: groups.some((group) => has(group.PreToolUse)), stop: groups.some((group) => has(group.Stop)), question: coversQuestion };
  } catch {
    return { guard: false, stop: false, question: false };
  }
}

const STOP_MISSING = "收尾检查（Stop）未接入，在任务分支运行 harness install 重新生成后由人确认合入";
const QUESTION_MISSING = "提问通知未接入：实时拦截的匹配范围不含提问工具，在任务分支运行 harness install 重新生成后由人确认合入";

/**
 * DSH 插件本机只有一份，每个 profile 注册一次，所有项目共用。
 * 没装 DSH 或还没注册不算失败，未必用它；注册的是别的目录（多半是旧版生成在项目里的插件）、
 * 本机插件缺失或 profile 读不出来时算失败：DSH 加载不到插件会静默跳过，拦截悄悄失效。
 */
function dshCheck() {
  const dir = dshPluginDir();
  const registrations = dshRegistrations();
  const hooks = "实时拦截 tools/pre-execute 与收尾检查 agent/turn-stopping";
  if (registrations.length === 0) {
    return { id: "client:dsh", ok: true, detail: `${hooks}；未发现 DeepSeek Harness 的 desktop 或 web profile；使用时注册一次本机插件 ${dir}` };
  }
  const pluginOk = existsSync(join(dir, "index.mjs"));
  const parts = [hooks, pluginOk ? `本机插件 ${dir}` : `本机插件 ${dir} 不存在，运行 harness install --local 生成`, ...registrations.map(describeRegistration)];
  // 插件内容落后只是提示，不算失败：它只转发到项目锁定的版本，旧内容仍能工作。
  if (pluginOk && dshPluginStale()) parts.push("本机插件内容落后于当前版本，在项目目录运行 harness install --local 刷新，之后重启 DeepSeek Harness");
  return {
    id: "client:dsh",
    ok: pluginOk && !registrations.some((item) => item.state === "other" || item.state === "unreadable"),
    verified: registrations.some((item) => item.state === "registered"),
    detail: parts.join("；"),
  };
}

/**
 * 提交信息规范的写法：规则写错或两处定义冲突时算失败（钩子会拒绝所有提交）；
 * 还在用旧写法时只提示，判定照旧取两处的并集，迁移由人决定。规范写法正常时不占一行。
 */
export function commitMessageCheck(project) {
  const resolved = resolvePolicy(project.policy);
  try {
    resolveCommitRule({ resolved, config: project.config });
  } catch (error) {
    return { id: "project:commit-message", ok: false, detail: error.message };
  }
  const legacy = legacyConfigFields(project.config).map((field) => `.harness/config.json 的 ${field}`);
  const rule = findCommitRule(resolved);
  if (rule && !isStructuredRule(rule)) legacy.unshift(`.harness/policy.json 的 ${rule.id} 只写了 pattern`);
  if (legacy.length === 0) return null;
  // 结构化规则里有不认识的字段会在上面直接报错，走到这里的只会是旧写法。
  const unknown = rule ? unknownRuleFields(rule) : [];
  return {
    id: "project:commit-message",
    ok: true,
    detail:
      `提交信息规范还在用旧写法（${legacy.join("、")}），按两处的并集判定；迁移时改写成 policy.json 里的结构化字段并删掉 config.json 的旧字段，写法见参考手册的“提交信息”` +
      (unknown.length > 0 ? `；规则里有不认识的字段 ${unknown.join("、")}，不起作用，改动这条规则时要删掉或改正` : ""),
  };
}

/**
 * 逐客户端检查安装状态。
 * codex 的钩子是否需要宿主信任，由宿主自己决定；这里只报当前项目的配置与实际调用验证状态，
 * 不把没验证过的接入算成通过。
 */
export function doctor({ cwd = process.cwd(), checkRemote = false } = {}) {
  const root = repoRoot(cwd);
  const checks = [];
  const version = packageVersion();
  let recovery;
  try {
    recovery = pendingInstallState(installLocation(commonDir(root)));
  } catch (error) {
    recovery = { status: "invalid", detail: `无法读取安装恢复记录，请先核对记录和权限，不要删除备份: ${error.message}` };
  }
  // 另一个安装正在写入时不是故障，只是暂时不能判断项目状态；中断后则先给可执行的恢复提示。
  if (recovery?.status === "active") {
    return { root, version, store: null, checks: [{ id: "install:in-progress", ok: false, verified: false, detail: recovery.detail }], ok: false };
  }
  if (recovery) return { root, version, store: null, checks: [{ id: "install:recovery", ok: false, detail: recovery.detail }], ok: false };
  let locked = version;
  try {
    const pin = projectVersionPin(root);
    locked = pin.shim ?? pin.file ?? version;
    const label = (value) => (value === null ? "未声明" : isVersion(value) ? value : "格式无效");
    const valid = [pin.file, pin.shim].every((value) => value === null || isVersion(value));
    const detail = `CLI ${version}；.harness/VERSION ${label(pin.file)}；shim ${label(pin.shim)}`;
    checks.push({
      id: "project:version",
      ok: valid && !pin.mismatch,
      detail: !valid ? `${detail}。修正版本格式后重试` : pin.mismatch ? `${detail}。两处锁定版本不一致，在任务分支运行 harness upgrade` : detail,
    });
  } catch (error) {
    checks.push({ id: "project:version", ok: false, detail: `无法读取项目版本锁定信息: ${error.message}` });
  }
  const store = isVersion(locked) ? versionDir(locked) : null;
  const integrity = verifyVersion({ version: locked });
  checks.push({
    id: "store",
    ok: integrity.ok,
    detail: integrity.ok ? `版本 ${locked} 已安装(${integrity.files} 个文件)，内容与清单一致` : integrity.reason,
  });

  const key = keyStatus();
  checks.push({
    id: "key",
    ok: Boolean(key.exists && key.valid && key.private),
    detail: !key.exists
      ? `缺少证据密钥 ${key.file}，运行 harness install 生成`
      : !key.valid
        ? key.reason
        : key.private
          ? `证据密钥指纹 ${key.fingerprint}，权限仅本人可读`
          : `证据密钥 ${key.file} 其他用户可读，需要由人收紧为 600`,
  });

  const shim = shimPath(root);
  // 入口要入库，否则 Linked Worktree 检出后没有入口，客户端钩子与 git 钩子都失效。
  const shimTracked = existsSync(shim) && git(root, ["ls-files", "--error-unmatch", ".harness/bin/harness"]).status === 0;
  checks.push({
    id: "shim",
    ok: existsSync(shim) && shimTracked,
    detail: !existsSync(shim)
      ? "缺少 .harness/bin/harness，运行 harness install"
      : shimTracked
        ? `${shim}（已入库，Linked Worktree 直接可用）`
        : `${shim} 未入库：Linked Worktree 里没有入口，钩子和实时拦截都会失效，提交它`,
  });

  checks.push(...gitHookChecks(root));
  checks.push(deliveryCheck(root, { checkRemote }));

  const claude = clientHookInstalled(join(root, ".claude", "settings.json"));
  const desktopQuestion = claude.postQuestion
    ? "Claude Desktop 提问回执（PostToolUse）已接入"
    : "Claude Desktop 提问回执（PostToolUse）未接入，在任务分支运行 harness install 重新生成后由人确认合入";
  checks.push({
    id: "client:claude",
    ok: claude.guard && claude.stop,
    detail: !claude.guard
      ? "未接入 Claude Code 的项目设置文件"
      : claude.stop
        ? `PreToolUse 与收尾检查 Stop 配置已接入。${claude.question ? "提问工具在匹配范围内" : QUESTION_MISSING}。${desktopQuestion}`
        : `PreToolUse 已接入；${STOP_MISSING}`,
  });

  const codex = clientHookInstalled(join(root, ".codex", "hooks.json"));
  // Codex 要求每个钩子先被信任一次；信任记录写在工作目录的 config.toml 的 [hooks.state] 下。
  const ownTrusted = codexTrustState(root);
  const ownStopTrusted = codexTrustState(root, "stop");
  const viaMain = (event, own) => !own && mainCodexTrust(root, event);
  const viaMainPre = viaMain("pre_tool_use", ownTrusted);
  const viaMainStop = viaMain("stop", ownStopTrusted);
  const codexTrusted = ownTrusted || viaMainPre;
  const stopTrusted = ownStopTrusted || viaMainStop;
  checks.push({
    id: "client:codex",
    ok: codex.guard && codex.stop && codexTrusted && stopTrusted,
    verified: ownTrusted,
    detail: !codex.guard
      ? "未接入 .codex/hooks.json"
      : !codexTrusted
        ? "钩子已接入但尚未信任：在 Codex 里运行 /hooks 批准一次，否则命令不会经过门禁"
        : !codex.stop
          ? `拦截钩子已接入且已信任；${STOP_MISSING}`
          : !stopTrusted
            ? "拦截钩子已信任，收尾检查（Stop）尚未信任：在 Codex 里运行 /hooks 批准它"
            : viaMainPre || viaMainStop
              ? "钩子已接入，随主 Worktree 的信任记录（钩子内容一致）；Codex 按路径记录信任，在本 Worktree 里用 Codex 时仍需运行 /hooks 批准一次"
              : "PreToolUse 与收尾检查 Stop 已接入且已信任",
  });

  checks.push(installLockCheck(root));
  checks.push(dshCheck());

  const antigravity = antigravityHookInstalled(join(root, ".agents", "hooks.json"));
  checks.push({
    id: "client:antigravity",
    ok: antigravity.guard && antigravity.stop,
    detail: !antigravity.guard
      ? "未接入或已禁用 .agents/hooks.json 的 Antigravity 实时拦截"
      : antigravity.stop
        ? `PreToolUse 与收尾检查 Stop 配置已接入${antigravity.question ? "，提问工具在匹配范围内" : `；${QUESTION_MISSING}`}`
        : `PreToolUse 已接入；${STOP_MISSING}`,
  });

  const configOk = existsSync(join(root, ".harness", "config.json"));
  checks.push({ id: "project:config", ok: configOk, detail: configOk ? "项目配置存在" : "缺少 .harness/config.json" });

  const agents = join(root, "AGENTS.md");
  const agentsOk = existsSync(agents) && readFileSync(agents, "utf8").includes(MARK_START);
  checks.push({ id: "project:managed-block", ok: agentsOk, detail: agentsOk ? "AGENTS.md 托管块存在" : "AGENTS.md 缺少托管块" });

  try {
    const project = loadCurrentProject(root);
    const resolved = resolvePolicy(project.policy);
    const stats = { rules: resolved.rules.length, checks: project.verify.checks.length };
    const unknown = resolved.unknownDisabled;
    // 拼错的 kind 或字段名会让规则静默失效；doctor 把它算成问题，让配置写坏能被发现。
    const ruleProblems = policyProblems(resolved);
    const policyDetail = `${stats.rules} 条拦截规则，${stats.checks} 项验证检查`;
    const unknownDetail = unknown.length ? `；disabled 里有未知规则 ${unknown.join(", ")}` : "";
    checks.push({
      id: "project:policy",
      ok: unknown.length === 0 && ruleProblems.length === 0,
      detail: `${policyDetail}${unknownDetail}${ruleProblems.length ? `；规则配置有问题：${ruleProblems.slice(0, 6).join("；")}${ruleProblems.length > 6 ? ` 等 ${ruleProblems.length} 处` : ""}` : ""}`,
    });
    const messageCheck = commitMessageCheck(project);
    if (messageCheck) checks.push(messageCheck);
    try {
      resolveBranchRule(resolved);
    } catch (error) {
      checks.push({ id: "project:branch-name", ok: false, detail: error.message });
    }
    // 写错的检查只在被选中时才让验证失败，这里不论范围一次列全，升级后能提前发现。
    const verifyProblems = verifyConfigProblems(project.verify);
    if (verifyProblems.length > 0) {
      checks.push({
        id: "project:verify",
        ok: false,
        detail: `${verifyProblems.map((item) => `${item.id}: ${item.reason}`).join("；")}。${[...new Set(verifyProblems.map((item) => item.fix))].join("；")}`,
      });
    }
    // extended 检查需要外部执行并用 attest 登记；缺补验说明的算问题，其余列出来让人知道哪些验收依赖外部证据。
    const manual = extendedChecks(project.verify);
    if (manual.length > 0) {
      const lacking = manual.filter((item) => item.missing.length > 0);
      checks.push({
        id: "project:extended",
        ok: lacking.length === 0,
        detail:
          lacking.length > 0
            ? `${lacking.map((item) => `${item.id} 缺 ${item.missing.join("、")}`).join("；")}。extended 检查必须写明 reason 与 howToVerify，否则证据里没有补验方式`
            : `${manual.length} 项检查需要外部执行（${manual.map((item) => item.id).join("、")}），成功后用 harness attest 登记；能由 verify 自动执行的改成带 cmd 的 gate`,
      });
    }
    checks.push({
      id: "project:main",
      ok: true,
      detail: project.bootstrap
        ? `首次接入阶段：${mainBranch(project)} 上还没有配置，按当前工作区的配置自检；合入后以主分支为准`
        : `配置取自主分支 ${mainBranch(project)}`,
    });
    const mainRoot = mainWorktreeRoot(root);
    const { problems: mainProblems, notice } = mainWorktreeReadiness(project, mainRoot);
    const remote = deliverySettings(project.config).mode === "remote";
    checks.push({
      id: "main-worktree",
      ok: mainProblems.length === 0,
      detail:
        mainProblems.length === 0
          ? (notice ?? `${mainRoot} 停在 ${mainBranch(project)} 且洁净，可以接收${remote ? "同步(harness sync)" : "合并"}`)
          : `${mainProblems.join("；")}。主 Worktree 未就绪时 ${remote ? "harness sync" : "所有任务的 harness merge"} 都会被拒绝`,
    });
    // 合并后不自动删除任务 Worktree，这里只报告堆积的数量，不算失败。
    const leftover = leftoverWorktrees({ root, mainRef: mainBranch(project) }).length;
    checks.push({
      id: "worktrees",
      ok: true,
      detail: `已合并但还没清理的 Worktree ${leftover} 个${leftover > 0 ? "，需要时运行 harness worktree clean 预览后清理" : ""}`,
    });
    if (project.config.merge?.requireReview !== false) {
      try {
        const reviewConfig = project.config.review ?? {};
        maxDiffChars(reviewConfig);
        chunkConcurrency(reviewConfig);
        const local = loadLocalReviewers();
        if (local) {
          // 本机评审者文件存在时以它为准，项目里的旧字段不再起作用。
          const plan = planReviewers(reviewConfig, { local });
          const usable = plan.candidates.filter((entry) => !entry.skip);
          const reasons = plan.candidates.filter((entry) => entry.skip).map((entry) => `${entry.name}: ${entry.skip}`);
          checks.push(
            usable.length > 0
              ? { id: "review", ok: true, detail: `独立评审者（本机文件）: ${describePlan(plan)}${reasons.length ? `；不可用 ${reasons.join("；")}` : ""}` }
              : { id: "review", ok: false, detail: `本机评审者全部不可用: ${reasons.join("；")}。harness reviewer list 查看，harness reviewer set 补全` },
          );
          const legacy = ["backend", "model", "codexModel", "command", "maxBudgetUsd"].filter((field) => reviewConfig[field] != null);
          if (legacy.length > 0) {
            checks.push({ id: "review:legacy", ok: true, detail: `项目配置的 review.${legacy.join("、")} 已被本机评审者文件取代，不再起作用，可以在任务分支删掉` });
          }
        } else {
          const backend = resolveBackend(reviewConfig);
          const label = backend.name === "command" ? `command(${backend.argv[0]})` : backend.name;
          const how = (reviewConfig.backend ?? "auto") === "auto" ? "，由 auto 选中" : "";
          const bin = backend.bin ?? backend.argv[0];
          checks.push(
            commandExists(bin)
              ? { id: "review", ok: true, detail: `独立评审后端: ${label}${how}` }
              : { id: "review", ok: false, detail: `独立评审后端 ${label} 的命令 ${bin} 不在 PATH 里` },
          );
          checks.push({ id: "review:config", ok: true, detail: "没有本机评审者文件，评审用项目配置里的旧字段；要指定模型、推理强度或第三方端点，用 harness reviewer set" });
        }
      } catch (error) {
        checks.push({ id: "review", ok: false, detail: error.message });
      }
    }
  } catch (error) {
    checks.push({ id: "project:policy", ok: false, detail: error.message });
  }

  return { root, version, store, checks, ok: checks.every((check) => check.ok) };
}

/**
 * 安装锁目录：有存活持有者说明有安装正在运行；文件不匹配 pid-哈希 命名时列出来，交给人决定是否删除。
 * 锁协议本身不在这里改动，这里只让“卡住的安装”有可查的线索。
 */
export function installLockCheck(root) {
  const location = installLocation(commonDir(root));
  const holders = liveLockHolders(location.lock);
  if (holders.length > 0) {
    const pids = holders.map((item) => item.pid).join("、");
    return { id: "install:lock", ok: false, verified: false, detail: `安装锁被 pid ${pids} 持有，另一个安装正在进行；完成后再操作，长时间不动时先确认该进程` };
  }
  let unknown = [];
  try {
    unknown = readdirSync(location.lock).filter((name) => !/^\d+-[0-9a-f]{24}$/.test(name));
  } catch {
    // 锁目录不存在：没有锁，也就没有残留。
  }
  if (unknown.length > 0) {
    return {
      id: "install:lock",
      ok: false,
      detail: `${location.lock} 里有无法识别的文件 ${unknown.join("、")}，安装不会自动清理；确认没有安装进程后手工删除`,
    };
  }
  return { id: "install:lock", ok: true, detail: "没有安装锁占用" };
}

/**
 * 默认只查本机。显式请求时用与 submit 相同的只读查询检查目标仓库的访问。
 */
export function deliveryCheck(root, { checkRemote = false } = {}) {
  const config = readConfigAt(root);
  let settings;
  try {
    settings = deliverySettings(config);
  } catch (error) {
    return { id: "delivery", ok: false, detail: error.message };
  }
  if (settings.mode === "local") {
    if (settings.push && git(root, ["remote", "get-url", settings.remote]).status !== 0) {
      return {
        id: "delivery",
        ok: false,
        detail: `本地交付（合并后推送主分支）：远程 ${settings.remote} 不存在，先 git remote add ${settings.remote} <地址>，否则 harness merge 会在合并前拒绝`,
      };
    }
    const pushText = settings.push ? `，合并后把核对过的提交推送到 ${settings.remote} 的主分支（此设置即合并后推送的授权，不需要每次另行请示）` : "";
    return { id: "delivery", ok: true, detail: `本地交付：由 harness merge 合入本地主分支${pushText}，同步远程 ${settings.remote}` };
  }
  const url = git(root, ["remote", "get-url", settings.remote]);
  if (url.status !== 0) {
    return {
      id: "delivery",
      ok: false,
      detail: `远程交付（${describeProvider(settings)}）：远程 ${settings.remote} 不存在，先 git remote add ${settings.remote} <地址>`,
    };
  }
  const platform = platformStatus(settings.provider);
  if (!platform.ok) {
    return {
      id: "delivery",
      ok: false,
      detail: `远程交付（${describeProvider(settings)}）：远程 ${settings.remote} 已配置，但平台命令 ${platform.bin} 不在 PATH 里，由人安装并运行 ${platform.login}`,
    };
  }
  if (checkRemote) {
    const repo = platformRepo({ root, remote: settings.remote });
    if (!repo) return { id: "delivery", ok: false, detail: `无法从远程 ${settings.remote} 识别要检查的 GitHub/GitLab 仓库` };
    try {
      const base = config.mainBranch ?? trustedMainRef(root);
      const branch = git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout.trim() || base;
      findOpen({ provider: settings.provider, branch, base, repo, cwd: root, timeout: 15000 });
      return { id: "delivery", ok: true, detail: `已只读验证 ${repo} 的 ${platform.label} 查询可用` };
    } catch (error) {
      return { id: "delivery", ok: false, detail: `查询 ${repo} 失败：${error.message}` };
    }
  }
  return {
    id: "delivery",
    ok: true,
    detail: `远程交付（${describeProvider(settings)}）：远程 ${settings.remote} 已配置，平台命令 ${platform.bin} 已安装；可用 harness doctor --check-remote 提前验证认证状态`,
  };
}

function describeProvider(settings) {
  return `${settings.provider}，远程 ${settings.remote}`;
}

/** doctor 读的是当前工作区的配置：首次接入阶段主分支还没有配置。 */
function readConfigAt(root) {
  try {
    return loadCurrentProject(root).config;
  } catch {
    return {};
  }
}

export function formatDoctor(report) {
  const lines = [`harness ${report.version}  ${report.ok ? "自检通过" : "自检发现问题"}`];
  for (const check of report.checks) {
    const mark = check.ok ? (check.verified === false ? "?" : "ok") : "!!";
    lines.push(`  [${mark}] ${check.id}: ${check.detail}`);
  }
  lines.push("说明: [?] 表示文件已就位，当前项目中的实际调用仍待验证");
  return lines.join("\n");
}
