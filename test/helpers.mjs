import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");


export function sh(cwd, cmd, args, env = {}, input) {
  const result = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    input,
    env: { ...process.env, ...env },
  });
  return { status: result.status ?? (result.error ? 127 : 1), stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

// 环境按仓库根目录登记：git 钩子会调用 shim，必须拿到同一套目录。
const REPO_ENV = new Map();

export function git(cwd, ...args) {
  const env = args.length > 0 && typeof args[args.length - 1] === "object" ? args.pop() : repoEnv(cwd);
  const result = sh(cwd, "git", args, env);
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

export function repoEnv(cwd) {
  for (const [root, env] of REPO_ENV) {
    if (cwd === root || cwd.startsWith(`${root}/`)) return env;
  }
  return {};
}

export function write(root, rel, content) {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

// 夹具初始化提交相当于人工准备仓库，需要绕开门禁自身的引用保护。
export function commitWith(root, env, message, files = {}) {
  for (const [rel, content] of Object.entries(files)) write(root, rel, content);
  const bypass = { ...env, HARNESS_MAIN_BYPASS: "1" };
  git(root, "add", "-A", bypass);
  git(root, "commit", "-q", "--no-verify", "-m", message, bypass);
  return git(root, "rev-parse", "HEAD", bypass);
}

export function commit(root, message, files = {}) {
  return commitWith(root, repoEnv(root), message, files);
}

export const CONFIG = {
  version: 1,
  mainBranch: "main",
  verify: { timeoutSeconds: 60, failFast: true },
  merge: {
    subjectPrefix: "Merge: ",
    postMergeCommand: null,
    requireEvidence: true,
    requireReview: true,
    // 夹具默认立即拒绝被占用的合并锁，避免用例等满真实默认时长；等待行为在 merge-lock-wait 用例里显式覆盖。
    lockWaitSeconds: 0,
    commitMessagePattern: "^[a-z]+(\\([^)]+\\))?: .+\\n\\n(- .+\\n?)+$",
    forbidMessagePatterns: ["^Co-Authored-By:"],
  },
  review: { model: "sonnet", maxBudgetUsd: 1, blockSeverities: ["high", "critical"] },
  intent: { mode: "checklist", dir: "acceptance" },
  governance: { confirmOnGateChange: true, gatePaths: [".claude/settings.json"] },
  escalate: { triggers: [] },
  env: {},
};

const POLICY = {
  version: 1,
  presets: ["secrets", "git-safety", "gate-self"],
  disabled: [],
  rules: [
    {
      id: "commit-message",
      kind: "commit-message",
      pattern: "^[a-z]+(\\([^)]+\\))?: .+",
      forbidPatterns: ["^Co-Authored-By:"],
      reason: "提交信息必须符合规范",
      fix: "按规范改写",
    },
    {
      id: "generated",
      kind: "generated-header",
      paths: ["**/*.go"],
      headerPatterns: ["DO NOT EDIT"],
      reason: "自动生成文件禁止手改",
      fix: "改源文件后运行生成器",
    },
  ],
};

const VERIFY = {
  version: 1,
  docOnly: { match: ["docs/**", "**/*.md"], exclude: [] },
  // lint 与 init 生成的起始检查一致，这样起始黄金任务在夹具里同样适用。
  // manual-check、visual-hint 只在夹具里，用来测 extended 与 advisory 两个档位；init 不再生成示例检查。
  checks: [
    {
      id: "unit",
      tier: "gate",
      when: ["**/*.js", "**/*.ts", "**/*.tsx", "**/*.go", "**/*.py", "**/*.rs", "**/*.java", "src/**", "lib/**", "app/**"],
      cmd: ["node", "-e", "process.exit(0)"],
    },
    {
      id: "lint",
      tier: "extended",
      when: ["**/*.js", "**/*.ts", "**/*.tsx", "**/*.go", "**/*.py", "**/*.rs", "**/*.java", "src/**", "lib/**", "app/**"],
      reason: "起始占位，尚未配置项目的 lint 命令",
      howToVerify: "在 .harness/verify.json 把 lint 的 cmd 改成项目实际的 lint 命令，tier 改为 gate",
    },
    { id: "manual-check", tier: "extended", when: ["src/**"], reason: "需要人工确认的检查，示例项", howToVerify: "按项目实际情况填写补验命令" },
    { id: "visual-hint", tier: "advisory", when: ["src/**"], hint: "界面类改动建议人工过一眼，示例项" },
  ],
  fullSuiteTriggers: { doc: "", paths: [] },
};

/**
 * 建一个带 harness 配置的临时仓库，并把当前源码发布进隔离的版本目录。
 * 默认参数走模板克隆：同一测试进程里第一次仍完整生成，之后复制一份并改写目录路径。
 * 带自定义文件、配置或信任设置时按原流程逐项生成，避免模板里的默认内容混进用例。
 */
export function makeRepo(options = {}) {
  const { files = {}, project = {}, install = true, trustCodex = true } = options;
  const isDefault = Object.keys(options).every((key) => ["files", "project", "install", "trustCodex"].includes(key)) &&
    Object.keys(files).length === 0 && Object.keys(project).length === 0 &&
    install === true && trustCodex === true;
  if (isDefault) return cloneTemplate();
  return buildRepo({ files, project, install, trustCodex });
}

function buildRepo({ files, project, install, trustCodex }) {
  const base = mkdtempSync(join(tmpdir(), "harness-test-"));
  const root = join(base, "repo");
  mkdirSync(root);
  const env = baseEnv(base);

  REPO_ENV.set(root, env);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "tester");
  git(root, "config", "user.email", "tester@example.com");
  git(root, "config", "commit.gpgsign", "false");
  // 临时仓库不承载要长期保存的数据，跳过 fsync 可以明显缩短提交与检出。
  git(root, "config", "core.fsync", "none");
  git(root, "config", "core.fsyncMethod", "batch");

  const defaults = {
    ".harness/config.json": CONFIG,
    ".harness/policy.json": POLICY,
    ".harness/verify.json": VERIFY,
  };
  for (const [rel, value] of Object.entries({ ...defaults, ...project })) {
    if (value === null) continue;
    write(root, rel, `${JSON.stringify(value, null, 2)}\n`);
  }
  write(root, "AGENTS.md", "# 项目规范\n\n<!-- harness:start -->\n## Harness\n<!-- harness:end -->\n");
  commit(root, "chore: 初始化\n\n- 写入测试配置\n- 建立初始提交", { "README.md": "demo\n", ...files });

  const codexHome = join(base, "codex-home");
  mkdirSync(codexHome, { recursive: true });

  if (install) {
    const published = sh(root, process.execPath, [join(PACKAGE_ROOT, "bin", "harness.mjs"), "install"], env);
    if (published.status !== 0) throw new Error(`安装失败: ${published.stderr}`);
    // 入口 shim 入库，Linked Worktree 检出即可用。
    const bypass = { ...env, HARNESS_MAIN_BYPASS: "1" };
    git(root, "add", "-A", bypass);
    git(root, "commit", "-q", "--no-verify", "-m", "chore: 提交门禁入口\n\n- 入口由 install 生成\n- 随仓库分发", bypass);
    if (trustCodex !== false) {
      writeFileSync(
        join(codexHome, "config.toml"),
        `[hooks.state."${root}/.codex/hooks.json:pre_tool_use:0:0"]\ntrusted_hash = "sha256:${"a".repeat(64)}"\n\n` +
          `[hooks.state."${root}/.codex/hooks.json:stop:0:0"]\ntrusted_hash = "sha256:${"b".repeat(64)}"\n`,
      );
    }
  }

  return repoApi(base, env, root);
}

/** 首次调用时生成一份完整夹具作为模板；之后的默认夹具直接复制它。 */
function cloneTemplate() {
  const template = templateBase();
  const base = mkdtempSync(join(tmpdir(), "harness-test-"));
  // cpSync 会把私有目录的权限放宽成可遍历，先复制再按模板恢复目录权限。
  // CI 上偶发 cpSync 复制 `.git/objects` 报 ENOENT（本机与容器多轮并发都未复现）；
  // 重试一次，先清掉半份副本，只有 ENOENT 重试，其他错误和重试仍失败都照常抛出。
  try {
    cpSync(template, base, { recursive: true, verbatimSymlinks: true });
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    for (const entry of readdirSync(base)) rmSync(join(base, entry), { recursive: true, force: true });
    cpSync(template, base, { recursive: true, verbatimSymlinks: true });
  }
  copyDirectoryModes(template, base);
  rewritePath(template, base);
  refreshProjectId(base);
  const root = join(base, "repo");
  const env = baseEnv(base);
  REPO_ENV.set(root, env);
  return repoApi(base, env, root);
}

let templateDir = null;

function templateBase() {
  if (templateDir === null) {
    templateDir = dirname(buildRepo({ files: {}, project: {}, install: true, trustCodex: true }).root);
    // 模板不跟随单个夹具清理，进程结束时统一删掉，避免在临时目录里留下整份仓库。
    process.once("exit", () => {
      try {
        rmSync(templateDir, { recursive: true, force: true });
      } catch {
        // 清理失败不影响测试结果。
      }
    });
  }
  return templateDir;
}

function copyDirectoryModes(source, target) {
  const stat = lstatSync(source);
  if (!stat.isDirectory()) return;
  // cpSync 按 755 建目录，这里把模板里的 700（密钥、版本库、安装状态）改回来。
  if ((stat.mode & 0o777) !== (lstatSync(target).mode & 0o777)) chmodSync(target, stat.mode & 0o7777);
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (entry.isDirectory()) copyDirectoryModes(join(source, entry.name), join(target, entry.name));
  }
}

/** 模板里的绝对路径都指向模板目录，复制后逐份改写成新目录；夹具只有少量小文件，不会扫到源码。 */
function rewritePath(template, base) {
  const real = realpathSync(template);
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && lstatSync(path).size < 4_000_000) {
        let text = readFileSync(path, "utf8");
        if (!text.includes(template) && !text.includes(real)) continue;
        text = text.split(template).join(base).split(real).join(realpathSync(base));
        writeFileSync(path, text);
      }
    }
  };
  walk(base);
}

