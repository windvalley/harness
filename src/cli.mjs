import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { redact } from "./lib/redact.mjs";
import { rewrittenLandings } from "./lib/landed.mjs";
import { acceptancePath, deliverySettings, describeDelivery, loadCurrentProject, loadGateProject, loadGuardProject, loadTrustedProject, mainBranch } from "./lib/config.mjs";
import { changedPaths, currentBranch, git, gitOk, isLinkedWorktree, mainWorktreeRoot, mergeBase, refExists, repoRoot, resolveCommit, showBlob } from "./lib/git.mjs";
import { keyStatus, readLedger, rotateKey, scanRecords } from "./lib/store.mjs";
import { resolvePolicy, ruleStats } from "./policy/resolve.mjs";
import { policyProblems } from "./policy/schema.mjs";
import { guard, hookContext, judgeCall, renderDenial } from "./adapters/index.mjs";
import { claude } from "./adapters/claude.mjs";
import { codex } from "./adapters/codex.mjs";
import { dsh } from "./adapters/dsh.mjs";
import { antigravity } from "./adapters/antigravity.mjs";
import { generic } from "./adapters/generic.mjs";
import { planChecks, postMergeAcceptanceProblem, verify, verifyTargeted } from "./verify/verify.mjs";
import { attestCheck } from "./verify/attestation.mjs";
import { requiredEvidencePlanProblems } from "./verify/required.mjs";
import { testEvidenceChecks, testEvidenceProblems, testEvidenceScope } from "./verify/testevidence.mjs";
import { MergeError, mergeTask } from "./merge/merge.mjs";
import { submitTask } from "./delivery/submit.mjs";
import { syncTask } from "./delivery/sync.mjs";
import { SAME_COMMIT_REJECT_LIMIT, describePlan, planReviewers, projectReviewConfig, projectReviewerNote, reviewBranch, reviewerLines } from "./review/review.mjs";
import { reviewerCommand } from "./review/reviewers-cmd.mjs";
import { loadLocalReviewers, reviewersFile } from "./review/reviewers.mjs";
import { approveConfirm, confirmSummary, formatSummary } from "./confirm/confirm.mjs";
import { approveReviewWaiver, reviewWaiver } from "./review/waiver.mjs";
import { MISSING_CONTRACT, amendPlan, approvePlan, formatPlanSummary, planApprovalPreflight, planSummary, riskHints } from "./plan/plan.mjs";
import { DEFAULT_PLAN_ATTEMPT_TIMEOUT_SECONDS, DEFAULT_PLAN_MAX_QUERIES, DEFAULT_PLAN_TIMEOUT_SECONDS, reviewPlan } from "./plan/planreview.mjs";
import { checkCommitMessage, checkStaged, guardReference } from "./githook.mjs";
import { branchMessageProblems, commitRuleErrorAt } from "./policy/commit-message.mjs";
import { answerEscalation, listEscalations, openEscalation, readEscalation, resolveEscalation, resumePlan } from "./escalate/escalate.mjs";
import { addPitfall, FLAG_HITS, formatPitfalls, listPitfalls, MAX_HITS } from "./pitfall/pitfall.mjs";
import { runGolden } from "./golden/golden.mjs";
import { computeMetrics, formatMetrics } from "./golden/metrics.mjs";
import { initProject, upgradeProject } from "./install/init.mjs";
import { planProjectInstallRecovery, recoverProjectInstall } from "./install/install-transaction.mjs";
import { unconfiguredOptions } from "./install/optional.mjs";
import { uninstall } from "./install/uninstall.mjs";
import { branchStatus, formatObligations, formatStaleObligations, formatStatus, openPostMergeObligations } from "./status.mjs";
import { branchHandoff, formatHandoff, redactHandoff } from "./handoff.mjs";
import { afterStop, stopCheck } from "./stop/stop.mjs";
import { notifyBestEffort } from "./notify/notify.mjs";
import { notifyQuestion } from "./notify/question.mjs";
import { installAll, installLocal, installVersion, listVersions, pruneVersions, publishVersion, versionDir } from "./install/install.mjs";
import { newerVersions, planVersionInstall } from "./install/version-store.mjs";
import { formatSurvey } from "./install/survey.mjs";
import { followUps } from "./install/followups.mjs";
import { doctor, formatDoctor } from "./install/doctor.mjs";
import { conformance, formatConformance } from "./conformance.mjs";
import { cleanWorktrees, formatCleanPlan, formatCleanResult, planCleanup } from "./worktree/clean.mjs";
import { packageVersion } from "./install/managed.mjs";
import { agentAfterConsent, agentContinues, humanExecutes, noNextAction } from "./lib/next-step.mjs";
import { buildSnapshot } from "./observability/snapshot.mjs";
import { listProjects, rebindProject, registerProject } from "./observability/projects.mjs";

const ADAPTERS = { claude, codex, dsh, antigravity, generic };

const USAGE = `harness <命令> [参数]    任一命令加 --help 查看该命令的用法

工程流程
  verify   [--head <ref>] [--base <ref>] [--branch <名称>] [--no-reuse] [--plan] [--json]
                                                    对分支验证并写签名证据；--plan 只列出会执行的检查
  verify   --check <检查ID> [--branch <名称>] [--committed] [--json]
                                                    定向调试验证，默认读当前工作区；结果不作为正式证据
  attest   --branch <名称> --check <检查ID> --command <实际命令> --report <报告> [--note <摘要>] [--at <提交>]
                                                    登记已成功的外部检查，绑定检查定义与覆盖文件；合并后检查用 --at 指定被测的主分支提交
  review   --branch <名称> [--exploratory] [--fresh] [--json]
                                                    独立评审；同一提交已有结果时直接复用，--fresh 强制重评（评审停滞时先等用户同意）；探索性结果与正式证据隔离
  review   waive --branch <名称> [--yes]             预览分支的评审停滞与未评审改动；预览成功后 --yes 仅由人在自己的终端执行
  review-plan --branch <名称> [--all]               方案评审：只给建议，默认只展示 high 及以上，--all 展示全部
              [--timeout-seconds <秒>] [--attempt-timeout-seconds <秒>] [--max-queries <次>]
                                                    总时限默认 ${DEFAULT_PLAN_TIMEOUT_SECONDS} 秒，单次默认 ${DEFAULT_PLAN_ATTEMPT_TIMEOUT_SECONDS} 秒，读仓库最多 ${DEFAULT_PLAN_MAX_QUERIES} 次
  status   --branch <名称> [--json]                   只读汇总：还差哪几步才能合并
  status   --handoff [--branch <名称>]                生成 Markdown 交接视图，复用现有 Git、Worktree 与签名记录，不另写状态
  status   --post-merge [--branch <名称>]            列出到期而未登记的合并后验收义务；有待办时退出码为 1
  confirm  --branch <名称> [--yes]                   查看门禁改动；--yes 仅由人在自己的终端执行
  approve  --branch <名称> [--yes --note <原话>]     查看任务方案；对话授权后由 Agent 执行 --yes 并照录原话，方案须含 contract.md
           [--stages <阶段文件> [--stage <阶段>]]     用户同意覆盖全部阶段时，同时记录方案级授权
           --yes --from-stages <阶段文件> --stage <阶段>  Agent 按方案级授权为后续阶段分支记录授权，原话照搬
           --yes --confirm-contract <新hash>          核心契约变化后，仅由人针对新 hash 重新确认
  amend    --branch <名称> --reason <原因>              记录核心契约范围内的重要技术修订；plan.md 日常更新无需登记
  merge    --branch <名称> [--dry-run]               受控合并到主分支（本地交付）
  submit   --branch <名称>                           推送核对过的提交并创建或更新 PR/MR（远程交付）
  sync     [--remote <远程>]                         把本地主分支快进到远程主分支；--remote 只在首次接入时使用
  worktree clean [--yes] [--with-local-files]       预览已合并的任务 Worktree；用户同意安全清理后由 Agent 逐项检查并执行 --yes
                                                    含 .env 这类本机文件时需单独同意并加 --with-local-files

体检与度量
  doctor  [--check-remote] [--json]                  安装、接入与待恢复事务自检；指定时只读查询远程仓库的 PR/MR
  conformance                                        检查配置、行为与稳定性判据
  metrics  [--all] [--days <n>] [--json]             按周度量；--all 汇总已登记项目，可选 7、30、90 天
           [--capture-health]                        显式记录一次当前配置与健康快照，供历史趋势使用
  golden   [--worktree]                              重放黄金任务；--worktree 按工作区配置而不是主分支
  rules                                              列出解析后的拦截规则
  dashboard [--days <n>] [--port <端口>] [--no-open] 按需启动本机只读可视化界面
           [--capture-health]                        启动时显式记录一次当前配置与健康快照
  projects <list|add|rebind>                          管理本机观测项目；list --json、add <路径>、rebind <项目ID> <路径>

接入与维护
  init     [--dry-run] [--take-over] [--force]       接入或升级当前项目：先调查现状，--dry-run 只预览
  install  [--take-over] [--local] [--dry-run]      重新生成入口与钩子；--local 只刷新本机部分；--dry-run 只预览
  install  --version <v> [--dry-run]                只装指定版本，不改项目文件或刷新钩子
  install  --recover [--adopt|--abandon|--dry-run] 回滚一次中断的项目安装；--adopt 尽力回滚，--abandon 只归档不动项目，
                                                    --dry-run 只预演会回滚与会保留的项，不写任何东西
  upgrade  [--dry-run] [--force]                     升级项目到当前版本；--dry-run 只预览，--force 明确覆盖冲突的托管规则与模板
  uninstall [--purge] [--dry-run]                    解除接入；--purge 连 .harness/ 一起删
  reviewer <list|set|remove|prefer|test>              本机评审者：列出、新增或修改、删除、是否优先不同模型、实测一个；见 harness reviewer
  versions                                           列出已安装的版本
  prune    [--keep <v,...>] [--dry-run]              清理旧版本，默认只保留当前版本
  publish  [--version <v>]                           把当前代码装进版本目录
  version                                            打印版本
  key      status                                    查看证据密钥现状
  key      rotate [--yes]                            预览密钥轮换；--yes 仅由人在自己的终端执行，会作废全部已有记录

客户端与钩子入口
  githook  <pre-commit|commit-msg|reference-transaction>   由 git 钩子调用
  hook     --client <claude|codex|dsh|antigravity|generic> [--event <pre-tool-use|stop>]   由客户端钩子调用，读 stdin；stop 是收尾检查
  check    --kind <shell|write|read|search|commit> [--command <命令>] [--path <路径>] [--content <内容>] [--glob <模式>] [--on-main] [--linked-worktree] [--ignored]   手工判定一次调用；shell 用 --command，其余用 --path

人用
  escalate <open|list|show|answer|resolve|resume>     例外上报
           resolve --id <编号> --reason <技术解决说明> --evidence <证据引用>
  pitfall  add --signature <特征> --symptom <现象> --fix <做法>   记录本项目反复踩的坑；同一特征再次记录会累加命中次数
  pitfall  list [--flagged]                           列出坑位；--flagged 只列命中满 3 次、建议固化的
`;

