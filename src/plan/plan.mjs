import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { acceptancePath, loadGateProject, mainBranch, trustedMainRef } from "../lib/config.mjs";
import { acceptanceDigest, describeAcceptanceChange, describeEvidenceChange, evidenceOnlyContractChange, hasSectionedDigest, sectionLineChanges, sectionText } from "../lib/acceptance.mjs";
import { matchAny } from "../lib/glob.mjs";
import { changedPaths, git, mergeBase, refExists, resolveCommit, showBlob } from "../lib/git.mjs";
import { redact } from "../lib/redact.mjs";
import { agentAfterConsent, humanExecutes } from "../lib/next-step.mjs";
import { appendLedger, readRecord, writeRecord } from "../lib/store.mjs";
import { postMergeHits } from "../verify/checks.mjs";
import { prepareGrant, readGrant, stageApprovalProblem, stageLanding, writeGrant } from "./stages.mjs";
import { evidenceDefinitionProblems } from "../verify/required.mjs";

export const PLAN_KIND = "plan";
export const PLAN_PRESET = "plan-first";

// 任务分级的机械部分：写了核心契约、改了库表、代码改动超过阈值，都属于要先取得实施授权的任务。
// 标记是核心契约而不是实施方案：只写 plan.md 说明 Agent 已经想过怎么做，不改变用户的授权范围；
// 契约一旦出现就代表用户要确认的交付承诺，写它、改它或删它才需要先方案后实施。
const DEFAULTS = {
  maxLines: 500,
  markers: ["docs/changes/*/contract.md"],
  triggers: ["**/migrations/**", "**/*.sql"],
  exclude: [
    "**/*_test.go",
    "**/*.test.*",
    "**/*.spec.*",
    "**/test/**",
    "**/tests/**",
    "**/__tests__/**",
    "**/testdata/**",
    "docs/**",
    "**/*.md",
    "**/*.lock",
    "**/package-lock.json",
    "**/pnpm-lock.yaml",
    "**/go.sum",
    ".harness/**",
  ],
};

export function planSettings(config) {
  return { ...DEFAULTS, ...(config?.intent?.plan ?? {}) };
}

/**
 * 方案待授权时仍然可写的路径：方案目录、验收清单目录，加上项目自定义的方案标记所在目录。
 * 标记现在指向核心契约，放行的是它所在的整个方案目录，plan.md、spec.md 与验收清单照样能写。
 */
export function planWriteAllow(config) {
  const settings = planSettings(config);
  const allow = [".harness/acceptance/**"];
  const dir = config?.intent?.dir ?? "acceptance";
  if (typeof dir === "string" && dir) allow.push(`.harness/${dir.replace(/^\/+|\/+$/g, "")}/**`);
  for (const marker of settings.markers) {
    if (typeof marker !== "string") continue;
    const cut = marker.lastIndexOf("/");
    if (cut >= 0) allow.push(`${marker.slice(0, cut)}/**`);
  }
  return [...new Set(allow)];
}

// 风险信号：paths 命中要人确认（T2），deps 命中要实施授权（T1，启用 plan-first 时生效）。
// mode: enforce（默认）按上面执行；observe 只记录命中的信号、不拦截，用来在真实项目里先看误报再决定要不要执行。
// exclude 只豁免 paths：测试夹具、说明文档放在敏感目录里不该要人确认；deps 不受它影响，免得项目自己加进去的依赖清单被误豁免。
// 配置里没有 risk 就都不启用，已接入项目升级后行为不变；init 给新项目写入下面的默认值。
// 默认 deps 只放声明依赖的清单：锁文件常被 npm install、go mod tidy 顺带改动，package.json 里还有 scripts 等无关字段，默认都不放；项目确有需要时自己加。
export const RISK_DEFAULTS = {
  paths: [".github/workflows/**", ".gitlab-ci.yml", ".circleci/**", "**/Jenkinsfile", "**/Dockerfile", "deploy/**"],
  exclude: ["**/*.md", "**/testdata/**", "**/test/**", "**/tests/**", "**/__tests__/**", "**/fixtures/**"],
  deps: ["**/go.mod", "**/requirements*.txt", "**/Pipfile", "**/Gemfile"],
};

/** 读取风险配置；形状不对时返回 error，由调用方按需要人确认处理（出错就按最严处理）。 */
export function riskSettings(config) {
  const raw = config?.risk;
  if (raw === undefined || raw === null) return { paths: [], deps: [], exclude: [], observe: false, active: false, error: null };
  const isGlobs = (value) => Array.isArray(value) && value.every((item) => typeof item === "string");
  const broken = (error) => ({ paths: [], deps: [], exclude: [], observe: false, active: true, error });
  if (typeof raw !== "object" || Array.isArray(raw)) return broken("risk 必须是对象");
  for (const key of ["paths", "deps", "exclude"]) {
    if (raw[key] !== undefined && !isGlobs(raw[key])) return broken(`risk.${key} 必须是字符串数组`);
  }
  if (raw.mode !== undefined && !["enforce", "observe"].includes(raw.mode)) return broken("risk.mode 只能是 enforce 或 observe");
  const paths = raw.paths ?? [];
  const deps = raw.deps ?? [];
  return { paths, deps, exclude: raw.exclude ?? [], observe: raw.mode === "observe", active: paths.length > 0 || deps.length > 0, error: null };
}

export function planEnforced(policy) {
  return (policy?.presets ?? []).includes(PLAN_PRESET);
}

function sha(text) {
  return createHash("sha256").update(text).digest("hex");
}

function recordKey(branch) {
  return branch.replace(/[^0-9A-Za-z._-]+/g, "-");
}

/**
 * 归一化后是否与另一条分支同名：feat/login 与 feat-login 会落到同一个记录键与同一份验收清单。
 * 不对键做改名，否则所有含 / 的分支（默认命名规则下是全部任务）都要迁移；改为写入前识别并拒绝，
 * 避免后授权的分支静默覆盖前一条记录。
 */