/** 每个夹具的项目登记换成新的项目 ID，和各自独立安装时一致。 */
function refreshProjectId(base) {
  const file = join(base, "observability", "projects.json");
  if (!existsSync(file)) return;
  const registry = JSON.parse(readFileSync(file, "utf8"));
  for (const project of registry.projects ?? []) project.projectId = randomUUID();
  writeFileSync(file, `${JSON.stringify(registry, null, 2)}\n`);
}

function baseEnv(base) {
  return {
    HARNESS_DATA_DIR: join(base, "data"),
    HARNESS_KEY_DIR: join(base, "key"),
    HARNESS_STORE: join(base, "store"),
    HARNESS_CACHE_DIR: join(base, "cache"),
    HARNESS_OBSERVABILITY_DIR: join(base, "observability"),
    // 夹具自带 Codex 用户目录，避免读到本机真实配置，也便于模拟“已信任钩子”。
    CODEX_HOME: join(base, "codex-home"),
    // 同理隔离 DeepSeek Harness 的 profile 目录。
    DSH_HOME: join(base, "dsh-home"),
    // 本机评审者文件指向夹具自己的路径，避免读到开发机上真实的 ~/.config/harness/reviewers.json。
    HARNESS_REVIEWERS_FILE: join(base, "reviewers.json"),
    // 通知配置同样按夹具隔离，禁止测试请求本机的真实机器人。
    HARNESS_NOTIFY_FILE: join(base, "notify.json"),
    HARNESS_NOTIFY: "",
    // 测试可能跑在 Claude Code 会话里，继承来的会话编号会让评审去读真实的会话记录；默认当作没有会话。
    CLAUDE_CODE_SESSION_ID: "",
    // 开发机可能把 opus、sonnet 等别名映射到别的具体模型，会改变“是否同模型”的判断，夹具里一律清空。
    ANTHROPIC_DEFAULT_OPUS_MODEL: "",
    ANTHROPIC_DEFAULT_SONNET_MODEL: "",
    ANTHROPIC_DEFAULT_HAIKU_MODEL: "",
    ANTHROPIC_DEFAULT_FABLE_MODEL: "",
  };
}