function print(text) {
  process.stdout.write(`${text}\n`);
}

/**
 * verify、review 的前置检查：分支上有提交不符合提交信息规范时直接拒绝。
 * 这两步之后改写提交会让证据与评审作废，所以判定要放在动手之前。
 */
function messageGate({ cwd, branch, label = "验证" }) {
  let project;
  try {
    project = loadGateProject(cwd, { branch });
  } catch (error) {
    process.stderr.write(`${label}前置检查读不到项目配置: ${error.message}\n`);
    return 1;
  }
  let problems;
  let ruleError;
  try {
    problems = branchMessageProblems({ project, root: project.root, branch });
    // 与共同基线比：主分支在分叉之后清理旧字段不算任务分支改过规则。
    const root = project.root;
    const head = gitOk(root, ["rev-parse", "--verify", `${branch}^{commit}`]);
    const base = gitOk(root, ["merge-base", mainBranch(project), head]);
    ruleError = commitRuleErrorAt(root, branch, { baseRef: base });
  } catch (error) {
    process.stderr.write(`${label}前置检查失败: ${error.message}\n`);
    return 1;
  }
  if (ruleError) {
    process.stderr.write(
      `[harness] ${label}被拒绝(branch_commit_rule_invalid): 本分支里的提交信息规则不能用，合入后所有提交都会被拒绝，先修正再继续\n  ${ruleError}\n`,
    );
    return 1;
  }
  if (problems.length === 0) return 0;
  process.stderr.write(
    `[harness] ${label}被拒绝(bad_commit_message): 分支上有提交不符合提交信息规范，先改写提交信息再继续\n  ${problems.join("\n  ")}\n`,
  );
  return 1;
}

async function cmdVerify(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      head: { type: "string" },
      base: { type: "string" },
      branch: { type: "string" },
      plan: { type: "boolean", default: false },
      "no-reuse": { type: "boolean", default: false },
      check: { type: "string" },
      committed: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
  });
  const cwd = process.cwd();
  if (values.check && (values.plan || values.head)) {
    process.stderr.write("verify --check 是定向执行模式，不能与 --plan 或 --head 组合；正式计划用 verify --plan --branch <名称>\n");
    return 2;
  }
  if (values.check) {
    const record = await verifyTargeted({ cwd, checkId: values.check, branch: values.branch, committed: values.committed });
    if (values.json) print(JSON.stringify(record, null, 2));
    else {
      process.stderr.write(`定向验证结果: ${record.status}\n  source: ${record.source}\n`);
      for (const item of record.results) process.stderr.write(`  ${item.exit === 0 ? "PASS" : "FAIL"} ${item.id}${item.reason ? `: ${item.reason}` : ""}\n${item.tail ?? ""}\n`);
    }
    return record.status === "passed" ? 0 : 1;
  }
  // 分支解析不到时给候选，而不是把 git 的 fatal 原文抛出去：常见原因是把验收清单文件名当成了分支名。
  if (values.branch) {
    const problem = missingBranchProblem(cwd, values.branch);
    if (problem) {
      process.stderr.write(`${problem}\n`);
      return 1;
    }
  }
  if (values.plan) return cmdVerifyPlan({ cwd, branch: values.branch ?? values.head ?? "HEAD", base: values.base, json: values.json });
  // 提交信息不合规时，验证出来的证据也随之作废：先拒绝，不白跑检查。
  if (values.branch) {
    const blocked = messageGate({ cwd, branch: values.branch });
    if (blocked) return blocked;
  }
  const head = values.branch ?? values.head ?? "HEAD";
  // 证据按“被验证的提交”索引，不按分支名（名字里可能有 /，且分支会移动）。
  const recordKey = values.branch ? git(repoRoot(cwd), ["rev-parse", "--verify", `${values.branch}^{commit}`]).stdout.trim() : undefined;
  let outcome;
  try {
    outcome = await verify({ cwd, head, base: values.base, reuse: !values["no-reuse"], recordKey, gateBranch: values.branch ?? values.head });
  } catch (error) {
    if (!error.code?.startsWith("branch_name_")) throw error;
    process.stderr.write(`验证被拒绝(${error.code}): ${error.message}\n`);
    return 1;
  }
  if (values.json) print(JSON.stringify(outcome.record, null, 2));
  const lines = [`验证结果: ${outcome.status}`];
  for (const item of outcome.results) {
    const label = item.outcome === "not_run" ? "NOT_RUN" : item.outcome === "blocked" ? "BLOCKED" : item.skipped ? "SKIP" : item.exit === 0 ? "PASS" : "FAIL";
    lines.push(`  ${label} ${item.id}${item.reasonCode && item.reasonCode !== "passed" ? ` [${item.reasonCode}]` : ""}${item.reused ? " (复用)" : ""}${item.observed ? "（观察模式，不拦截）" : ""}`);
  }
  for (const item of outcome.attested ?? []) lines.push(`  ATTESTED ${item.id}: ${redact(item.command)}（报告 ${item.report.sha256.slice(0, 12)}）`);
  for (const item of outcome.notExecuted) lines.push(`  NOT_EXECUTED ${item.id}: ${item.reason}`);
  for (const item of outcome.postMerge ?? []) lines.push(`  POST_MERGE ${item.id}: ${item.howToVerify}`);
  for (const item of outcome.advisory ?? []) lines.push(`  ADVISORY ${item.id}: ${item.hint}`);
  if (values.branch) lines.push(...riskLines(cwd, values.branch));
  process.stderr.write(`${lines.join("\n")}\n`);
  for (const item of outcome.results.filter((entry) => entry.exit !== 0 && !entry.skipped)) {
    process.stderr.write(`\n--- ${item.id} ${item.configError ? "配置错误" : "失败输出(末尾)"} ---\n${item.tail ?? ""}\n`);
  }
  return outcome.status === "passed" ? 0 : 1;
}

function cmdAttest(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      branch: { type: "string" },
      check: { type: "string" },
      command: { type: "string" },
      report: { type: "string" },
      note: { type: "string" },
      at: { type: "string" },
    },
  });
  try {
    const record = attestCheck({ cwd: process.cwd(), branch: values.branch, checkId: values.check, command: values.command, report: values.report, note: values.note, at: values.at });
    print(`已登记 ${record.branch} 的 ${record.phase} 外部证据 ${record.checkId}（检查范围 ${record.scope.slice(0, 12)}，报告 ${record.report.sha256.slice(0, 12)}）${record.phase === "post-merge" ? `，关闭 ${record.closedObligations} 条合并后验收义务` : ""}`);
    return 0;
  } catch (error) {
    process.stderr.write(`外部证据登记失败: ${error.message}\n`);
    return 1;
  }
}

function riskLines(cwd, branch) {
  try {
    const project = loadGateProject(cwd, { branch });
    const root = project.root;
    const head = resolveCommit(root, branch);
    const base = mergeBase(root, resolveCommit(root, mainBranch(project)), head);
    return riskHints({ root, project, base, head, branch }).map((line) => `  ${line}`);
  } catch {
    return [];
  }
}

/** 分支解析不到时的说明：列出本地候选分支，避免把 git 的 fatal 原文直接抛给用户。 */
function missingBranchProblem(cwd, branch) {
  try {
    const root = repoRoot(cwd);
    if (refExists(root, branch)) return null;
    // 把「/」写成「-」是最常见的笔误（验收清单文件名就是这么生成的），按归一化后的名字比对。
    const norm = (name) => name.replace(/[^0-9A-Za-z._-]+/g, "-");
    const candidates = gitOk(root, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])
      .split("\n")
      .filter(Boolean)
      .filter((name) => norm(name) === norm(branch) || name.includes(branch) || branch.includes(name))
      .slice(0, 5);
    const hint = candidates.length > 0 ? `\n可能是想传这些分支之一: ${candidates.join("、")}` : "";
    return `分支不存在: ${branch}。先确认分支已创建（git worktree add -b <分支> ... 或 git switch -c <分支>），分支名不要用验收清单文件名${hint}`;
  } catch {
    return null;
  }
}

/** 只算不改：列出这次会选中哪些检查、哪些记为未执行，不执行也不写证据。 */
function cmdVerifyPlan({ cwd, branch, base, json }) {
  const project = loadGateProject(cwd, { branch });
  const root = project.root;
  const mainRef = base ?? mainBranch(project);
  const head = resolveCommit(root, branch);
  const baseCommit = resolveCommit(root, mainRef);
  const baseOfHead = mergeBase(root, baseCommit, head);
  const changed = changedPaths(root, baseOfHead, head);
  // 已删除的路径不能交给选择器；其余以当前工作区估算（在该分支的 Worktree 里运行时与真实验证一致）。
  const deleted = new Set(
    gitOk(root, ["diff", "--name-only", "--diff-filter=D", "--no-renames", baseOfHead, head]).split("\n").filter(Boolean),
  );
  const { plan, notExecuted, postMerge, advisory, docOnly, invalid, uncovered, requiredUncovered } = planChecks({
    project,
    cwd: root,
    changed,
    exists: (path) => !deleted.has(path) && existsSync(join(root, path)),
  });
  const acceptanceText = showBlob(root, head, acceptancePath(project, branch)) ?? showBlob(root, baseOfHead, acceptancePath(project, branch));
  for (const phase of ["pre-merge", "post-merge"]) {
    for (const item of requiredEvidencePlanProblems({ project, root, branch, at: head, acceptanceText, changed, phase })) {
      invalid.push({ ...item, fix: item.howToVerify });
    }
  }
  const acceptanceProblem = postMergeAcceptanceProblem({ root, project, branch, head, base: baseCommit, postMerge });
  if (acceptanceProblem) invalid.push(acceptanceProblem);
  invalid.push(...testEvidenceProblems(project.verify));
  // 测试证据在验证里复算，这里只说明这次会不会涉及；没有改到它管的文件时验证里也不产生这一项。
  const testEvidence = testEvidenceChecks(project.verify).flatMap((item) => {
    const scope = testEvidenceScope(item, changed, (path) => !deleted.has(path) && existsSync(join(root, path)));
    return scope.length === 0 ? [] : [{ id: item.id, cmd: item.cmd, cwd: item.cwd, mode: item.config.mode ?? "enforce", files: scope }];
  });
  // 有写错的检查时这份计划验证不会通过，非零退出让调用方察觉。
  const status = invalid.length > 0 || requiredUncovered.length > 0 ? 1 : 0;
  if (json) {
    print(JSON.stringify({ base: mainRef, head, changed, docOnly, plan, testEvidence, notExecuted, postMerge, advisory, invalid, uncovered, requiredUncovered }, null, 2));
    return status;
  }
  print(`相对 ${mainRef} 变更 ${changed.length} 个文件${docOnly ? "（仅文档）" : ""}`);
  for (const item of invalid) print(`  ERR  ${item.id}${item.code ? ` [${item.code}]` : ""}  ${item.reason}；${item.fix}`);
  for (const item of plan) print(`  RUN  ${item.id}  ${item.cmd.join(" ")}${item.cwd && item.cwd !== "." ? `  (cwd ${item.cwd})` : ""}`);
  for (const item of testEvidence) {
    const scope = item.id.endsWith("tdd-red") ? `${item.files.length} 个实现文件` : `${item.files.length} 个文件的改动行`;
    print(`  RUN  ${item.id}  ${item.cmd.join(" ")}  (${item.mode}，${scope}，验证里复算)`);
  }
  for (const item of notExecuted) print(`  TODO ${item.id}  ${item.reason}；成功后用 harness attest 登记`);
  for (const item of postMerge) print(`  POST_MERGE ${item.id}  ${item.howToVerify}`);
  if (requiredUncovered.length > 0) print(`  ERR  required-paths  ${requiredUncovered.length} 个必验路径没有自动检查覆盖: ${requiredUncovered.slice(0, 10).join(", ")}`);
  else if (uncovered.length > 0) print(`  WARN uncovered  ${uncovered.length} 个改动路径没有任何检查覆盖: ${uncovered.slice(0, 10).join(", ")}`);
  for (const item of advisory) print(`  HINT ${item.id}  ${item.hint}`);
  for (const line of riskHints({ root, project, base: baseOfHead, head, branch })) print(`  ${line}`);
  return status;
}