function collidesWith(record, branch) {
  return Boolean(record) && record.branch !== branch;
}

/**
 * 读本分支的授权记录。同键记录属于另一条分支时返回冲突，而不是当成“没有授权”：
 * 后者会让后续写入直接覆盖那条分支的记录。
 */
function readApproval(root, branch) {
  const key = recordKey(branch);
  const found = readRecord(root, PLAN_KIND, key);
  return { found, key, other: found.ok && found.record.branch !== branch ? found.record.branch : null };
}

/**
 * 方案是否已有实施授权：用户在对话里表达开始实施的意思后，由 Agent 照录原话记录。
 * 新任务绑定唯一 contract.md，实施细节可继续修订；旧记录没有契约时保持整份验收清单绑定。
 * 授权材料在授权后变化时返回 stale：实施可以继续，交付前须由人针对新内容确认；checks 给出时，
 * 只删除本来不可执行的必需证据声明属于机械修订，不使授权失效。
 * 多阶段记录还要通过阶段校验，at 缺省用分支名。
 */
export function approvalState({ root, branch, acceptanceText, at, contractText = undefined, checks = undefined }) {
  const found = readApproval(root, branch).found;
  if (!found.ok) return { approved: false, reason: found.code === "missing" ? "还没有记录用户的实施授权" : found.reason };
  if (found.record.branch !== branch) return { approved: false, reason: `授权记录属于分支 ${found.record.branch}` };
  if (found.record.contractHash) {
    const text = contractText !== undefined ? contractText : showBlob(root, at ?? branch, found.record.contractPath);
    if (text === null) return { approved: false, stale: true, reason: `缺少核心授权契约 ${found.record.contractPath}` };
    if (sha(text) !== found.record.contractHash) {
      const before = restoreContract({ root, record: found.record });
      const mechanical = before === null ? null : evidenceOnlyContractChange(before, text, checks);
      if (mechanical) {
        return { approved: true, record: found.record, mechanical: mechanical.removed.map((item) => `${item.id}(${item.phase})`) };
      }
      const change = describeAcceptanceChange(found.record.contractLines ?? [], acceptanceDigest(text));
      const evidenceChange = describeEvidenceChange(before, text);
      const detail = [change, evidenceChange].filter(Boolean).join("；");
      return { approved: false, stale: true, reason: `核心授权契约在授权后改过${detail ? `（${detail}）` : ""}，需要向用户说明改动并在交付前由人确认最终契约` };
    }
  } else {
    if (acceptanceText === null || acceptanceText === undefined) return { approved: false, stale: true, reason: "缺少验收清单" };
    if (found.record.acceptanceHash !== sha(acceptanceText)) {
      // 只报“改过”会让人自己 diff；有可比的摘要时顺带说清改了哪个章节、增删几条。
      return { approved: false, stale: true, reason: `授权之后验收清单又改过${describeChange({ root, record: found.record, acceptanceText })}，需要向用户说明改动并重新取得同意` };
    }
  }
  if (found.record.stages) {
    const problem = stageApprovalProblem({ root, branch, link: found.record.stages, acceptanceText, at });
    if (problem) return { approved: false, stale: true, reason: problem };
  }
  return { approved: true, record: found.record };
}

/**
 * 授权清单的差异说明。记录里有带章节的摘要时直接比；
 * 更早的记录只存了粗粒度数组，先按授权时的提交把原清单读回来重算摘要，读不回来就不给差异，不猜。
 */
function describeChange({ root, record, acceptanceText }) {
  const current = acceptanceDigest(acceptanceText);
  const recorded = record.acceptanceLines;
  const original = restoreAcceptance({ root, record });
  const change = hasSectionedDigest(recorded)
    ? describeAcceptanceChange(recorded, current)
    : original === null ? null : describeAcceptanceChange(acceptanceDigest(original), current);
  const evidenceChange = original === null ? null : describeEvidenceChange(original, acceptanceText);
  const detail = [change, evidenceChange].filter(Boolean).join("；");
  return detail ? `（${detail}）` : "";
}

/** 授权时提交里的验收清单；记录里没写提交或对应文件取不到时返回 null。 */
function restoreAcceptance({ root, record }) {
  if (!record.branchCommit || typeof record.branchCommit !== "string") return null;
  const path = record.acceptancePath ?? `.harness/acceptance/${record.branch.replace(/[^0-9A-Za-z._-]+/g, "-")}.md`;
  try {
    const text = showBlob(root, record.branchCommit, path);
    if (typeof text === "string" && sha(text) === record.acceptanceHash) return text;
  } catch {
    // 提交已被清理：按“无法还原”处理，不给差异。
  }
  return null;
}

function restoreContract({ root, record }) {
  if (!record.branchCommit || !record.contractPath) return null;
  const text = showBlob(root, record.branchCommit, record.contractPath);
  return typeof text === "string" && sha(text) === record.contractHash ? text : null;
}

/** 分支的授权记录（只认能通过校验、属于这个分支的），没有时返回 null。 */
export function approvalRecord(root, branch) {
  const found = readApproval(root, branch).found;
  return found.ok && found.record.branch === branch ? found.record : null;
}

/**
 * 统计代码改动行数（新增加删除），测试、文档、锁文件与门禁文件不计。
 * -w 让纯缩进与空白调整不计行数，-M 让原样改名按 0 行算；改名同时改了内容时仍按实际增删计入。
 */
export function codeLines(root, base, head, exclude) {
  const out = git(root, ["diff", "--numstat", "-z", "-w", "-M", base, head]).stdout;
  let total = 0;
  const entries = out.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    const parts = entry.split("\t");
    if (parts.length < 2) continue;
    const [added, removed, inlinePath] = parts;
    let path = inlinePath;
    if (!path) {
      // -z 下改名与复制把新旧路径放在紧随其后的两个字段里。
      const renamed = entries[i + 1];
      i += 2;
      path = renamed;
    }
    if (!path || matchAny(path, exclude)) continue;
    total += (Number(added) || 0) + (Number(removed) || 0);
  }
  return total;
}