function repoApi(base, env, root) {
  return {
    root,
    env,
    keyDir: join(base, "key"),
    cli(...args) {
      return sh(root, join(root, ".harness/bin/harness"), args, env);
    },
    rawCli(...args) {
      return sh(root, process.execPath, [join(PACKAGE_ROOT, "bin", "harness.mjs"), ...args], env);
    },
    branch(name, files2, message = "feat(demo): 调整示例\n\n- 增加示例文件\n- 补充对应说明") {
      git(root, "checkout", "-q", "-b", name);
      const head = commit(root, message, files2);
      git(root, "checkout", "-q", "main");
      return head;
    },
    cleanup() {
      rmSync(base, { recursive: true, force: true });
    },
  };
}

export function writeReview(repo, commitOid, verdict, extra = {}) {
  const script = `
    import { writeRecord } from ${JSON.stringify(join(PACKAGE_ROOT, "src/lib/store.mjs"))};
    writeRecord(process.argv[1], "review", process.argv[2], JSON.parse(process.argv[3]));
  `;
  const payload = JSON.stringify({
    verdict,
    reviewedCommit: commitOid,
    requirementFit: { rating: "met", evidence: "ok" },
    engineeringQuality: { rating: "good", evidence: "ok" },
    findings: [],
    blocking: [],
    ...extra,
  });
  return sh(repo.root, process.execPath, ["--input-type=module", "-e", script, repo.root, commitOid, payload], repo.env);
}