// 独立评审用哪个客户端、模型是各机器自己的事，不进项目配置；接入时告诉用户现状和改法。
function printReviewerHint() {
  try {
    const local = loadLocalReviewers();
    if (local) {
      print(`评审者: 本机文件 ${local.file} 里配了 ${local.reviewers.length} 个：${describePlan(planReviewers({}, { local }))}`);
      print("  调整用 harness reviewer list、set、remove；改动只在本机生效，不需要提交。");
      return;
    }
    const note = projectReviewerNote(projectReviewConfig(process.cwd()));
    print(`评审者: 本机还没有 ${reviewersFile()}，${note.known ? `评审按项目配置里的旧字段（没写的取缺省值）运行: ${note.text}` : note.text}。`);
  } catch (error) {
    print(`评审者: ${error.message}`);
  }
  print("  要指定模型、推理强度或第三方端点（key 只存在本机）:");
  print("    harness reviewer set <名称> --client claude --model <模型> [--base-url <地址> --api-key-stdin] [--effort high]");
  print("  评审用与日常任务不同的模型，更不容易和实现一起漏掉同样的问题；默认会把与当前会话同模型的评审者排到后面。");
}

async function cmdReview(argv) {
  // 子命令形式：harness review waive --branch <名称> [--yes]
  if (argv[0] === "waive") return cmdReviewWaive(argv.slice(1));
  const { values } = parseArgs({ args: argv, options: { branch: { type: "string" }, json: { type: "boolean", default: false }, exploratory: { type: "boolean", default: false }, fresh: { type: "boolean", default: false } } });
  if (!values.branch) {
    process.stderr.write("用法: harness review --branch <名称> [--fresh]\n");
    return 2;
  }
  // 评审花钱也花时间，提交信息不合规时先拒绝，改写提交后重来。
  const blocked = messageGate({ cwd: process.cwd(), branch: values.branch, label: "评审" });
  if (blocked) return blocked;
  try {
    const record = await reviewBranch({ cwd: process.cwd(), branch: values.branch, exploratory: values.exploratory, fresh: values.fresh });
    if (values.json) {
      print(JSON.stringify(record, null, 2));
      return record.verdict === "approve" ? 0 : 1;
    }
    const lines = [
      `评审结论: ${record.verdict}`,
      `  结果类型: ${record.outcome === "exploratory" ? "探索性评审，不是正式交付证据" : "正式评审"}`,
      ...(record.rejectionReasons?.length ? [`  拒绝原因: ${record.rejectionReasons.join(", ")}`] : []),
      `  需求符合度: ${record.requirementFit?.rating} - ${record.requirementFit?.evidence ?? ""}`,
      `  工程质量: ${record.engineeringQuality?.rating} - ${record.engineeringQuality?.evidence ?? ""}`,
      `  验收清单来源: ${record.acceptanceSource ?? "无"}`,
      `  评审后端: ${record.backend ?? "未知"}`,
      ...reviewerLines(record),
    ];
    for (const item of record.findings) {
      lines.push(`  [${item.severity}] ${item.file}${item.line ? `:${item.line}` : ""} ${item.summary}`);
      lines.push(`      场景: ${item.scenario}`);
    }
    process.stderr.write(`${lines.join("\n")}\n`);
    return record.verdict === "approve" ? 0 : 1;
  } catch (error) {
    if (values.json && error.preflight) {
      print(JSON.stringify({ outcome: "preflight_blocked", code: error.code, problems: error.problems ?? [] }, null, 2));
    } else {
      const prefix = error.preflight ? `评审预检拒绝(${error.code})，未调用评审者` : error.code === "branch_name_rule_invalid" ? `评审被拒绝(${error.code})` : "评审失败";
      process.stderr.write(`${prefix}: ${error.message}\n`);
    }
    return 1;
  }
}

// 方案评审是建议性的：评审者不可用或结果不可信时只说明原因，不影响分支，也不阻塞方案交付。
async function cmdReviewPlan(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      branch: { type: "string" },
      all: { type: "boolean", default: false },
      "timeout-seconds": { type: "string" },
      "attempt-timeout-seconds": { type: "string" },
      "max-queries": { type: "string" },
    },
  });
  if (!values.branch) {
    process.stderr.write("用法: harness review-plan --branch <名称> [--all] [--timeout-seconds <秒>] [--attempt-timeout-seconds <秒>] [--max-queries <次>]\n");
    return 2;
  }
  for (const flag of ["timeout-seconds", "attempt-timeout-seconds"]) {
    const value = values[flag];
    if (value !== undefined && (!/^[1-9]\d*$/.test(value) || Number(value) > 3600)) {
      process.stderr.write(`--${flag} 必须是 1 到 3600 的整数秒\n`);
      return 2;
    }
  }
  if (values["max-queries"] !== undefined && (!/^[1-9]\d*$/.test(values["max-queries"]) || Number(values["max-queries"]) > 100)) {
    process.stderr.write("--max-queries 必须是 1 到 100 的整数\n");
    return 2;
  }
  const controller = new AbortController();
  const cancel = (signal) => controller.abort(
    Object.assign(new Error(`方案评审已取消（${signal}）`), { exitCode: signal === "SIGINT" ? 130 : 143 }),
  );
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    const { text } = await reviewPlan({
      cwd: process.cwd(),
      branch: values.branch,
      all: values.all,
      timeoutSeconds: values["timeout-seconds"] && Number(values["timeout-seconds"]),
      attemptTimeoutSeconds: values["attempt-timeout-seconds"] && Number(values["attempt-timeout-seconds"]),
      maxQueries: values["max-queries"] && Number(values["max-queries"]),
      signal: controller.signal,
      log: (line) => process.stderr.write(`${line}\n`),
    });
    process.stderr.write(`${text}\n`);
    return 0;
  } catch (error) {
    if (controller.signal.aborted) {
      process.stderr.write(`${controller.signal.reason.message}\n`);
      return controller.signal.reason.exitCode;
    }
    process.stderr.write(`方案评审失败: ${error.message}\n`);
    return 1;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}

/** sync 之后列出被平台以 squash 或 rebase 合入的本地分支，提示它们已按内容识别为已合入。 */
function printRewrittenLandings(cwd) {
  try {
    const project = loadGateProject(cwd, {});
    const names = rewrittenLandings(project.root, mainBranch(project));
    if (names.length > 0) process.stderr.write(`\n按内容识别为平台以 squash 或 rebase 合入的分支: ${names.join("、")}\n`);
  } catch {
    // 只是提示，读不到不影响同步的结果。
  }
}

/** 合入后列出到期而未登记的合并后验收；没有义务或读不出配置时什么都不输出。 */
function printPostMergeTodo(cwd) {
  try {
    const { open, stale } = openPostMergeObligations({ cwd });
    if (open.length > 0) process.stderr.write(`\n合并后验收待完成:\n${formatObligations(open).map((line) => `  ${line}`).join("\n")}\n`);
    if (stale.length > 0) process.stderr.write(`\n合并后验收建议复核（不阻塞）:\n${formatStaleObligations(stale).map((line) => `  ${line}`).join("\n")}\n`);
  } catch {
    // 只是提示，读不到不影响合并或同步的结果。
  }
}

/** 本地主分支已经更新、后续步骤失败的错误码，退出码 3 提醒不要当成“没合并”重来。 */
const MERGED_THEN_FAILED = new Map([
  ["post_merge_failed", "合并后步骤失败，请核对本地主分支及后续验收"],
  ["push_rejected", "远端拒绝推送，请核对远端状态"],
  ["push_failed", "推送失败，请核对远端状态"],
  ["push_skipped", "已跳过推送，请核对本地与远端主分支"],
]);

async function cmdMerge(argv) {
  const { values } = parseArgs({
    args: argv,
    options: { branch: { type: "string" }, "dry-run": { type: "boolean", default: false } },
  });
  const cwd = process.cwd();
  // 自动清理可能移除任务 Worktree，提前保留主 Worktree 作为合并后提示与通知的定位点。
  let mainRoot = cwd;
  try {
    mainRoot = mainWorktreeRoot(cwd);
  } catch {
    // 定位不成功时由 mergeTask 按原流程报告问题。
  }
  try {
    const result = await mergeTask({ cwd, branch: values.branch, dryRun: values["dry-run"] });
    print(JSON.stringify(result, null, 2));
    if (result.followUps?.length > 0) {
      process.stderr.write(`\n合并完成，还需要在客户端做:\n${result.followUps.map((note) => `  - ${note}`).join("\n")}\n`);
    }
    if (!result.dryRun) {
      printPostMergeTodo(mainRoot);
      const pushed = result.push?.pushed ? `，已推送 ${result.push.remote}` : "";
      await notifyBestEffort({
        cwd: mainRoot,
        kind: "delivered",
        branch: values.branch,
        items: [`已合入本地 ${result.mainRef}（${result.newHead.slice(0, 10)}）${pushed}`],
      });
    }
    return 0;
  } catch (error) {
    if (error instanceof MergeError) {
      process.stderr.write(`合并被拒绝(${error.code}): ${error.message}\n`);
      if (MERGED_THEN_FAILED.has(error.code)) {
        await notifyBestEffort({
          cwd: mainRoot,
          kind: "failed",
          branch: values.branch,
          items: [`本地已合并，${MERGED_THEN_FAILED.get(error.code)}（${error.code}）`],
        });
      }
      return MERGED_THEN_FAILED.has(error.code) ? 3 : 1;
    }
    throw error;
  }
}

const DELIVERY_EXIT = { post_merge_failed: 3 };