/**
 * 本分支方案目录里已在分支提交中存在的核心契约（例如随前序阶段先合入主分支）。
 * 只看本分支改过的方案目录，不借用主分支上其他任务的契约；有多份或没有时返回 null。
 */
function contractAtTip({ root, commit, dirs }) {
  const found = [...new Set(dirs)].map((dir) => `${dir}contract.md`).filter((path) => showBlob(root, commit, path) !== null);
  return found.length === 1 ? found[0] : null;
}

/** 核心契约与实施方案同目录，按方案标记的目录推出契约路径；项目改了 markers 也跟着改。 */
function contractPatterns(settings) {
  return settings.markers.map((pattern) => (pattern.endsWith("contract.md") ? pattern : pattern.replace(/plan\.md$/, "contract.md")));
}

/** 实施方案与行为说明的路径，按标记目录推出：方案目录里即使没写契约，也能被授权预览与方案评审找到。 */
function planPatterns(settings) {
  return settings.markers.map((pattern) => (pattern.endsWith("contract.md") ? pattern.replace(/contract\.md$/, "plan.md") : pattern));
}

/** 方案目录的 glob（含通配段），供放行判定按匹配而不是字符串前缀使用。 */
export function planDirGlobs(config) {
  const globs = [];
  for (const marker of planSettings(config).markers) {
    if (typeof marker !== "string") continue;
    const cut = marker.lastIndexOf("/");
    if (cut >= 0) globs.push(`${marker.slice(0, cut)}/**`);
  }
  return [...new Set(globs)];
}

/**
 * 分支提交历史里出现过、但当前顶端已经不在的核心契约。
 * 只看 merge-base..head：删掉既有契约的分支仍按先方案后实施处理，不能靠删除把自己降成直接实施。
 */
function deletedContracts({ root, base, head, patterns }) {
  const out = git(root, ["log", "--format=", "--name-only", "--no-renames", "-z", `${base}..${head}`]).stdout;
  const seen = new Set(out.split("\0").filter(Boolean));
  return [...seen].filter((path) => matchAny(path, patterns) && showBlob(root, head, path) === null);
}

/** 合并时判断这次改动是否需要实施授权，返回原因列表，空列表表示属于直接实施的范围。 */
function planRequirement({ root, project, base, head }) {
  const settings = planSettings(project.config);
  const paths = changedPaths(root, base, head);
  const reasons = [];
  const markers = paths.filter((path) => matchAny(path, settings.markers));
  if (markers.length > 0) {
    // 删除或改名在 diff 里也是这个路径，按顶端是否存在区分措辞，两种都按先方案后实施处理。
    const gone = markers.find((path) => showBlob(root, head, path) === null);
    if (gone) reasons.push(`分支删除或改名了核心授权契约 ${gone}`);
    else reasons.push(markers[0].endsWith("contract.md") ? `分支写了核心授权契约 ${markers[0]}` : `分支写了先方案后实施的方案标记 ${markers[0]}`);
  } else {
    // 分支里新增又删除、顶端看不到的契约同样算数：曾经出现过核心契约，就不能当直接实施。
    const deleted = deletedContracts({ root, base, head, patterns: settings.markers });
    if (deleted.length > 0) reasons.push(`分支删除或改名了核心授权契约 ${deleted[0]}`);
  }
  const triggers = paths.filter((path) => matchAny(path, settings.triggers) && !matchAny(path, settings.exclude));
  if (triggers.length > 0) reasons.push(`改了库表相关文件 ${triggers.slice(0, 3).join(", ")}`);
  const lines = codeLines(root, base, head, settings.exclude);
  if (lines > settings.maxLines) reasons.push(`代码改动 ${lines} 行，超过 ${settings.maxLines} 行`);
  return { reasons, lines, markers, settings };
}

/**
 * 机械风险评估。每个信号带着自己的要求，一次改动的要求取并集：
 * approve 里的原因要实施授权（T1，启用 plan-first 时由调用方执行），confirm 里的原因要人确认（T2），两者互不替代。
 * 档位只用于显示：有 confirm 为 T2，只有 approve 为 T1，都没有为 T0 自动放行。
 * 判定读主分支的配置，任务分支放宽不了自己的档位；配置写坏时按需要人确认处理。
 */
export function assessRisk({ root, project, base, head }) {
  const need = planRequirement({ root, project, base, head });
  const risk = riskSettings(project.config);
  const approve = [...need.reasons];
  const confirm = [];
  const observed = [];
  let sensitivePaths = [];
  if (risk.error) confirm.push(`风险配置无效（${risk.error}），按需要人确认处理`);
  else if (risk.active) {
    const paths = changedPaths(root, base, head);
    const sensitive = paths.filter((path) => matchAny(path, risk.paths) && !matchAny(path, risk.exclude));
    const deps = paths.filter((path) => matchAny(path, risk.deps));
    sensitivePaths = sensitive;
    const sensitiveText = sensitive.length > 0 ? `敏感路径 ${sensitive.slice(0, 3).join(", ")}${sensitive.length > 3 ? ` 等 ${sensitive.length} 个` : ""}` : null;
    const depsText = deps.length > 0 ? `依赖清单变化 ${deps.slice(0, 3).join(", ")}` : null;
    if (sensitiveText) (risk.observe ? observed : confirm).push(sensitiveText);
    if (depsText) (risk.observe ? observed : approve).push(depsText);
  }
  const tier = confirm.length > 0 ? 2 : approve.length > 0 ? 1 : 0;
  return { tier, reasons: approve, confirmReasons: confirm, observed, active: risk.active, lines: need.lines, markers: need.markers, settings: need.settings, sensitivePaths };
}