/**
 * 直接写一条授权时没有核心契约的旧记录，用于验证旧语义仍绑定整份验收清单。
 * 记录与账本都用临时仓库自己的数据目录与密钥，与 CLI 子进程看到的一致。
 */
export function legacyPlanRecord(repo, branch, { note = "可以，开始实施", omitDigest = false } = {}) {
  const key = branch.replace(/[^0-9A-Za-z._-]+/g, "-");
  const acceptancePath = `.harness/acceptance/${key}.md`;
  const script = `
    import { createHash } from "node:crypto";
    import { execFileSync } from "node:child_process";
    import { acceptanceDigest } from ${JSON.stringify(join(PACKAGE_ROOT, "src/lib/acceptance.mjs"))};
    import { redact } from ${JSON.stringify(join(PACKAGE_ROOT, "src/lib/redact.mjs"))};
    import { appendLedger, writeRecord } from ${JSON.stringify(join(PACKAGE_ROOT, "src/lib/store.mjs"))};
    const [root, branch, key, acceptancePath, raw, omitDigest] = process.argv.slice(1);
    const note = redact(raw);
    const text = execFileSync("git", ["-C", root, "show", branch + ":" + acceptancePath], { encoding: "utf8" });
    const branchCommit = execFileSync("git", ["-C", root, "rev-parse", branch], { encoding: "utf8" }).trim();
    const acceptanceHash = createHash("sha256").update(text).digest("hex");
    writeRecord(root, "plan", key, {
      branch,
      branchCommit,
      acceptanceHash,
      ...(omitDigest ? {} : { acceptanceLines: acceptanceDigest(text) }),
      acceptancePath,
      planFiles: [acceptancePath],
      by: "tester",
      note,
      approvedAt: new Date().toISOString(),
    });
    appendLedger(root, { event: "plan.approve", branch, taskId: branch + "@legacy", approvalKind: "initial", commit: branchCommit, note, acceptanceHash: acceptanceHash.slice(0, 16) });
  `;
  return sh(repo.root, process.execPath, ["--input-type=module", "-e", script, repo.root, branch, key, acceptancePath, note, omitDigest ? "1" : ""], repo.env);
}

/**
 * 直接写一条“阶段都不带核心契约”的旧式方案级授权，用于验证旧语义仍把阶段清单绑进授权。
 * 阶段文件与清单都从任务分支上取，与 CLI 子进程看到的一致。
 */