async function cmdSubmit(argv) {
  const { values } = parseArgs({ args: argv, options: { branch: { type: "string" } } });
  if (!values.branch) {
    process.stderr.write("用法: harness submit --branch <名称>\n");
    return 2;
  }
  try {
    const result = await submitTask({ cwd: process.cwd(), branch: values.branch, log: (line) => process.stderr.write(`${line}\n`) });
    print(result.url);
    print(JSON.stringify(result, null, 2));
    if (result.followUps?.length > 0) {
      process.stderr.write(`\n提交完成，还需要在客户端做:\n${result.followUps.map((note) => `  - ${note}`).join("\n")}\n`);
    }
    if (result.readyTransition) {
      await notifyBestEffort({
        cwd: process.cwd(),
        kind: "delivered",
        branch: result.branch,
        items: [`PR/MR 已就绪${result.url ? `：${result.url}` : ""}，等待平台合并`],
      });
    }
    return 0;
  } catch (error) {
    if (error.code) {
      process.stderr.write(`提交被拒绝(${error.code}): ${error.message}\n`);
      return DELIVERY_EXIT[error.code] ?? 1;
    }
    throw error;
  }
}

async function cmdSync(argv) {
  const { values } = parseArgs({ args: argv, options: { remote: { type: "string" } } });
  try {
    const result = await syncTask({ cwd: process.cwd(), remote: values.remote ?? null, log: (line) => process.stderr.write(`${line}\n`) });
    print(JSON.stringify(result, null, 2));
    if (result.followUps?.length > 0) {
      process.stderr.write(`\n同步完成，还需要在客户端做:\n${result.followUps.map((note) => `  - ${note}`).join("\n")}\n`);
    }
    printRewrittenLandings(process.cwd());
    printPostMergeTodo(process.cwd());
    return 0;
  } catch (error) {
    if (error.code) {
      process.stderr.write(`同步被拒绝(${error.code}): ${error.message}\n`);
      return DELIVERY_EXIT[error.code] ?? 1;
    }
    throw error;
  }
}

async function cmdReviewWaive(argv) {
  const { values } = parseArgs({
    args: argv,
    options: { branch: { type: "string" }, yes: { type: "boolean", default: false }, note: { type: "string" } },
  });
  if (!values.branch) {
    process.stderr.write("用法: harness review waive --branch <名称> [--yes] [--note 说明]\n");
    return 2;
  }
  const branch = values.branch;
  if (!values.yes) {
    try {
      const { branchCommit, stall, sinceLastReview } = reviewWaiver({ cwd: process.cwd(), branch });
      print(`分支: ${branch}`);
      print(`提交: ${branchCommit}`);
      print(`连续评审未通过: ${stall.count} 轮（阈值 ${stall.threshold} 轮，或同一提交被拒 ${SAME_COMMIT_REJECT_LIMIT} 次；当前提交已被拒 ${stall.sameCommit} 次）`);
      if (sinceLastReview) {
        const kinds = `代码 ${sinceLastReview.codeFiles} 个、文档 ${sinceLastReview.docFiles} 个`;
        print(
          sinceLastReview.commits > 0
            ? `最近正式评审: ${sinceLastReview.reviewedCommit.slice(0, 10)}；其后新增 ${sinceLastReview.commits} 个提交、${sinceLastReview.files} 个文件（${kinds}），这些内容未经正式评审`
            : `最近正式评审: ${sinceLastReview.reviewedCommit.slice(0, 10)}（就是当前提交）`,
        );
      }
      print("豁免后本次交付不再要求独立评审通过；证据、门禁确认与其他门禁照常生效，记录写进账本供事后审计。");
      print(`\n以上为只读摘要。Agent 只展示摘要，对话同意不能代替人工豁免。\n${humanExecutes(`harness review waive --branch ${branch} --yes`)}`);
      return 0;
    } catch (error) {
      process.stderr.write(`不能豁免: ${error.message}\n`);
      return 1;
    }
  }
  try {
    const { record } = approveReviewWaiver({ cwd: process.cwd(), branch, note: values.note ?? "" });
    print(`已豁免分支 ${branch} 在提交 ${record.branchCommit.slice(0, 12)} 上的独立评审（连续 ${record.rejectedRounds} 轮未通过，豁免人 ${record.by}）。`);
    print(`接下来由 Agent 直接运行 harness merge --branch ${branch}；主分支之后若改了本分支也改过的文件，豁免会失效并要求人重新确认。`);
    return 0;
  } catch (error) {
    process.stderr.write(`豁免失败: ${error.message}\n`);
    return 1;
  }
}

async function cmdConfirm(argv) {
  const { values } = parseArgs({
    args: argv,
    options: { branch: { type: "string" }, yes: { type: "boolean", default: false }, note: { type: "string" } },
  });
  if (!values.branch) {
    process.stderr.write("用法: harness confirm --branch <名称> [--yes] [--note 说明]\n");
    return 2;
  }
  if (!values.yes) {
    print(formatSummary(confirmSummary({ cwd: process.cwd(), branch: values.branch })));
    print(`\n以上为只读摘要。Agent 只展示摘要，对话同意不能代替人工确认。\n${humanExecutes(`harness confirm --branch ${values.branch} --yes`)}`);
    return 0;
  }
  const { summary } = approveConfirm({ cwd: process.cwd(), branch: values.branch, note: values.note ?? "" });
  print(`已确认门禁内容 ${summary.subjects.gate.key.slice(0, 17)}，涉及门禁文件 ${summary.gateTouched.length} 个${summary.risk.confirm.length > 0 ? `；风险确认绑定 ${summary.subjects.risk.hits.length} 个敏感路径` : ""}。`);
  return 0;
}

function cmdApprove(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      branch: { type: "string" },
      yes: { type: "boolean", default: false },
      note: { type: "string" },
      stages: { type: "string" },
      "from-stages": { type: "string" },
      stage: { type: "string" },
      "confirm-contract": { type: "string" },
    },
  });
  const usage = "用法: harness approve --branch <名称> [--yes --note <用户同意实施的原话> [--stages <阶段文件> [--stage <阶段>]]]\n" +
    "      harness approve --branch <名称> --yes --from-stages <阶段文件> --stage <阶段>\n" +
    "      harness approve --branch <名称> --yes --note <用户针对差异的新确认> --confirm-contract <新hash> [--stages <阶段文件>]\n";
  if (!values.branch || (values.stages && values["from-stages"]) || (values.stage && !values.stages && !values["from-stages"])) {
    process.stderr.write(usage);
    return 2;
  }
  if (!values.yes) {
    if (values["from-stages"]) {
      print(formatPlanSummary(planSummary({ cwd: process.cwd(), branch: values.branch })));
      const command = `harness approve --branch ${values.branch} --yes --from-stages ${values["from-stages"]} --stage ${values.stage ?? "<阶段>"}`;
      print(`\n以上为只读摘要。已有有效方案级授权且阶段材料未变时，${agentContinues(command)}，无需用户再次授权；授权或阶段材料失效时停下，由用户重新授权。`);
      return 0;
    }
    const preflight = planApprovalPreflight({ cwd: process.cwd(), branch: values.branch, stages: values.stages ?? null, stage: values.stage ?? null });
    print(formatPlanSummary(preflight.summary));
    if (preflight.missingContract) {
      print(`\n以上为只读摘要。还不能记录授权：${MISSING_CONTRACT}。`);
      return 0;
    }
    if (preflight.evidenceProblems.length > 0) {
      const lines = preflight.evidenceProblems.map((item) => `  ${item.id}: ${item.reason}`);
      print(`\n以上为只读摘要。还不能记录授权：核心契约或验收清单里的必需证据声明不可执行——\n${lines.join("\n")}\n按 verify.json 的 extended 检查 ID 改正并提交后再记录授权；提交后再改契约要由人重新确认。`);
      return 0;
    }
    if (preflight.requiresHumanConfirmation) {
      print(`\n以上为只读摘要。${humanExecutes(preflight.confirmationCommand)}。`);
      return 0;
    }
    const stageSuffix = values.stage ? ` --stage ${values.stage}` : "";
    const command = `harness approve --branch ${values.branch} --yes --note "<用户原话>"${values.stages ? ` --stages ${values.stages}${stageSuffix}` : ""}`;
    print(`\n以上为只读摘要。${agentAfterConsent(values.stages ? "明确同意授权覆盖全部阶段" : "明确同意实施该方案", command)}，用户无需执行命令；未获得用户授权时停下等待。`);
    print("授权后材料发生变化时先重新预览，需要人工重新确认时会给出带当前 hash 的 --confirm-contract 命令。");
    return 0;
  }
  const outcome = approvePlan({
    cwd: process.cwd(),
    branch: values.branch,
    note: values.note ?? "",
    stages: values.stages ?? null,
    fromStages: values["from-stages"] ?? null,
    stage: values.stage ?? null,
    confirmContract: values["confirm-contract"] ?? null,
  });
  if (outcome.derived) {
    print(`已按方案 ${outcome.derived.file} 的授权记录 ${values.branch} 的阶段 ${outcome.derived.stage} 授权（依据：${outcome.record.note}；验收清单 ${outcome.summary.acceptancePath}）。`);
    return 0;
  }
  const stagesText = outcome.stages ? `，并记录方案 ${values.stages} 全部 ${outcome.stages.total} 个阶段的授权，本分支对应阶段 ${outcome.stages.stage}` : "";
  print(`已记录 ${values.branch} 的实施授权（依据：${outcome.record.note}；验收清单 ${outcome.summary.acceptancePath}，方案文件 ${outcome.summary.planFiles.length} 个）${stagesText}。`);
  for (const hint of outcome.stages?.hints ?? []) process.stderr.write(`注意：${hint}\n`);
  return 0;
}

function cmdProjects(argv) {
  const [action, ...rest] = argv;
  if (action === "list") {
    const { values } = parseArgs({ args: rest, options: { json: { type: "boolean", default: false } } });
    const projects = listProjects();
    if (values.json) print(JSON.stringify({ schemaVersion: 1, projects }, null, 2));
    else if (projects.length === 0) print("还没有登记项目。运行 harness projects add <路径> 登记已有仓库。");
    else for (const project of projects) print(`${project.displayName}  ${project.status}  ${project.mainWorktree}  ${project.projectId}`);
    return 0;
  }
  if (action === "add") {
    const [path, ...extra] = rest;
    if (!path || extra.length > 0) {
      process.stderr.write("用法: harness projects add <路径>\n");
      return 2;
    }
    const result = registerProject(path, { version: packageVersion() });
    print(`${result.added ? "已登记" : "已存在，已刷新"} ${result.project.displayName}（${result.project.projectId}）`);
    return 0;
  }
  if (action === "rebind") {
    const [projectId, path, ...extra] = rest;
    if (!projectId || !path || extra.length > 0) {
      process.stderr.write("用法: harness projects rebind <项目ID> <新路径>\n");
      return 2;
    }
    const project = rebindProject(projectId, path);
    print(`已重新绑定 ${project.displayName}（${project.projectId}）到 ${project.commonDir}`);
    return 0;
  }
  process.stderr.write("用法: harness projects list [--json]\n       harness projects add <路径>\n       harness projects rebind <项目ID> <新路径>\n");
  return 2;
}

async function cmdWorktree(argv) {
  const [action, ...rest] = argv;
  if (action !== "clean") {
    process.stderr.write("用法: harness worktree clean [--yes] [--with-local-files]\n");
    return 2;
  }
  const { values } = parseArgs({
    args: rest,
    options: { yes: { type: "boolean", default: false }, "with-local-files": { type: "boolean", default: false } },
  });
  // 进度写到 stderr，结果写到 stdout：重定向结果时照样能看到进度。
  const options = { cwd: process.cwd(), withLocalFiles: values["with-local-files"], log: (line) => process.stderr.write(`${line}\n`) };
  if (!values.yes) {
    print(formatCleanPlan(planCleanup(options)));
    return 0;
  }
  const outcome = await cleanWorktrees(options);
  print(formatCleanResult(outcome));
  return outcome.interrupted ? 130 : 0;
}