/**
 * 提交前就给 Agent 看的风险提示：交付时才发现要授权或要人确认，前面的实现可能要返工。
 * 返回要输出的行，没有命中信号时为空；评估本身出错不影响验证。
 */
export function riskHints({ root, project, base, head, branch }) {
  let risk;
  try {
    risk = assessRisk({ root, project, base, head });
  } catch {
    return [];
  }
  const lines = [];
  for (const item of risk.observed) lines.push(`RISK 观察（不拦截）: ${item}`);
  if (risk.reasons.length > 0 && planEnforced(project.policy)) {
    const state = currentApproval({ root, project, branch });
    if (!state?.approved) {
      const reapproval = reapprovalGuidance({ root, branch });
      if (reapproval) {
        const stale = staleApproval({ root, project, branch }) ?? state?.reason ?? "授权记录无效";
        lines.push(`RISK 实施授权已失效: ${stale}。实施可以继续，交付前由人确认新内容：${reapproval}`);
      } else {
        lines.push(`RISK 要实施授权: ${risk.reasons.join("；")}。先写方案并向用户说明，${agentAfterConsent("同意实施", `harness approve --branch ${branch} --yes --note "<用户原话>"`)}，用户无需执行命令；改动本不该这么大时，现在拆小或撤掉无关改动`);
        // 已有记录但已失效时，最贵的错误是 Agent 以为还能合并；这里直接说出失效原因。
        const stale = staleApproval({ root, project, branch });
        if (stale) lines.push(`RISK 实施授权已失效: ${stale}。向用户说明改动并重新取得同意后再 approve`);
      }
    }
  }
  if (risk.confirmReasons.length > 0) {
    lines.push(`RISK 要人确认: ${risk.confirmReasons.join("；")}。验证与评审门禁不再阻塞时，Agent 先运行 harness confirm --branch ${branch} 展示摘要；${humanExecutes(`harness confirm --branch ${branch} --yes`)}`);
  }
  return lines;
}

function currentApproval({ root, project, branch }) {
  try {
    const text = showBlob(root, branch, acceptancePath(project, branch));
    return approvalState({ root, branch, acceptanceText: text, checks: project.verify.checks });
  } catch {
    return null;
  }
}

/** 有授权记录但不通过校验时返回原因；没有记录属于正常阶段，返回 null，交给上面的通用提示。 */
function staleApproval({ root, project, branch }) {
  try {
    // 清单被删除时把 null 交给 approvalState：它能区分“从没授权”和“授权过但清单没了”，
    // 提前返回会把后者说成普通的“要实施授权”，把真正的原因吞掉。
    const text = showBlob(root, branch, acceptancePath(project, branch));
    const state = approvalState({ root, branch, acceptanceText: text, checks: project.verify.checks });
    if (state.approved || /还没有记录用户的实施授权/.test(state.reason)) return null;
    return state.reason.replace(/，需要向用户说明改动并重新取得同意$/, "");
  } catch {
    return null;
  }
}

/**
 * 实时拦截用：任务 Worktree 里写了核心契约、还没有授权记录时返回 true。
 * 方案按工作区判断（含未提交与未跟踪的文件），Agent 刚写完契约、还没提交时同样生效；
 * 只写 plan.md、spec.md 不再触发写保护，它们在契约所在目录里始终可写。
 * 已授权后契约或验收材料再改只影响交付前的人工确认，不再冻结实施。
 */
export function worktreePlanPending({ root, branch, project }) {
  if (!branch || ["main", "master"].includes(branch)) return false;
  let mainRef;
  try {
    mainRef = trustedMainRef(root);
  } catch {
    return false;
  }
  const base = git(root, ["merge-base", mainRef, "HEAD"]);
  if (base.status !== 0) return false;
  const tracked = git(root, ["diff", "--name-only", "--no-renames", "-z", base.stdout.trim()]).stdout.split("\0");
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard", "-z"]).stdout.split("\0");
  const settings = planSettings(project.config);
  const contracts = settings.markers.filter((pattern) => !pattern.endsWith("contract.md")).map((pattern) => pattern.replace(/plan\.md$/, "contract.md"));
  const markers = [...settings.markers, ...contracts];
  // 工作区里删掉契约、还没有授权记录时同样判 pending，避免“删了契约就绕过写保护”。
  const deleted = deletedContracts({ root, base: base.stdout.trim(), head: "HEAD", patterns: markers });
  if (!deleted.length && ![...tracked, ...untracked].some((path) => path && matchAny(path, markers))) return false;
  const file = join(root, acceptancePath(project, branch));
  const text = existsSync(file) ? readFileSync(file, "utf8") : null;
  const contractPath = approvalRecord(root, branch)?.contractPath;
  const contractFile = contractPath ? join(root, contractPath) : null;
  const contractText = contractFile ? (existsSync(contractFile) ? readFileSync(contractFile, "utf8") : null) : undefined;
  const state = approvalState({ root, branch, acceptanceText: text, contractText, checks: project.verify.checks });
  return !state.approved && !state.stale;
}