export function legacyStagesGrant(repo, branch, file, { note = "可以，按方案实施全部阶段" } = {}) {
  const script = `
    import { createHash } from "node:crypto";
    import { execFileSync } from "node:child_process";
    import { acceptanceDigest } from ${JSON.stringify(join(PACKAGE_ROOT, "src/lib/acceptance.mjs"))};
    import { parseStages, writeGrant } from ${JSON.stringify(join(PACKAGE_ROOT, "src/plan/stages.mjs"))};
    import { appendLedger, writeRecord } from ${JSON.stringify(join(PACKAGE_ROOT, "src/lib/store.mjs"))};
    const [root, branch, file, note] = process.argv.slice(1);
    const show = (path) => execFileSync("git", ["-C", root, "show", branch + ":" + path], { encoding: "utf8" });
    const text = show(file);
    const stages = parseStages(text, file).map((item) => {
      const content = show(item.acceptance);
      return {
        id: item.id,
        title: item.title,
        branch: item.branch,
        acceptance: item.acceptance,
        acceptanceHash: createHash("sha256").update(content).digest("hex"),
        acceptanceLines: acceptanceDigest(content),
      };
    });
    writeGrant(root, {
      file,
      stagesHash: createHash("sha256").update(text).digest("hex"),
      stages,
      carrier: { branch, stage: stages[0].id },
      note,
      by: "tester",
      approvedAt: new Date().toISOString(),
    });
    // 旧记录不带契约，仍按整份验收清单绑定，所以要记下携带分支自己那份清单的指纹。
    const ownPath = ".harness/acceptance/" + branch.replace(/[^0-9A-Za-z._-]+/g, "-") + ".md";
    const ownText = show(ownPath);
    writeRecord(root, "plan", branch.replace(/[^0-9A-Za-z._-]+/g, "-"), {
      branch,
      branchCommit: execFileSync("git", ["-C", root, "rev-parse", branch], { encoding: "utf8" }).trim(),
      acceptanceHash: createHash("sha256").update(ownText).digest("hex"),
      acceptanceLines: acceptanceDigest(ownText),
      acceptancePath: ownPath,
      planFiles: [ownPath],
      by: "tester",
      note,
      approvedAt: new Date().toISOString(),
      stages: { file, stage: stages[0].id, role: "carrier" },
    });
    appendLedger(root, { event: "plan.approve", branch, taskId: branch + "@legacy", approvalKind: "initial", note, stages: file, stage: stages[0].id, role: "carrier" });
  `;
  return sh(repo.root, process.execPath, ["--input-type=module", "-e", script, repo.root, branch, file, note], repo.env);
}

/** 改写一条授权记录的字段并用临时仓库自己的密钥重新签名，模拟记录里的提交已被清理等情况。 */
export function patchPlanRecord(repo, branch, fields) {
  const key = branch.replace(/[^0-9A-Za-z._-]+/g, "-");
  const script = `
    import { readFileSync } from "node:fs";
    import { join } from "node:path";
    import { dataDir, writeRecord } from ${JSON.stringify(join(PACKAGE_ROOT, "src/lib/store.mjs"))};
    const [root, key, patch] = process.argv.slice(1);
    const file = join(dataDir(root), "plan", key + ".json");
    const record = JSON.parse(readFileSync(file, "utf8"));
    delete record.signature;
    delete record.keyId;
    writeRecord(root, "plan", key, { ...record, ...JSON.parse(patch) });
  `;
  return sh(repo.root, process.execPath, ["--input-type=module", "-e", script, repo.root, key, JSON.stringify(fields)], repo.env);
}