function cmdGithook(argv) {
  const [name] = argv;
  const cwd = process.cwd();
  const root = repoRoot(cwd);
  const project = loadGuardProject(cwd);
  // 没接入 harness 的仓库（或钩子残留）直接放行，不能挡住正常的 git 操作。
  if (!project) return 0;
  const resolved = resolvePolicy(project.policy);

  if (name === "pre-commit") {
    const result = checkStaged({ root, resolved, config: project.config });
    if (result.decision === "deny") {
      process.stderr.write(`${formatDenialText(result)}\n`);
      return 1;
    }
    return 0;
  }
  if (name === "commit-msg") {
    const messageFile = argv[1];
    if (!messageFile) {
      process.stderr.write("[harness] commit-msg 钩子缺少提交信息文件参数\n");
      return 1;
    }
    const result = checkCommitMessage({ root, resolved, config: project.config, messageFile });
    if (result.decision === "deny") {
      process.stderr.write(`${formatDenialText(result)}\n`);
      return 1;
    }
    return 0;
  }
  if (name === "reference-transaction") {
    const input = readFileSync(0, "utf8");
    const getRef = (ref) => {
      const out = git(root, ["rev-parse", "--verify", "--quiet", ref]);
      return out.status === 0 ? out.stdout.trim() : null;
    };
    const result = guardReference({ input, token: process.env.HARNESS_MERGE_TOKEN ?? "", cwd: root, getRef });
    if (result.decision === "deny") {
      process.stderr.write(`${result.reason}\n${mainWriteHint(project)}\n`);
      return 1;
    }
    return 0;
  }
  process.stderr.write(`未知的 git 钩子: ${name}\n`);
  return 2;
}

/** 主分支保护拒绝时的正确做法，按项目的交付方式给出；配置读不出时按默认的本地交付提示。 */
function mainWriteHint(project) {
  let settings;
  try {
    settings = deliverySettings(project.config);
  } catch {
    settings = deliverySettings(undefined);
  }
  if (settings.mode === "remote") {
    return [
      `本项目是远程交付（${settings.provider}，远程 ${settings.remote}）：本地主分支不合并，只由 harness sync 从平台主分支快进。`,
      "正确做法: 在任务分支提交后运行 harness submit --branch <任务分支> 创建或更新 PR/MR，平台合入后运行 harness sync。",
    ].join("\n");
  }
  return [
    "本地主分支只允许由 harness merge 更新，它会先核对证据与评审；从远程主分支快进用 harness sync。",
    "正确做法: 在任务分支提交后运行 harness merge --branch <任务分支>。",
  ].join("\n");
}

/** 接管钩子目录时 core.hooksPath 的处理结果，state 取值见 ensureHooksPath。 */
function formatHooksPath({ state, target, current, previous }) {
  switch (state) {
    case "ok":
      return `core.hooksPath 已指向 ${target}`;
    case "switched":
      return `core.hooksPath 已从 ${previous ?? "(未设置)"} 改为 ${target}，所有 Worktree 执行这一份钩子`;
    case "pending":
      return `主 Worktree 里还没有生成的钩子，core.hooksPath 保持 ${current ?? "(未设置)"}；合入主分支后 harness merge 自动切换到 ${target}`;
    default:
      return `已写入公共配置，但 core.hooksPath 仍是 ${current}，可能被 Worktree 级配置覆盖，检查 config.worktree 后运行 harness install --local`;
  }
}

function formatDenialText(result) {
  return [`[harness] 已拦截: ${result.reason}`, result.detail ? `对象: ${result.detail}` : "", result.fix ? `正确做法: ${result.fix}` : "", `规则: ${result.rule}`]
    .filter(Boolean)
    .join("\n");
}

async function cmdHook(argv) {
  const { values } = parseArgs({ args: argv, options: { client: { type: "string" }, event: { type: "string", default: "pre-tool-use" } } });
  const adapter = ADAPTERS[values.client];
  if (!adapter) {
    process.stderr.write(`未知客户端: ${values.client ?? "(缺失)"}\n`);
    return 2;
  }
  if (values.event === "stop" && !adapter.supportsStop && adapter.validate) {
    process.stderr.write("generic 客户端只支持 pre-tool-use，不支持收尾检查\n");
    return 2;
  }
  if (values.event === "stop") return await cmdStopHook(adapter);
  if (values.event !== "pre-tool-use") {
    process.stderr.write(`未知钩子事件: ${values.event}，可选 pre-tool-use 或 stop\n`);
    return 2;
  }
  const fail = (text) => {
    const rendered = adapter.formatError?.(text);
    if (rendered?.stdout) process.stdout.write(rendered.stdout);
    if (rendered?.stderr) process.stderr.write(rendered.stderr);
    if (!rendered) process.stderr.write(`[harness] ${text}\n`);
    return rendered?.exitCode ?? 2;
  };
  let payload;
  try {
    payload = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return fail("钩子输入不是有效 JSON，按失败处理");
  }
  const invalid = adapter.validate?.(payload);
  if (invalid) return fail(`${adapter.name} 载荷不合约定，按失败处理: ${invalid}`);
  const outcome = guard({ adapter, payload });
  if (outcome.decision === "error") return fail(`门禁无法加载项目配置: ${outcome.message}`);
  if (outcome.decision === "deny") {
    const rendered = renderDenial(outcome);
    if (rendered.stdout) process.stdout.write(rendered.stdout);
    process.stderr.write(rendered.stderr);
    return rendered.exitCode;
  }
  // 提问要等用户回答，回合不会结束，Stop 钩子不会触发；通知挂在放行之后，识别不出来或出错都不影响放行。
  const { cwd, session } = hookContext(adapter, payload);
  await notifyQuestion({ adapter, payload, cwd, session });
  const allowed = adapter.formatAllow?.();
  if (allowed?.stdout) process.stdout.write(allowed.stdout);
  return allowed?.exitCode ?? 0;
}

/**
 * Claude Code 与 Codex 的 Stop 事件输出 decision 为 block；Antigravity 由适配器转成 continue，并要求显式放行结果。
 * 收尾检查出错时放行并提示，不能因为门禁自己的问题把会话困住。
 */
async function cmdStopHook(adapter) {
  const write = (output) => {
    const formatted = adapter.formatStop ? adapter.formatStop(output) : output;
    if (formatted) process.stdout.write(`${JSON.stringify(formatted)}\n`);
  };
  const notice = (text) => write({ systemMessage: `[harness] ${text}` });
  let payload;
  try {
    payload = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    notice("收尾检查的输入不是有效 JSON，本次放行");
    return 0;
  }
  try {
    if (adapter.skipStop?.(payload)) {
      write(null);
      return 0;
    }
    const { cwd, session } = hookContext(adapter, payload);
    const outcome = stopCheck({ cwd, client: adapter.name, session });
    await afterStop(outcome, { cwd, client: adapter.name, session });
    if (outcome.decision === "block") write({ decision: "block", reason: outcome.reason });
    else if (outcome.notice) notice(outcome.notice);
    else if (adapter.formatStop) write(null);
  } catch (error) {
    notice(`收尾检查出错，本次放行: ${error.message}`);
  }
  return 0;
}

function cmdCheck(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      kind: { type: "string" },
      command: { type: "string" },
      path: { type: "string" },
      content: { type: "string" },
      glob: { type: "string" },
      "on-main": { type: "boolean", default: false },
      "linked-worktree": { type: "boolean", default: false },
      ignored: { type: "boolean", default: false },
    },
  });
  const adapter = {
    name: "check",
    normalize: () => ({
      call:
        values.kind === "shell"
          ? { kind: "shell", command: values.command ?? "" }
          : { kind: values.kind, path: values.path, content: values.content, glob: values.glob },
      tool: `check:${values.kind}`,
    }),
  };
  // 没有给出显式位置时按当前目录的真实落点判定：与实时拦截走同一条路径，
  // 否则 --on-main 这类开关与真实分支、Worktree、方案状态不一致，自查结论会和钩子相反。
  const explicit = values["on-main"] || values["linked-worktree"] || values.ignored;
  const payload = {
    context: explicit ? { onMainBranch: values["on-main"], linkedWorktree: values["linked-worktree"], ignored: values.ignored } : {},
  };
  const { decision, result, message } = judgeCall({ adapter, payload });
  if (decision === "error") {
    process.stderr.write(`${message}\n`);
    return 2;
  }
  if (decision === "deny") {
    process.stderr.write(`${formatDenialText(result)}\n`);
    return 1;
  }
  print("allow");
  return 0;
}