/** 记录授权前的方案摘要，只读。 */
export function planSummary({ cwd, branch }) {
  if (!branch) throw new Error("用法: harness approve --branch <任务分支>");
  const project = loadGateProject(cwd, { branch });
  const root = project.root;
  const mainRef = mainBranch(project);
  if (branch === mainRef) throw new Error("主分支不需要实施授权");
  if (!refExists(root, branch)) throw new Error(`分支不存在: ${branch}`);
  const branchCommit = resolveCommit(root, branch);
  const base = mergeBase(root, resolveCommit(root, mainRef), branchCommit);
  const rel = acceptancePath(project, branch);
  const acceptance = showBlob(root, branchCommit, rel);
  const need = assessRisk({ root, project, base, head: branchCommit });
  const paths = changedPaths(root, base, branchCommit);
  // 方案目录同时按核心契约与实施方案定位：契约已合入主分支、本分支只改 plan.md 时，方案文件照样能找全。
  const dirs = [
    ...need.markers,
    ...paths.filter((path) => matchAny(path, planPatterns(need.settings))),
    ...paths.filter((path) => matchAny(path, contractPatterns(need.settings))),
  ].map((path) => path.slice(0, path.lastIndexOf("/") + 1));
  const planFiles = paths.filter((path) => path === rel || dirs.some((dir) => path.startsWith(dir)));
  const otherFiles = paths.filter((path) => !planFiles.includes(path));
  const contracts = planFiles.filter((path) => path.endsWith("/contract.md"));
  if (contracts.length > 1) throw new Error(`核心授权契约只能有一个，当前找到: ${contracts.join("、")}`);
  // 契约可以先合入主分支，这类分支上它不出现在改动里，按分支提交再找一次。
  const contractPath = contracts[0] ?? contractAtTip({ root, commit: branchCommit, dirs });
  const contract = contractPath ? showBlob(root, branchCommit, contractPath) : null;
  return {
    root,
    branch,
    branchCommit,
    baseCommit: base,
    acceptancePath: rel,
    acceptance,
    contractPath,
    contract,
    contractHash: contract === null ? null : sha(contract),
    planFiles,
    otherFiles,
    reasons: need.reasons,
    lines: need.lines,
    enforced: planEnforced(project.policy),
    postMerge: postMergeHits({ verify: project.verify, changed: paths }),
    bootstrap: Boolean(project.bootstrap),
    approval: approvalState({ root, branch, acceptanceText: acceptance, checks: project.verify.checks }),
  };
}

/** 预览与实际写入共用的授权预检，只读取当前材料和已有记录，不写授权或账本。 */
export function planApprovalPreflight({ cwd, branch, stages = null, stage = null }) {
  const summary = planSummary({ cwd, branch });
  if (summary.acceptance === null) {
    throw new Error(`分支 ${branch} 上还没有提交验收清单 ${summary.acceptancePath}，先把方案提交到任务分支再记录授权`);
  }
  let link = null;
  let prepared = null;
  if (stages) {
    const project = loadGateProject(cwd, { branch });
    prepared = prepareGrant({ project, root: summary.root, branch, at: summary.branchCommit, file: stages, stage });
    link = { file: stages, stage: prepared.stage, role: "carrier" };
  }
  const currentStage = prepared?.grant.stages.find((item) => item.id === prepared.stage) ?? null;
  const authorizedContractPath = currentStage?.contract ?? summary.contractPath;
  const authorizedContractHash = currentStage?.contractHash ?? summary.contractHash;
  const authorizedContract = currentStage?.contract ? showBlob(summary.root, summary.branchCommit, currentStage.contract) : summary.contract;
  const confirmationHash = prepared
    ? sha(JSON.stringify({
      stagesHash: prepared.grant.stagesHash,
      stage: prepared.stage,
      topLevelContract: summary.contractPath ? { path: summary.contractPath, hash: summary.contractHash } : null,
      stages: prepared.grant.stages.map((item) => ({
        id: item.id,
        acceptance: item.acceptance,
        acceptanceHash: item.acceptanceHash,
        contract: item.contract ?? null,
        contractHash: item.contractHash ?? null,
      })),
    }))
    : summary.contractHash ?? sha(summary.acceptance);
  const previousApproval = approvalRecord(summary.root, branch);
  const hadApproval = Boolean(previousApproval);
  const addedContract = Boolean(authorizedContractPath && !previousApproval?.contractPath);
  const requiresHumanConfirmation = hadApproval && (!summary.approval.approved || addedContract);
  // 授权只绑定核心契约，验收清单与方案可在契约范围内持续修订；没有契约的新授权会把整份清单锁死，不再接受。
  // 已有记录的任务（含旧记录）不受影响，按原语义重新确认。
  const missingContract = !hadApproval && !authorizedContractPath;
  const confirmationCommand = `harness approve --branch ${branch} --yes --note "<用户针对本次差异的新确认>" --confirm-contract ${confirmationHash}${stages ? ` --stages ${stages}${stage ? ` --stage ${stage}` : ""}` : ""}`;
  // 新任务首次记录授权前就把不可执行的必需证据声明指出来：契约提交后再改要人重新确认，代价高得多。
  // 校验对象与授权写入后 verify 读取的一致：有契约时读契约，没有契约的旧式任务读验收清单。
  const project = loadGateProject(cwd, { branch });
  const evidenceText = authorizedContractPath ? authorizedContract : showBlob(summary.root, summary.branchCommit, summary.acceptancePath);
  const evidenceProblems = hadApproval ? [] : evidenceDefinitionProblems({ checks: project.verify.checks, text: evidenceText });
  return {
    summary,
    link,
    prepared,
    authorizedContractPath,
    authorizedContractHash,
    authorizedContract,
    confirmationHash,
    hadApproval,
    requiresHumanConfirmation,
    confirmationCommand,
    missingContract,
    evidenceProblems,
  };
}

export const MISSING_CONTRACT = "方案目录里没有核心授权契约 contract.md：按 .harness/templates/contract.md 写清用户目标与交付结果、验收底线、必需证据和授权范围，提交到任务分支后再记录授权";

export function reapprovalGuidance({ root, branch }) {
  const previous = approvalRecord(root, branch);
  if (!previous) return null;
  const stages = previous.stages ? ` --stages ${previous.stages.file} --stage ${previous.stages.stage}` : "";
  const acceptancePath = previous.acceptancePath ?? `.harness/acceptance/${recordKey(branch)}.md`;
  if (showBlob(root, branch, acceptancePath) === null) {
    return `先恢复或重写并提交验收清单 ${acceptancePath}，再由 Agent 运行 harness approve --branch ${branch}${stages} 预览；当前不能直接记录授权`;
  }
  return `Agent 先运行 harness approve --branch ${branch}${stages} 展示授权差异；由人在自己的终端执行预览给出的 --confirm-contract 命令。`;
}