export function fakeReviewer(repo, structured) {
  const bin = join(repo.root, "..", "fake-claude.mjs");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import { readFileSync, appendFileSync } from "node:fs";
const prompt = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(join(repo.root, "..", "prompt.log"))}, prompt + "\\n=====\\n");
process.stdout.write(JSON.stringify({ is_error: false, total_cost_usd: 0.01, structured_output: ${JSON.stringify(structured)} }));
`,
  );
  chmodSync(bin, 0o755);
  repo.env.HARNESS_REVIEWER_BIN = bin;
  return bin;
}

/**
 * 按模型区分行为的假 claude，用来测多个评审者的回退与环境处理。
 * behaviors 的键是 --model 的值（"*" 兜底）：{ mode: "fail" | "ok", structured, message, actual }。
 * 每次调用往 calls.jsonl 追加一行：模型、参数、与端点相关的环境变量、评审者 settings 文件的内容。
 */
export function fakeClaudes(repo, behaviors = {}) {
  const dir = join(repo.root, "..");
  const bin = join(dir, "fake-claude-multi.mjs");
  const calls = join(dir, "claude-calls.jsonl");
  const behaviorFile = join(dir, "claude-behaviors.json");
  writeFileSync(behaviorFile, JSON.stringify(behaviors));
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import { readFileSync, appendFileSync, existsSync } from "node:fs";
const args = process.argv.slice(2);
const at = (flag) => args[args.indexOf(flag) + 1];
const prompt = readFileSync(0, "utf8");
const model = at("--model");
const settings = args.includes("--settings") ? at("--settings") : null;
const behaviors = JSON.parse(readFileSync(${JSON.stringify(behaviorFile)}, "utf8"));
const behavior = behaviors[model] ?? behaviors["*"] ?? { mode: "ok" };
const env = {};
for (const name of Object.keys(process.env)) {
  if (/^(ANTHROPIC_|CLAUDE_EFFORT$|CLAUDE_CODE_MAX_RETRIES$|CLAUDE_CODE_USE_|CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST$|CLAUDE_CODE_HOST_AUTH_ENV_VAR$|HARNESS_REVIEW_API_KEY$)/.test(name)) env[name] = process.env[name];
}
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({
  model, args, env, promptLength: prompt.length,
  settings: settings && existsSync(settings) ? readFileSync(settings, "utf8") : null,
}) + "\\n");
const stream = at("--output-format") === "stream-json";
const writeResult = (result) => process.stdout.write(JSON.stringify(stream ? { type: "result", ...result } : result) + (stream ? "\\n" : ""));
if (behavior.mode === "fail") {
  process.stderr.write("warning: auth source\\n");
  writeResult({ is_error: true, subtype: "error", result: behavior.message ?? "Failed to authenticate. API Error: 401" });
  process.exit(1);
}
writeResult({
  is_error: false,
  total_cost_usd: 0.01,
  structured_output: behavior.structured ?? ${JSON.stringify({ verdict: "approve", requirementFit: { rating: "met", evidence: "满足" }, engineeringQuality: { rating: "good", evidence: "无问题" }, findings: [] })},
  modelUsage: { [behavior.actual ?? model]: { inputTokens: 1, outputTokens: 1 } },
});
`,
  );
  chmodSync(bin, 0o755);
  repo.env.HARNESS_REVIEWER_BIN = bin;
  return {
    bin,
    calls() {
      return existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
    },
  };
}

/** 写入本机评审者文件（夹具自己的路径）。 */
export function writeReviewers(repo, data) {
  writeFileSync(repo.env.HARNESS_REVIEWERS_FILE, `${JSON.stringify(data, null, 2)}\n`);
  return repo.env.HARNESS_REVIEWERS_FILE;
}

/** 读某个提交的评审记录（JSON 文件，签名已由 harness 校验过，测试只看内容）。 */
export function readReviewRecord(repo, oid) {
  return JSON.parse(readFileSync(join(repo.env.HARNESS_DATA_DIR, "review", `${oid}.json`), "utf8"));
}

/** 假的 codex：记录参数、工作目录、输入与结构定义，再把给定结果写到 --output-last-message。 */
export function fakeCodex(repo, structured, { events = [] } = {}) {
  const dir = join(repo.root, "..", "fakebin");
  mkdirSync(dir, { recursive: true });
  const log = join(repo.root, "..", "codex-call.json");
  const bin = join(dir, "codex");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const at = (flag) => args[args.indexOf(flag) + 1];
const stdin = readFileSync(0, "utf8");
const schema = JSON.parse(readFileSync(at("--output-schema"), "utf8"));
writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args, cwd: process.cwd(), stdin, schema }));
writeFileSync(at("--output-last-message"), JSON.stringify(${JSON.stringify(structured)}));
if (args.includes("--json")) {
  for (const event of ${JSON.stringify(events)}) process.stdout.write(JSON.stringify(event) + "\\n");
}
`,
  );
  chmodSync(bin, 0o755);
  repo.env.PATH = `${dir}:${process.env.PATH}`;
  return log;
}

export const APPROVE = {
  verdict: "approve",
  requirementFit: { rating: "met", evidence: "满足" },
  engineeringQuality: { rating: "good", evidence: "无问题" },
  findings: [],
};

export function copyPackage() {
  const dir = mkdtempSync(join(tmpdir(), "harness-pkg-"));
  cpSync(join(PACKAGE_ROOT, "src"), join(dir, "src"), { recursive: true });
  cpSync(join(PACKAGE_ROOT, "assets"), join(dir, "assets"), { recursive: true });
  cpSync(join(PACKAGE_ROOT, "bin"), join(dir, "bin"), { recursive: true });
  cpSync(join(PACKAGE_ROOT, "package.json"), join(dir, "package.json"));
  return dir;
}

export { readFileSync };