function cmdEscalate(argv) {
  const [action, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: { file: { type: "string" }, id: { type: "string" }, status: { type: "string" }, choice: { type: "string" }, note: { type: "string" }, reason: { type: "string" }, evidence: { type: "string" } },
  });
  const root = repoRoot(process.cwd());
  try {
    switch (action) {
      case "open": {
        const raw = values.file ? readFileSync(values.file, "utf8") : readFileSync(0, "utf8");
        const record = openEscalation(root, JSON.parse(raw));
        print(JSON.stringify(record, null, 2));
        process.stderr.write(`已创建 ${record.id}。${humanExecutes(`harness escalate answer --id ${record.id} --choice <${record.options.map((o) => o.id).join("|")}>`)}\n`);
        return 0;
      }
      case "list":
        print(JSON.stringify(listEscalations(root, values.status), null, 2));
        return 0;
      case "show":
        print(JSON.stringify(readEscalation(root, values.id), null, 2));
        return 0;
      case "answer":
        print(JSON.stringify(answerEscalation(root, values.id, { choice: values.choice, note: values.note }), null, 2));
        return 0;
      case "resolve":
        print(JSON.stringify(resolveEscalation(root, values.id, { reason: values.reason, evidence: values.evidence }), null, 2));
        return 0;
      case "resume": {
        const plan = resumePlan(root, values.id);
        print(JSON.stringify(plan, null, 2));
        return plan.ready ? 0 : 1;
      }
      default:
        process.stderr.write("用法: harness escalate <open|list|show|answer|resolve|resume>\n");
        return 2;
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
}

// parseArgs 把以 - 开头的值当成选项；shell 报错原文常以 - 开头，改成 --选项=值 的写法就没有歧义。
const PITFALL_VALUE_OPTIONS = new Set(["--signature", "--symptom", "--fix"]);

// main-worktree 规则对 harness 自己的子命令看不见写入目标，这里按同一条规则在命令内部拦下。
function pitfallMainWorktreeRefusal(root) {
  if (isLinkedWorktree(root)) return null;
  const project = loadGuardProject(root);
  if (!project || !resolvePolicy(project.policy).rules.some((rule) => rule.id === "main-worktree-edit")) return null;
  return [
    "已拦截: 本项目启用了 main-worktree，主 Worktree 只用于合并、同步与固定环境，不在这里写入任务记录",
    "做法: 到当前任务的 Linked Worktree 里重新运行 harness pitfall add，记录随任务一起提交；还没有任务 Worktree 时先 git worktree add -b <任务分支> <路径> <主分支>",
    "没有可用的任务 Worktree 时，在汇报里写明这个坑，不要手改 .harness/pitfalls.md",
  ].join("\n");
}

function cmdPitfall(argv) {
  const [action, ...rest] = argv;
  const args = [];
  for (let i = 0; i < rest.length; i++) args.push(PITFALL_VALUE_OPTIONS.has(rest[i]) && i + 1 < rest.length ? `${rest[i]}=${rest[++i]}` : rest[i]);
  const { values } = parseArgs({
    args,
    options: { signature: { type: "string" }, symptom: { type: "string" }, fix: { type: "string" }, flagged: { type: "boolean", default: false } },
  });
  const root = repoRoot(process.cwd());
  switch (action) {
    case "add": {
      const refusal = pitfallMainWorktreeRefusal(root);
      if (refusal) {
        process.stderr.write(`${refusal}\n`);
        return 1;
      }
      const result = addPitfall(root, { signature: values.signature, symptom: values.symptom, fix: values.fix, branch: currentBranch(root) });
      const count = `${result.hits}${result.hits >= MAX_HITS ? "+" : ""}`;
      const notes = [];
      if (result.flagged) notes.push(`已满 ${FLAG_HITS} 次，建议固化：交付汇报里告诉人，由人决定是否固化为检查或规则，不要自行改门禁文件`);
      if (result.evicted.length > 0) notes.push(`已淘汰最久未命中的条目：${result.evicted.join("、")}`);
      print(`${result.created ? "已新增" : "已累计"}坑位「${result.signature}」，命中 ${count} 次${notes.map((note) => `；${note}`).join("")}`);
      return 0;
    }
    case "list": {
      const entries = listPitfalls(root);
      print(formatPitfalls(values.flagged ? entries.filter((entry) => entry.flagged) : entries));
      return 0;
    }
    default:
      process.stderr.write("用法: harness pitfall <add|list>\n");
      return 2;
  }
}

const RECORD_CODE_LABELS = {
  key_rotated: "由另一把密钥签发",
  signature: "签名不符",
  key_missing: "密钥缺失无法校验",
  key_invalid: "密钥格式不正确无法校验",
  mismatch: "与目标不一致",
  unparsable: "无法解析",
};

function describeScan() {
  let scan;
  try {
    scan = scanRecords(repoRoot(process.cwd()));
  } catch {
    // 不在 git 仓库里时只报告密钥本身。
    return null;
  }
  const parts = Object.entries(scan.byCode).map(([code, count]) => `${RECORD_CODE_LABELS[code] ?? code} ${count} 条`);
  return `本仓库记录: 共 ${scan.total} 条，当前密钥可校验 ${scan.ok} 条${parts.length ? `；${parts.join("，")}` : ""}`;
}

function cmdKey(argv) {
  const [action = "status", ...rest] = argv;
  const { values } = parseArgs({ args: rest, options: { yes: { type: "boolean", default: false } } });
  if (action === "status") {
    const status = keyStatus();
    const lines = [`证据密钥: ${status.file}`];
    if (!status.exists) {
      lines.push("  不存在。下次运行 verify、review 或 install 时会自动生成；已有记录将无法校验");
    } else {
      lines.push(status.valid ? `  指纹: ${status.fingerprint}` : `  不可用: ${status.reason}`);
      const mode = status.mode.toString(8).padStart(3, "0");
      lines.push(status.private ? `  权限: ${mode}，仅本人可读` : `  权限: ${mode}，其他用户可读，需要由人收紧为 600`);
    }
    const scan = describeScan();
    if (scan) lines.push(scan);
    print(lines.join("\n"));
    return status.exists && status.valid && status.private ? 0 : 1;
  }
  if (action === "rotate") {
    if (!values.yes) {
      const scan = describeScan();
      print(
        [
          "轮换会把当前密钥移入 retired/ 并生成新密钥。",
          "此后所有已有的验证证据、独立评审与门禁确认都会失效，进行中的分支需要重新 verify、review，涉及门禁的还要重新 confirm。",
          "适用场景: 密钥可能泄露、密钥文件损坏，或者需要统一作废旧记录。",
          scan ?? "",
          humanExecutes("harness key rotate --yes"),
        ]
          .filter(Boolean)
          .join("\n"),
      );
      return 0;
    }
    const result = rotateKey();
    print(`已轮换证据密钥，新指纹 ${result.fingerprint}${result.previous ? `，旧指纹 ${result.previous}` : ""}`);
    if (result.retired) print(`旧密钥已移到 ${result.retired}，仅供误操作时由人手工恢复`);
    print("已有记录全部失效：进行中的分支需要重新运行 harness verify 与 harness review。");
    return 0;
  }
  process.stderr.write("用法: harness key status\n      harness key rotate [--yes]\n");
  return 2;
}

function printInstallPlan(plan, { newLabel = "新增" } = {}) {
  for (const { path, reason } of plan.conflicts) print(`  冲突  ${path}: ${reason}`);
  if (plan.conflicts.length > 0) return;
  for (const { path, action } of plan.files) print(`  ${action === "新增" ? newLabel : action} ${path}`);
  const writes = plan.shared.filter(({ action }) => action !== "复用");
  if (writes.length > 0) {
    print("本机共享准备（不随项目回滚）");
    for (const { path, action } of writes) print(`  ${action} ${path}`);
  }
}

function cmdInit(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      force: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      "take-over": { type: "boolean", default: false },
    },
  });
  const cwd = process.cwd();
  const takeOver = values["take-over"];
  const result = initProject({ cwd, force: values.force, dryRun: values["dry-run"], takeOver });
  const report = result.report;
  // 先给现状：有冲突时这份调查结果同样有用，缺了它用户看不到原有工具与钩子目录。
  print(formatSurvey(report, { takeOver, stack: result.stack }));
  if (result.conflicts.length > 0) {
    print("");
    print(`接入预览（${result.root}）未通过:`);
    printInstallPlan(result);
    print("存在托管文件冲突，正式接入会拒绝。先迁移项目自己的说明；预览未写入任何文件。");
    return 1;
  }
  if (result.dryRun) {
    if (result.files.length > 0 || result.shared.some(({ action }) => action !== "复用")) {
      print("\n将写入");
      printInstallPlan(result, { newLabel: "新建" });
    }
    print("");
    print("以上为预览，没有写入项目或本机共享安装目录。确认后去掉 --dry-run 执行。");
    return 0;
  }

  print("");
  print(`已写入（版本 ${result.version}，代码在 ${versionDir(result.version)}）`);

  const branch = report.branch;
  const onMain = report.onMain || !report.mainRef;
  // 交付方式决定最后一步用 merge 还是 submit：已接入时取主分支的配置，首次接入取刚写入的配置。
  let delivery;
  try {
    delivery = deliverySettings(loadCurrentProject(result.root).config);
  } catch {
    delivery = deliverySettings(undefined);
  }
  const deliver = delivery.mode === "remote" ? "submit" : "merge";
  print("");
  print(`交付方式: ${delivery.mode === "remote" ? describeDelivery(delivery) : "本地交付（默认）"}`);
  if (delivery.mode === "remote") {
    print("  门禁通过后由 harness submit 推送任务分支并创建或更新 PR/MR，在平台上合并，合入后用 harness sync 更新本地主分支。");
  } else if (report.harnessOnMain) {
    print("  门禁通过后由 harness merge 合入本地主分支。两种方式只能选一种；要改用 PR/MR，在任务分支修改 delivery 并经人确认，");
    print("  见参考手册的“交付方式：本地与远程”。");
  } else {
    print("  门禁通过后由 harness merge 合入本地主分支。两种方式只能选一种；主分支在 GitHub 或 GitLab 上、合并走 PR/MR 时，");
    print('  在提交接入改动前把 .harness/config.json 的 delivery 改为 { "mode": "remote", "provider": "github" }（GitLab 写 gitlab），');
    print("  接入分支就会以 PR/MR 提交：确认后运行 harness submit --branch <接入分支>，平台合入后运行 harness sync。");
  }
  print("");
  printReviewerHint();
  print("");
  print("下一步");
  print("  接入流程由 Agent 按项目规则接续处理，用户只需在需要时做决定或亲自操作，不必重复提醒验证、评审和交付要求。");
  print("  Agent 按项目规则准备任务分支与需要的 Worktree；下面的命令由 Agent 执行，标明由人的除外。");
  print("  Agent 需核对项目真实检查命令，明确起始占位、未执行项和待处理项，初始化成功不等于全部接入完成。");
  print("  默认分支命名仅为起始值：项目已有明确命名规范时优先沿用，先将其写入 .harness/policy.json 的 branch-name 规则，再提交接入改动。");
  if (report.harnessOnMain) {
    print(`  1. 在任务分支提交本次改动后按日常任务流程交付：harness verify / review / ${deliver} --branch ${onMain ? "<任务分支>" : branch}`);
    print(`     涉及门禁配置、规则、入口或钩子时，Agent 展示 harness confirm --branch <任务分支> 摘要；${humanExecutes("harness confirm --branch <任务分支> --yes")}。`);
  } else if (onMain) {
    print("  Agent：当前在主分支上，先核对已有改动，按项目规则准备接入分支，例如 git switch -c chore/harness-onboard 后提交，");
    print(`  再走 harness verify / review / confirm / ${deliver}，${delivery.mode === "remote" ? "平台合入后 harness sync" : "合并时"}会把这份配置变成主分支的信任根。`);
    print("  项目规则允许、没有其他门禁且用户明确选择不走受控评审时，也可以直接在主分支提交，提交后即生效。");
  } else {
    print(`  1. 检查并提交本次接入改动（需要包含 .harness/bin/harness，保留用户原有改动）`);
    print(`  2. harness verify --branch ${branch}`);
    print(`  3. harness review --branch ${branch}`);
    print(`  4. Agent 展示摘要：harness confirm --branch ${branch}；自然语言同意不能替代，${humanExecutes(`harness confirm --branch ${branch} --yes`)}`);
    print(
      delivery.mode === "remote"
        ? `  5. harness submit --branch ${branch}，平台合入后在主 Worktree 运行 harness sync`
        : `  5. harness merge --branch ${branch}`,
    );
  }
  if (report.conflicts.length > 0 && !takeOver) {
    print("  原有的主分支保护或 Agent 钩子被保留；如果合并时被它们拒绝，加 --take-over 重新运行 init。");
  }
  if (report.legacyDirs.length > 0) {
    print(`  合入后可以另开任务退役原有工具: ${report.legacyDirs.join(", ")}`);
  }
  // Codex 按路径记录信任，提示里给主 Worktree 的路径：合入后各个钩子都调用那里的入口。
  const notes = followUps({ mainRoot: mainWorktreeRoot(result.root), changed: [".claude/settings.json"], bootstrap: true });
  if (notes.length > 0) {
    print("");
    print("客户端（合入主分支后，由用户按当前客户端完成；完成后让 Agent 运行 doctor 并说明已验证与待验证项）");
    for (const note of notes) print(`  - ${note}`);
  }
  return 0;
}