/**
 * 记录实施授权。授权来自用户在对话里的表态，命令只负责落档：note 必须照录用户原话，
 * 合并、status 与评审都会显示它，事后可以核对 Agent 是否真的得到了同意。
 * stages 给出阶段文件时，同时记录覆盖全部阶段的方案级授权，本分支是携带它的分支；
 * fromStages 给出阶段文件时，按已有的方案级授权为后续阶段记录授权，原话照搬，不接受新的 note。
 */
export function approvePlan({ cwd, branch, note = "", stages = null, fromStages = null, stage = null, confirmContract = null }) {
  if (fromStages) return deriveStage({ cwd, branch, note, file: fromStages, stage });
  const raw = String(note).trim();
  if (!raw) {
    throw new Error("记录实施授权要用 --note 照录用户表示同意实施的原话，例如 --note \"可以，开始实施\"；用户还没有同意时停下等待");
  }
  // 原话会进记录、账本和 PR/MR 描述：在入口处遮盖一次，所有下游输出都不会带出凭据。
  // 遮掉的只是凭据值，授权措辞仍然原样保留，事后仍可核对。
  const quote = redact(raw);
  const preflight = planApprovalPreflight({ cwd, branch, stages, stage });
  const {
    summary,
    link,
    prepared,
    authorizedContractPath,
    authorizedContractHash,
    authorizedContract,
    confirmationHash,
    hadApproval,
    requiresHumanConfirmation,
    confirmationCommand,
    missingContract,
    evidenceProblems,
  } = preflight;
  if (missingContract) throw new Error(MISSING_CONTRACT);
  if (evidenceProblems.length > 0) {
    throw new Error(`核心契约或验收清单里的必需证据声明不可执行：${evidenceProblems.map((item) => `${item.id}: ${item.reason}`).join("；")}。按 verify.json 的 extended 检查 ID 改正并提交后再记录授权`);
  }
  const by = userInfo().username;
  const approvedAt = new Date().toISOString();
  if (requiresHumanConfirmation && confirmContract !== confirmationHash) {
    throw new Error(`核心授权材料已经变化，需要人查看差异并针对新内容重新确认。${humanExecutes(confirmationCommand)}`);
  }
  // 乐观并发：两个会话同时对同一分支授权时，后写的那个要基于自己读到的旧记录，否则会静默覆盖前一条。
  // 首次授权时旧记录不存在，expect 为 null；中途被别人写过同样会被发现。
  const previous = readApproval(summary.root, branch);
  if (collidesWith(previous.found.record, branch)) {
    throw new Error(
      `授权记录的键 ${previous.key} 已被分支 ${previous.other} 占用：${branch} 与它在归一化后同名（非字母数字字符都会被换成 -）。` +
        `后记录会覆盖 ${previous.other} 的授权，先给其中一个分支改名再授权`,
    );
  }
  const expect = previous.found.ok ? previous.found.record.signature : null;
  if (prepared) {
    // 先确认新契约，再写方案级授权；失败时旧授权保持不变。
    writeGrant(summary.root, { ...prepared.grant, note: quote, by, approvedAt, carrier: { branch, stage: prepared.stage } });
  }
  const record = writeRecord(summary.root, PLAN_KIND, recordKey(branch), {
    branch,
    branchCommit: summary.branchCommit,
    acceptanceHash: sha(summary.acceptance),
    acceptanceLines: acceptanceDigest(summary.acceptance),
    ...(authorizedContractPath ? {
      authorizationVersion: 2,
      contractPath: authorizedContractPath,
      contractHash: authorizedContractHash,
      contractLines: acceptanceDigest(authorizedContract),
      confirmationHash,
    } : {}),
    // 记下清单路径：旧记录要按授权时的提交还原原清单才能给出章节级差异。
    acceptancePath: summary.acceptancePath,
    planFiles: summary.planFiles,
    by,
    note: quote,
    approvedAt,
    ...(link ? { stages: link } : {}),
  }, { expect });
  appendLedger(summary.root, {
    event: "plan.approve",
    branch,
    taskId: `${branch}@${summary.baseCommit}`,
    approvalKind: hadApproval ? "reapproval" : "initial",
    commit: summary.branchCommit,
    // 记录会被同分支的下一次授权覆盖，账本里留下原话与清单指纹，事后才能核对授权时同意了哪些内容。
    note: quote,
    acceptanceHash: record.acceptanceHash.slice(0, 16),
    ...(link ? { stages: link.file, stage: link.stage, role: link.role } : {}),
  });
  return { record, summary, stages: prepared ? { total: prepared.grant.stages.length, stage: prepared.stage, hints: prepared.hints } : null };
}

export function amendPlan({ cwd, branch, reason = "" }) {
  const summary = planSummary({ cwd, branch });
  if (!summary.contractPath) throw new Error("只有使用 contract.md 的核心契约任务需要显式修订记录；plan.md 的日常更新直接提交即可");
  if (!summary.approval.approved) throw new Error(`当前授权无效：${summary.approval.reason}。合理修订不能代替核心契约的重新确认`);
  const text = String(reason).trim();
  if (!text) throw new Error("修订记录要用 --reason 说明为什么在原核心契约范围内调整");
  const amendedAt = new Date().toISOString();
  const key = `am-${sha(`${branch}:${summary.branchCommit}:${amendedAt}:${text}`).slice(0, 24)}`;
  const record = writeRecord(summary.root, "plan-amend", key, {
    branch,
    branchCommit: summary.branchCommit,
    contractPath: summary.contractPath,
    contractHash: summary.contractHash,
    acceptanceHash: sha(summary.acceptance),
    originalNote: summary.approval.record.note,
    originalApprovedAt: summary.approval.record.approvedAt,
    reason: redact(text),
    amendedAt,
  });
  appendLedger(summary.root, {
    event: "plan.amend",
    branch,
    taskId: `${branch}@${summary.baseCommit}`,
    commit: summary.branchCommit,
    contractHash: summary.contractHash.slice(0, 16),
    reason: record.reason,
  });
  return record;
}