function formatDshPlugin(dsh) {
  return `DeepSeek Harness 插件（本机共用）: ${dsh.dir}${dsh.updated ? "，已更新，已注册的 DeepSeek Harness 重启后生效" : ""}`;
}

function currentBranchForStatus() {
  const result = git(repoRoot(process.cwd()), ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  return result.status === 0 ? result.stdout.trim() : "";
}

/**
 * 项目锁定的版本就是正在运行的代码时，upgrade 只能刷新同一版本：入口 shim 锁住版本，不会自己换成新版本。
 * 说清这一点，并给出本机已装的更新版本或新源码的运行方式，避免把“与当前代码一致”读成“已是最新版本”。
 */
function sameVersionHint(version) {
  const lines = [`当前运行的 harness 就是项目锁定的 ${version}：upgrade 只会把项目刷新到正在运行的这份代码，不会换成更新的版本。`];
  let newer = [];
  try {
    newer = newerVersions(version);
  } catch {
    // 版本目录读不了时只给通用做法，不影响预览结果。
  }
  if (newer.length > 0) {
    const latest = newer.at(-1);
    lines.push(`本机已安装更新的版本 ${newer.join("、")}；要升级到 ${latest}，在任务 Worktree 里运行：HARNESS_VERSION=${latest} .harness/bin/harness upgrade --dry-run`);
  } else {
    lines.push("本机没有比它更新的已安装版本；要升级，先获取新版本的 harness 源码，在任务 Worktree 里运行：node <新版本 harness 源码>/bin/harness.mjs upgrade --dry-run");
  }
  return lines;
}

function cmdUpgrade(argv) {
  const { values } = parseArgs({ args: argv, options: { "dry-run": { type: "boolean", default: false }, force: { type: "boolean", default: false } } });
  const result = upgradeProject({ force: values.force, dryRun: values["dry-run"] });
  if (result.dryRun) {
    print(`升级预览（${result.root}）: 版本 ${result.pinned ?? "未锁定"} -> ${result.version}`);
    printInstallPlan(result);
    if (result.golden?.removed.length > 0) print(`  将移除 .harness/golden/tasks.json 里与内置相同的旧副本: ${result.golden.removed.join(", ")}`);
    if (result.golden?.overrides.length > 0) print(`  这些用例覆盖内置用例且与当前内置不同，升级时保留: ${result.golden.overrides.join(", ")}`);
    print("以上为预览，没有写入项目或本机共享安装目录。config.json、policy.json、verify.json 升级时同样不会改动。");
    if (result.conflicts.length > 0) {
      print(`存在托管文件冲突，正式升级会拒绝。先迁移项目自己的说明；确认用当前版本覆盖时，${humanExecutes("harness upgrade --force")}。`);
      return 1;
    }
    const sameVersion = result.pinned === result.version;
    if (sameVersion) for (const line of sameVersionHint(result.version)) print(line);
    if (result.files.length === 0 && result.shared.every(({ action }) => action === "复用")) {
      print(noNextAction(`项目已是 ${result.version} 的最新安装，没有需要写入的项目或本机共享文件`));
    } else {
      print(agentContinues("harness upgrade"));
    }
    return 0;
  }
  if (result.pinned === result.version) {
    print(`已按 ${result.version} 刷新项目安装，版本仍是 ${result.version}，入口 ${result.install.shim}`);
    for (const line of sameVersionHint(result.version)) print(`  ${line}`);
  } else {
    print(`已升级到 ${result.version}，入口 ${result.install.shim}`);
  }
  if (result.golden.removed.length > 0) print(`  已从 .harness/golden/tasks.json 移除与内置相同的旧副本: ${result.golden.removed.join(", ")}`);
  if (result.golden.overrides.length > 0) {
    print(`  这些用例覆盖内置用例且与当前内置不同: ${result.golden.overrides.join(", ")}`);
    print("  是自己改过的就保留；只是旧版本的拷贝就从 tasks.json 删掉，改用内置版本。");
  }
  if (result.install.hooksPath) print(`  ${formatHooksPath(result.install.hooksPath)}`);
  const missing = unconfiguredOptions(result.root);
  if (missing.length > 0) {
    print("尚未配置的可选项（upgrade 不改 config.json 与 verify.json，要启用就在任务分支里加，门禁文件改动需要人确认）:");
    for (const text of missing) print(`  - ${text}`);
  }
  return 0;
}

function cmdInstall(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "take-over": { type: "boolean", default: false },
      local: { type: "boolean", default: false },
      version: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      recover: { type: "boolean", default: false },
      adopt: { type: "boolean", default: false },
      abandon: { type: "boolean", default: false },
    },
  });
  const cwd = process.cwd();
  const dryRun = values["dry-run"];
  const takeOver = values["take-over"];
  if (values.recover) {
    if (values.local || values.version !== undefined || takeOver || (dryRun && (values.adopt || values.abandon))) {
      process.stderr.write("install --recover 只能与 --adopt、--abandon 或 --dry-run 一起使用\n");
      return 2;
    }
    if (values.adopt && values.abandon) {
      process.stderr.write("--adopt 与 --abandon 不能同时使用：前者尽力回滚，后者完全不改项目文件\n");
      return 2;
    }
    if (dryRun) {
      // 只读预演：不写项目、不删记录、不取锁，人先看清会回滚与会保留哪些项再决定用哪种模式。
      const plan = planProjectInstallRecovery({ cwd, adopt: values.adopt });
      if (!plan.pending) {
        print("没有待恢复的项目安装。");
        return 0;
      }
      print(`待恢复：${plan.command}（${plan.phase}阶段，Worktree ${plan.root}，检出 ${[plan.branch.replace(/^refs\/heads\//, ""), plan.head || "未提交"].filter(Boolean).join(" @ ")}）`);
      if (plan.status === "active") print("注意: 另一个安装正在进行，预演不取锁，实际恢复要等它结束");
      if (plan.checkoutProblem) print(`注意: ${plan.checkoutProblem}`);
      print(`  可回滚 ${plan.restorable} 项，已是安装前状态 ${plan.steps.filter((step) => step.action === "already").length} 项，保留现状 ${plan.kept} 项，严格模式会被挡住 ${plan.blocked} 项，私有备份 ${plan.backups} 份`);
      for (const step of plan.steps) print(`  ${step.action}  ${step.file}: ${step.reason}`);
      if (plan.blocked > 0) print(`  严格恢复会因上述 ${plan.blocked} 项失败；可以先用 --adopt 尽力回滚，或确认不再需要恢复时用 --abandon 只归档。`);
      print("以上为预演，没有改动项目文件、恢复记录或私有备份。");
      return 0;
    }
    const outcome = recoverProjectInstall({ cwd, adopt: values.adopt, abandon: values.abandon });
    if (!outcome.recovered && !outcome.abandoned) {
      print("没有待恢复的项目安装。");
      return 0;
    }
    if (outcome.abandoned) {
      print("已放弃恢复：项目文件未改动。");
      print(`  归档: ${outcome.archive}`);
      print(`  其中含恢复记录与 ${outcome.backupCount} 份私有备份；需要人工核对时从归档里取用原件，确认后再重新运行 harness install。`);
      return 0;
    }
    if (outcome.adopted) {
      print("已按最佳努力回滚中断的项目安装，本机共享资源未改动。");
      for (const item of outcome.left) print(`  未恢复 ${item}`);
      print(`  归档: ${outcome.archive}`);
      if (outcome.left.length > 0) {
        print(`  其中含恢复记录与 ${outcome.backupCount} 份私有备份；先核对未恢复项，再重新运行 harness install。`);
      } else {
        print(`  其中含恢复记录与 ${outcome.backupCount} 份私有备份；全部项已恢复，可以直接重新运行 harness install。`);
      }
      return 0;
    }
    print("已回滚中断的项目安装，本机共享资源未改动。");
    return 0;
  }
  if (values.adopt || values.abandon) {
    process.stderr.write("--adopt 与 --abandon 只能与 --recover 一起使用\n");
    return 2;
  }
  if (values.version !== undefined) {
    if (values.local || takeOver) {
      process.stderr.write("--version 只把指定版本装进本机版本目录，不改项目文件；不能与 --local 或 --take-over 一起用\n");
      return 2;
    }
    if (dryRun) {
      const { dir, action, tag } = planVersionInstall({ version: values.version });
      print(`版本安装预览: ${action} ${dir}${tag ? `（标签 ${tag}）` : ""}`);
      print("以上为预览，没有写入版本目录。");
      return 0;
    }
    const outcome = installVersion({ version: values.version });
    print(`已安装版本 ${outcome.version} 到 ${outcome.dir}（项目文件未改动，本机共用钩子也未刷新）`);
    if (outcome.fromTag) print("  代码来自 harness 仓库的标签，本机已有版本目录未受影响");
    return 0;
  }
  const result = values.local ? installLocal({ cwd, dryRun }) : installAll({ cwd, dryRun, takeOver });
  if (dryRun) {
    print(`${values.local ? "本机安装" : "项目安装"}预览（${result.root}）: 版本 ${result.version}`);
    printInstallPlan(result);
    print("以上为预览，没有写入项目或本机共享安装目录。");
    return result.conflicts.length > 0 ? 1 : 0;
  }
  if (values.local) {
    if (result.fromTag) print(`项目锁定版本 ${result.published.version}，已从 harness 仓库的标签 v${result.published.version} 安装`);
    print(`已刷新本机: 版本 ${result.published.version}${result.hooksTracked ? "；钩子目录随分支入库，无需刷新" : `；git 钩子 ${result.hooks.dir}`}`);
    if (result.hooksPath) print(`  ${formatHooksPath(result.hooksPath)}`);
    if (result.dsh) print(`  ${formatDshPlugin(result.dsh)}`);
    return 0;
  }
  print(`已安装版本 ${result.published.version}，入口 ${result.shim}`);
  for (const hook of result.hooks.hooks) print(`  git 钩子 ${hook.file}${hook.updated ? "(已接入)" : "(已存在)"}`);
  if (result.hooksPath) print(`  ${formatHooksPath(result.hooksPath)}`);
  print(`  Claude PreToolUse: ${result.claude}`);
  print(`  Codex hooks: ${result.codex}`);
  print(`  ${formatDshPlugin(result.dsh)}`);
  if (result.shimTracked === false) print("  下一步: 提交 .harness/bin/harness，否则 Linked Worktree 里没有入口");
  return 0;
}

/** 从 USAGE 里取出某个命令的条目（含续行），没有则返回 null。条目以两个空格缩进的命令名开头，更深的缩进是续行。 */
function commandUsage(name) {
  const lines = [];
  let inEntry = false;
  for (const line of USAGE.split("\n")) {
    const head = line.match(/^ {2}(\S+)/);
    if (head) inEntry = head[1] === name;
    else if (!/^ {3,}\S/.test(line)) inEntry = false;
    if (inEntry) lines.push(line);
  }
  if (lines.length === 0) return null;
  // 加上 "harness " 前缀后，续行同样右移，描述列保持对齐。
  return lines.map((line) => (/^ {2}\S/.test(line) ? `  harness ${line.slice(2)}` : `${" ".repeat("harness ".length)}${line}`)).join("\n");
}

function printCommandHelp(name) {
  const usage = commandUsage(name);
  if (!usage) return false;
  print(`用法:\n${usage}`);
  return true;
}

/** `--` 之后是位置参数，不当成帮助请求。 */
function wantsHelp(args) {
  const end = args.indexOf("--");
  return (end < 0 ? args : args.slice(0, end)).some((arg) => arg === "--help" || arg === "-h");
}

export async function main(argv) {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || (command === "help" && rest.length === 0)) {
    print(USAGE);
    return command ? 0 : 2;
  }
  if (command === "help" || wantsHelp(rest)) {
    const target = command === "help" ? rest[0] : command;
    if (printCommandHelp(target)) return 0;
    process.stderr.write(`未知命令: ${target}\n\n${USAGE}`);
    return 2;
  }
  try {
    switch (command) {
      case "version":
        print(packageVersion());
        return 0;
      case "publish": {
        const { values } = parseArgs({ args: rest, options: { version: { type: "string" } } });
        if (values.version && values.version !== packageVersion()) {
          // 版本目录按版本号不可变，把当前代码装成别的版本号会让锁定该版本的项目跑错代码。
          process.stderr.write(
            `当前代码是 ${packageVersion()}，不能装成 ${values.version}。在项目目录运行 node <harness 仓库>/bin/harness.mjs install --local，会按标签 v${values.version} 安装\n`,
          );
          return 2;
        }
        const result = publishVersion({ version: packageVersion() });
        print(JSON.stringify(result, null, 2));
        return 0;
      }
      case "init":
        return cmdInit(rest);
      case "install":
        return cmdInstall(rest);
      case "status": {
        const { values } = parseArgs({ args: rest, options: { branch: { type: "string" }, handoff: { type: "boolean", default: false }, "post-merge": { type: "boolean", default: false }, json: { type: "boolean", default: false } } });
        if (values.handoff && values["post-merge"]) {
          process.stderr.write("status --handoff 与 --post-merge 不能同时使用\n");
          return 2;
        }
        if (values["post-merge"]) {
          const { mainRef, open, stale } = openPostMergeObligations({ cwd: process.cwd() });
          const shown = values.branch ? open.filter((item) => item.branch === values.branch) : open;
          const shownStale = values.branch ? stale.filter((item) => item.branch === values.branch) : stale;
          if (values.json) print(JSON.stringify({ mainRef, open: shown, stale: shownStale }, null, 2));
          else {
            for (const line of formatObligations(shown)) print(line);
            // 已验收但主分支之后又改到覆盖文件：只提示，退出码仍按待完成项决定。
            for (const line of formatStaleObligations(shownStale)) print(line);
          }
          return shown.length > 0 ? 1 : 0;
        }
        const branch = values.branch ?? currentBranchForStatus();
        if (!branch) {
          process.stderr.write("用法: harness status --branch <名称>\n       harness status --handoff [--branch <名称>]\n       harness status --post-merge [--branch <名称>]\n");
          return 2;
        }
        if (values.handoff) {
          const handoff = redactHandoff(branchHandoff({ cwd: process.cwd(), branch }));
          print(values.json ? JSON.stringify(handoff, null, 2) : formatHandoff(handoff));
          return handoff.status.ready && handoff.status.complete !== false ? 0 : 1;
        }
        const status = branchStatus({ cwd: process.cwd(), branch });
        print(values.json ? JSON.stringify(status, null, 2) : formatStatus(status));
        return status.ready && status.complete !== false ? 0 : 1;
      }
      case "uninstall": {
        const { values } = parseArgs({
          args: rest,
          options: { purge: { type: "boolean", default: false }, "dry-run": { type: "boolean", default: false } },
        });
        let outcome;
        try {
          outcome = uninstall({ cwd: process.cwd(), purge: values.purge, dryRun: values["dry-run"] });
        } catch (error) {
          process.stderr.write(`${error.message}\n`);
          return 1;
        }
        if (outcome.warning) print(`注意: ${outcome.warning}`);
        print(`${outcome.dryRun ? "将移除" : "已移除"}（${outcome.root}）:`);
        for (const item of outcome.removed) print(`  ${item}`);
        if (outcome.kept.length > 0) {
          print("保留:");
          for (const item of outcome.kept) print(`  ${item}`);
        }
        return 0;
      }
      case "versions": {
        const current = packageVersion();
        for (const version of listVersions()) print(`${version}${version === current ? "  (当前)" : ""}`);
        return 0;
      }
      case "prune": {
        const { values } = parseArgs({
          args: rest,
          options: { keep: { type: "string" }, "dry-run": { type: "boolean", default: false } },
        });
        const keep = values.keep ? values.keep.split(",").map((v) => v.trim()).filter(Boolean) : [packageVersion()];
        const outcome = pruneVersions({ keep, dryRun: values["dry-run"] });
        print(`${outcome.dryRun ? "将删除" : "已删除"} ${outcome.removed.length} 个旧版本: ${outcome.removed.join(", ") || "(无)"}`);
        print(`保留: ${outcome.kept.join(", ")}`);
        return 0;
      }
      case "upgrade":
        return cmdUpgrade(rest);
      case "doctor": {
        const { values } = parseArgs({ args: rest, options: { "check-remote": { type: "boolean" }, json: { type: "boolean", default: false } } });
        const report = doctor({ checkRemote: values["check-remote"] });
        print(values.json ? JSON.stringify(report, null, 2) : formatDoctor(report));
        return report.ok ? 0 : 1;
      }
      case "conformance": {
        const report = conformance({});
        print(formatConformance(report));
        return report.ok ? 0 : 1;
      }
      case "rules": {
        const project = loadTrustedProject(process.cwd());
        const resolved = resolvePolicy(project.policy);
        const stats = ruleStats(resolved);
        print(`预设: ${stats.presets.join(", ") || "无"}  规则 ${stats.total} 条`);
        for (const [kind, count] of Object.entries(stats.byKind)) print(`  ${kind}: ${count}`);
        for (const rule of resolved.rules) print(`  ${rule.id}  [${rule.kind}]${rule.when ? ` when=${rule.when}` : ""}${rule.preset ? `  preset=${rule.preset}` : ""}`);
        // 拼错的 kind 或字段名会让规则静默失效，列完规则再报一次；这里只提示，判定照常进行。
        const problems = policyProblems(resolved);
        if (problems.length > 0) {
          print("");
          print(`规则配置有问题（${problems.length} 处），相关规则不会按预期生效:`);
          for (const problem of problems) print(`  - ${problem}`);
        }
        return problems.length > 0 ? 1 : 0;
      }
      case "metrics": {
        const { values } = parseArgs({ args: rest, options: { days: { type: "string" }, all: { type: "boolean", default: false }, json: { type: "boolean", default: false }, "capture-health": { type: "boolean", default: false } } });
        const days = values.days ? Number(values.days) : 30;
        if (values["capture-health"] && !values.all) {
          process.stderr.write("--capture-health 只能与 metrics --all 一起使用\n");
          return 2;
        }
        if (values.all) {
          const snapshot = buildSnapshot({ days, captureHealth: values["capture-health"] });
          print(values.json ? JSON.stringify(snapshot, null, 2) : formatMetrics(snapshot.metrics));
          return 0;
        }
        const root = repoRoot(process.cwd());
        const result = computeMetrics(readLedger(root), { sinceDays: values.days ? days : undefined });
        print(values.json ? JSON.stringify(result, null, 2) : formatMetrics(result));
        return 0;
      }
      case "projects":
        return cmdProjects(rest);
      case "dashboard": {
        const { values } = parseArgs({ args: rest, options: { days: { type: "string" }, port: { type: "string" }, "no-open": { type: "boolean", default: false }, "capture-health": { type: "boolean", default: false } } });
        const days = values.days === undefined ? 30 : Number(values.days);
        const port = values.port === undefined ? 0 : Number(values.port);
        if (!Number.isInteger(port) || port < 0 || port > 65535) {
          process.stderr.write("--port 必须是 0 到 65535 的整数，0 表示随机端口\n");
          return 2;
        }
        const { runDashboard } = await import("./dashboard/command.mjs");
        return runDashboard({ days, port, open: !values["no-open"], captureHealth: values["capture-health"], print, report: (text) => process.stderr.write(`${text}\n`) });
      }
      case "golden": {
        const { values } = parseArgs({ args: rest, options: { worktree: { type: "boolean", default: false } } });
        const { summary, results } = runGolden({ cwd: process.cwd(), source: values.worktree ? "worktree" : "main" });
        const skipped = summary.skipped > 0 ? `，跳过 ${summary.skipped} 项` : "";
        print(`黄金任务 ${summary.passed}/${summary.total} 通过 (${(summary.passRate * 100).toFixed(0)}%)${skipped}`);
        for (const item of results) {
          if (item.skipped) {
            print(`  SKIP ${item.id} ${item.title ?? ""}（${item.skipped}）`);
            continue;
          }
          print(`  ${item.passed ? "PASS" : "FAIL"} ${item.id} ${item.title ?? ""}${item.origin === "override" ? "（覆盖内置）" : ""}`);
          for (const failure of item.failures) print(`       - ${failure}`);
        }
        return summary.failed === 0 ? 0 : 1;
      }
      case "verify":
        return cmdVerify(rest);
      case "attest":
        return cmdAttest(rest);
      case "review":
        return cmdReview(rest);
      case "review-plan":
        return cmdReviewPlan(rest);
      case "merge":
        return cmdMerge(rest);
      case "submit":
        return cmdSubmit(rest);
      case "sync":
        return cmdSync(rest);
      case "confirm":
        return cmdConfirm(rest);
      case "approve":
        return cmdApprove(rest);
      case "amend": {
        const { values } = parseArgs({ args: rest, options: { branch: { type: "string" }, reason: { type: "string" } } });
        if (!values.branch) {
          process.stderr.write("用法: harness amend --branch <名称> --reason <原契约范围内的修订原因>\n");
          return 2;
        }
        const record = amendPlan({ cwd: process.cwd(), branch: values.branch, reason: values.reason ?? "" });
        print(`已记录原核心契约范围内的修订（${record.contractPath}，依据原授权：${record.originalNote}）。`);
        return 0;
      }
      case "worktree":
        return cmdWorktree(rest);
      case "githook":
        return cmdGithook(rest);
      case "hook":
        return await cmdHook(rest);
      case "check":
        return cmdCheck(rest);
      case "escalate":
        return cmdEscalate(rest);
      case "pitfall":
        return cmdPitfall(rest);
      case "key":
        return cmdKey(rest);
      case "reviewer":
        return reviewerCommand(rest, { print });
      default:
        process.stderr.write(`未知命令: ${command}\n\n${USAGE}`);
        return 2;
    }
  } catch (error) {
    if (typeof error.code === "string" && error.code.startsWith("ERR_PARSE_ARGS")) {
      process.stderr.write(`${error.message}\n用法见: harness ${command} --help\n`);
      return 2;
    }
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
}