/** 按方案级授权为后续阶段记录授权：主分支上的阶段文件、本分支清单都要与授权时一致，前序阶段都已合入。 */
function deriveStage({ cwd, branch, note, file, stage }) {
  if (String(note ?? "").trim()) throw new Error("--from-stages 不接受 --note：原话取自方案级授权记录；用户同意了新的方案时，用 --stages 重新记录方案级授权");
  if (!stage) throw new Error("--from-stages 需要用 --stage 指定阶段");
  const summary = planSummary({ cwd, branch });
  if (summary.acceptance === null) {
    throw new Error(`分支 ${branch} 上还没有提交验收清单 ${summary.acceptancePath}，先把阶段验收清单复制过来并提交`);
  }
  const root = summary.root;
  const found = readGrant(root, file);
  if (!found.ok) throw new Error(`没有可用的方案级授权（${found.reason}），需要向用户说明方案并用 --stages 记录授权`);
  const grant = found.record;
  const project = loadGateProject(cwd, { branch });
  const mainCommit = resolveCommit(root, mainBranch(project));
  const onMain = showBlob(root, mainCommit, file);
  if (onMain === null || sha(onMain) !== grant.stagesHash) {
    throw new Error(`主分支上的阶段文件 ${file} 与方案授权时不一致或不存在，需要向用户说明并重新授权`);
  }
  const index = grant.stages.findIndex((item) => item.id === stage);
  if (index < 0) throw new Error(`方案 ${file} 的授权里没有阶段 ${stage}`);
  const target = grant.stages[index];
  if (target.contractHash) {
    const contract = showBlob(root, branch, target.contract);
    if (contract === null || sha(contract) !== target.contractHash) {
      throw new Error(`分支 ${branch} 的核心授权契约 ${target.contract} 与阶段 ${stage} 授权时不一致，需要向用户说明并由人确认新契约`);
    }
  } else if (sha(summary.acceptance) !== target.acceptanceHash) {
    const change = target.acceptanceLines ? describeAcceptanceChange(target.acceptanceLines, acceptanceDigest(summary.acceptance)) : null;
    throw new Error(
      `分支 ${branch} 的验收清单 ${summary.acceptancePath} 与阶段 ${stage} 授权时的清单 ${target.acceptance} 不一致${change ? `（${change}）` : ""}；先把阶段清单原样复制过来，内容要改时向用户说明并重新授权`,
    );
  }
  const landing = stageLanding({ root, file, stages: grant.stages, mainCommit });
  const pending = landing.slice(0, index).find((item) => !item.landed);
  if (pending) throw new Error(`前序阶段 ${pending.id} 还没有合入主分支，先交付它再开始阶段 ${stage}`);
  const previous = readApproval(root, branch);
  if (collidesWith(previous.found.record, branch)) {
    throw new Error(`授权记录的键 ${previous.key} 已被分支 ${previous.other} 占用，先给其中一个分支改名再记录阶段授权`);
  }
  const record = writeRecord(root, PLAN_KIND, recordKey(branch), {
    branch,
    branchCommit: summary.branchCommit,
    acceptanceHash: sha(summary.acceptance),
    acceptanceLines: acceptanceDigest(summary.acceptance),
    acceptancePath: summary.acceptancePath,
    ...(target.contractHash ? {
      authorizationVersion: 2,
      contractPath: target.contract,
      contractHash: target.contractHash,
      contractLines: target.contractLines,
    } : {}),
    planFiles: summary.planFiles,
    by: userInfo().username,
    note: grant.note,
    approvedAt: new Date().toISOString(),
    stages: { file, stage, role: "derived" },
  }, { expect: previous.found.ok ? previous.found.record.signature : null });
  appendLedger(root, {
    event: "plan.approve",
    branch,
    taskId: `${branch}@${summary.baseCommit}`,
    approvalKind: "derived",
    commit: summary.branchCommit,
    note: grant.note,
    acceptanceHash: record.acceptanceHash.slice(0, 16),
    stages: file,
    stage,
    role: "derived",
  });
  return { record, summary, derived: { file, stage } };
}

export function formatPlanSummary(summary) {
  const lines = [`分支: ${summary.branch} (${summary.branchCommit.slice(0, 10)})`];
  if (!summary.enforced) lines.push("注意: 主分支的 policy.json 没有启用 plan-first 预设，授权记录不会被实时拦截与合并检查使用");
  lines.push(summary.reasons.length ? `需要实施授权: ${summary.reasons.join("；")}` : `按当前改动属于直接实施的范围（代码改动 ${summary.lines} 行）`);
  lines.push(summary.approval.approved ? `已记录实施授权（依据：${summary.approval.record.note}，${summary.approval.record.approvedAt}）` : `授权状态: ${summary.approval.reason}`);
  // 交付时才发现清单里的合并后条目没有对应检查，前面的实现可能要返工；登记授权时先摊开。
  if (summary.postMerge.length > 0) {
    lines.push("合并后检查:");
    for (const item of summary.postMerge) {
      const when = item.when.length > 0 ? item.when.join(", ") : "(未配置 when)";
      lines.push(
        item.hits.length > 0
          ? `  ${item.id}: 本次改动命中 ${item.hits.length} 个路径（when: ${when}）`
          : `  ${item.id}: 本次改动没有命中，合并后不会产生这项义务（when: ${when}）`,
      );
    }
  } else {
    lines.push("合并后检查: 主分支没有配置 phase=post-merge 的检查，验收清单不要写「合并后验收」章节");
  }
  lines.push("方案文件:");
  for (const path of summary.planFiles) lines.push(`  ${path}`);
  if (summary.planFiles.length === 0) lines.push("  (无)");
  if (summary.otherFiles.length > 0) {
    lines.push(`授权前分支上已有 ${summary.otherFiles.length} 个方案以外的改动:`);
    for (const path of summary.otherFiles.slice(0, 20)) lines.push(`  ${path}`);
  }
  lines.push(`验收清单 ${summary.acceptancePath}:`);
  lines.push(summary.acceptance === null ? "  (分支上还没有提交，无法记录授权)" : summary.acceptance.trimEnd());
  return lines.join("\n");
}

export const REVISION_SECTION = "授权后修订";
const EMPTY_REVISION_NOTES = /^-?\s*(暂无|无)[。.]?$/;

/**
 * 授权后对验收清单与方案的修订，以授权记录里的授权时提交为基线机械算出。
 * 只对绑定核心契约的授权生成：旧记录绑定整份清单，授权有效就说明清单没变。
 * 基线提交取不到时如实返回 unavailable，不报“没有修订”；文本经 redact，不带出凭据。
 */
export function revisionSummary({ root, record, at }) {
  if (!record?.contractPath || !record.branchCommit) return null;
  const head = at ?? record.branch;
  const dir = record.contractPath.slice(0, record.contractPath.lastIndexOf("/") + 1);
  const files = [
    { kind: "acceptance", label: "验收清单", path: record.acceptancePath ?? `.harness/acceptance/${recordKey(record.branch)}.md` },
    { kind: "spec", label: "行为说明", path: `${dir}spec.md` },
    { kind: "plan", label: "实施方案", path: `${dir}plan.md` },
  ];
  if (git(root, ["cat-file", "-e", `${record.branchCommit}^{commit}`]).status !== 0) {
    return { unavailable: true, baseCommit: record.branchCommit, files: [], notes: null };
  }
  const out = [];
  let notes = null;
  for (const file of files) {
    const before = showBlob(root, record.branchCommit, file.path);
    const after = showBlob(root, head, file.path);
    if (before === null && after === null) continue;
    if (file.kind === "plan") {
      const raw = after === null ? null : sectionText(after, REVISION_SECTION);
      notes = raw && !raw.split("\n").every((line) => EMPTY_REVISION_NOTES.test(line.trim()) || line.trim() === "") ? redact(raw) : null;
      // 执行进度天天在变，逐条列出会淹没实质修订：实施方案只报章节与增删条数，理由看修订章节。
      const changes = sectionLineChanges(before ?? "", after ?? "", { skip: [REVISION_SECTION] });
      if (changes.length > 0 || before === null || after === null) {
        out.push({ ...file, created: before === null, deleted: after === null, sections: changes.map((item) => ({ section: item.section, added: item.added.length, removed: item.removed.length })) });
      }
      continue;
    }
    const changes = sectionLineChanges(before ?? "", after ?? "");
    if (changes.length > 0 || before === null || after === null) {
      out.push({
        ...file,
        created: before === null,
        deleted: after === null,
        sections: changes.map((item) => ({ section: item.section, removed: item.removed.map(redact), added: item.added.map(redact) })),
      });
    }
  }
  return { unavailable: false, baseCommit: record.branchCommit, files: out, notes };
}

const countOf = (value) => (Array.isArray(value) ? value.length : value);

/** status 用的一行计数。 */
export function formatRevisionCount(summary) {
  if (!summary) return null;
  if (summary.unavailable) return `无法还原授权时的版本（提交 ${summary.baseCommit.slice(0, 12)}），修订摘要不可用`;
  if (summary.files.length === 0) return "授权后没有修订";
  const parts = summary.files.map((file) => {
    if (file.deleted) return `${file.label}已删除`;
    const added = file.sections.reduce((sum, item) => sum + countOf(item.added), 0);
    const removed = file.sections.reduce((sum, item) => sum + countOf(item.removed), 0);
    return `${file.label}${file.created ? "（授权后新建）" : ""} +${added} -${removed}`;
  });
  return `授权后修订：${parts.join("，")}${summary.notes ? "；已写修订理由" : "；没有写修订理由"}`;
}

/** 交接视图、合并输出与 PR/MR 描述用的完整摘要，按行返回。 */
export function formatRevisionSummary(summary) {
  if (!summary) return [];
  const lines = [`授权后修订摘要（基线：授权时提交 ${summary.baseCommit.slice(0, 12)}）：`];
  if (summary.unavailable) {
    lines.push(`- 无法还原授权时的版本（提交 ${summary.baseCommit}），不能列出修订；授权判定不受影响`);
    return lines;
  }
  if (summary.files.length === 0) {
    lines.push("- 授权后没有修订");
    return lines;
  }
  for (const file of summary.files) {
    const state = file.deleted ? "（已删除）" : file.created ? "（授权后新建）" : "";
    lines.push(`- ${file.label} ${file.path}${state}`);
    for (const item of file.sections) {
      if (file.kind === "plan") {
        lines.push(`  - 「${item.section}」新增 ${item.added} 行、删除 ${item.removed} 行`);
        continue;
      }
      lines.push(`  - 「${item.section}」`);
      for (const line of item.removed) lines.push(`    删除: ${line}`);
      for (const line of item.added) lines.push(`    新增: ${line}`);
    }
  }
  lines.push(summary.notes ? `- 修订理由（实施方案「${REVISION_SECTION}」）:` : `- 修订理由：实施方案没有填写「${REVISION_SECTION}」章节`);
  if (summary.notes) for (const line of summary.notes.split("\n")) if (line.trim()) lines.push(`  ${line.trim()}`);
  return lines;
}
