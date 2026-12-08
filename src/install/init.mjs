import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { git, gitOk, refExists } from "../lib/git.mjs";
import { PACKAGE_ROOT } from "../policy/resolve.mjs";
import { storeEntry, runProjectInstall } from "./install.mjs";
import { planBuiltinCopies } from "../golden/builtin.mjs";
import { managedBlockBody, packageVersion, renderManagedBlock } from "./managed.mjs";
import { parseInstallJson } from "./install-transaction.mjs";
import { PITFALL_FILE, PITFALL_HEADER } from "../pitfall/pitfall.mjs";
import { survey } from "./survey.mjs";
import { RISK_DEFAULTS, planSettings } from "../plan/plan.mjs";

function defaultConfig({ mainBranch }) {
  return {
    version: 1,
    mainBranch,
    verify: { timeoutSeconds: 1800, failFast: true },
    merge: {
      subjectPrefix: "Merge: ",
      postMergeCommand: null,
      requireEvidence: true,
      requireReview: true,
      // 交付命令共用一把合并锁；拿不到锁时最多等这么多秒再以 merge_locked 拒绝，0 表示立即拒绝。
      lockWaitSeconds: 120,
    },
    // 只放判据：哪些级别的发现阻断合并、单次评审能接受的 diff 字符数（超过时拒绝评审并给出拆分建议）、
    // 同一分支连续几轮未通过时停止自动重试并按已有授权交付；设为 0 时不设上限。
    // 用哪个评审客户端、模型、推理强度和端点是各机器自己的事，放在本机 ~/.config/harness/reviewers.json，用 harness reviewer 管理。
    review: {
      blockSeverities: ["high", "critical"],
      maxDiffChars: 300000,
      consecutiveRejects: 6,
    },
    // plan：任务分级的机械判定，plan-first 预设据此要求先有实施授权；exclude 里的文件不计入代码改动行数。
    intent: { mode: "checklist", dir: "acceptance", plan: planSettings({}) },
    governance: { confirmOnGateChange: true, gatePaths: [] },
    // risk：机械风险信号。paths 命中的改动合并前要人确认，exclude 豁免其中的文档与测试夹具；deps 命中的改动要实施授权（plan-first 预设生效时）。按项目补充路径；默认 mode 为 observe，只记录命中、不拦截，看过真实命中情况后改成 enforce 才开始执行。
    risk: { mode: "observe", paths: [...RISK_DEFAULTS.paths], deps: [...RISK_DEFAULTS.deps], exclude: [...RISK_DEFAULTS.exclude] },
    escalate: {
      triggers: ["需求有歧义且会改变行为或权限", "必要验证被既有问题阻塞", "交付设置授权范围之外的推送、远程 MR、部署或生产操作", "同一个问题连续三轮没有解决"],
    },
    env: {},
    // autoClean 默认关闭；cleanup 是删除前依次运行的命令，例如停服务、删隔离数据库。
    worktree: { autoClean: false, cleanup: [] },
    // 交付方式：local 用 harness merge 合入本地主分支；remote 用 harness submit 推送任务分支并创建 PR/MR，由平台合并。
    delivery: { mode: "local" },
  };
}

function starterPolicy() {
  return {
    version: 1,
    presets: ["secrets", "git-safety", "gate-self", "main-worktree", "plan-first"],
    disabled: [],
    rules: [
      {
        id: "branch-name",
        kind: "branch-name",
        pattern: "^(feature|fix|docs|refactor|test|chore)/[a-z0-9]+(?:-[a-z0-9]+)*$",
        example: "feature/add-policy-check",
        reason: "任务分支名称必须符合项目分支规范",
        fix: "使用类型前缀和小写 kebab-case 任务描述，例如 feature/add-policy-check",
      },
      {
        id: "commit-message",
        kind: "commit-message",
        // 提交信息规范只在这一条里定义：钩子、verify 与 review 的前置检查、status 和合并共用同一份判定。
        // 中文为主的项目把 lang 改成 "zh"，纯英文项目改成 "en"；字段说明见参考手册的“提交信息”。
        lang: "any",
        types: ["feat", "fix", "docs", "style", "refactor", "perf", "test", "build", "ci", "chore", "revert"],
        header: { maxLength: 72, noTrailingPeriod: true },
        body: { required: true, leadingBlank: true, bullets: true },
        forbidPatterns: ["^Co-Authored-By:", "^Co-authored-by:"],
        example: "feat(login): 支持短信验证码登录\n\n- 新增验证码发送与校验接口\n- 登录页增加验证码输入",
        reason: "提交信息必须符合项目提交规范",
        fix: "按示例改写：标题是“类型(范围): 描述”，空一行后每行一个“- ”开头的要点；已经提交的用 git commit --amend 或变基改写",
      },
    ],
  };
}

/**
 * 起始检查只按项目自己声明过的东西生成，探测根目录与一级子目录。
 * 推断不出真实命令的一律不生成，由 Agent 接入时对照项目补上：猜错的 gate 检查必然失败，会挡住之后每一个相关任务。
 */
export function starterVerify({ cwd = process.cwd() } = {}) {
  const dirs = projectDirs(cwd);
  const checks = [...goChecks(cwd, dirs), ...nodeChecks(cwd, dirs), ...rustChecks(cwd, dirs), ...pytestChecks(cwd, dirs)];
  // 通用起始检查：只匹配常见源码扩展名，避免文档改动也触发，从而保留仅文档的轻量路径。
  checks.push({
    id: "lint",
    // 起始占位：没有配置真实命令前记入未执行项，不能让证据显示“lint 通过”。
    tier: "extended",
    reason: "起始占位，尚未配置项目的 lint 命令",
    howToVerify: "在 .harness/verify.json 把 lint 的 cmd 改成项目实际的 lint 命令，tier 改为 gate",
    when: ["**/*.js", "**/*.ts", "**/*.tsx", "**/*.go", "**/*.py", "**/*.rs", "**/*.java", "src/**", "lib/**", "app/**"],
  });
  // 改了规则或用例的分支，在它自己的检出里按它自己的配置重放黄金任务，退化当场暴露。
  checks.push({ id: "harness-golden", tier: "gate", when: [".harness/**"], cmd: [".harness/bin/harness", "golden", "--worktree"] });
  return {
    version: 1,
    docOnly: { match: ["docs/**", "**/*.md"], exclude: [] },
    checks,
    fullSuiteTriggers: { doc: "影响范围无法限定时扩大到全量", paths: [] },
  };
}

/**
 * 参与探测的位置：根目录（""）与一级子目录。
 * 跳过隐藏目录、node_modules、被 .gitignore 忽略的目录（构建产物里常带 package.json），以及名字里有 glob 字符、写不进 when 的目录。
 */
function projectDirs(root) {
  const names = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules" && !/[*?{},\\]/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  if (names.length === 0) return [""];
  const probe = git(root, ["check-ignore", "-z", "--stdin"], { input: names.map((name) => `${name}/`).join("\0") });
  const ignored = new Set(probe.stdout.split("\0").filter(Boolean).map((rel) => rel.replace(/\/$/, "")));
  return ["", ...names.filter((name) => !ignored.has(name))];
}

const under = (dir, rel) => (dir ? `${dir}/${rel}` : rel);

/** 位于 dir 的一项 gate 检查：子目录的检查名带目录前缀，when 按 dir 改写成相对仓库根的路径；requires 由调用方给出相对仓库根的路径。 */
function located(dir, name, { when, cmd, requires }) {
  return {
    id: dir ? `${dir}-${name}` : name,
    tier: "gate",
    when: when.map((rel) => under(dir, rel)),
    ...(dir ? { cwd: dir } : {}),
    cmd,
    ...(requires ? { requires } : {}),
  };
}

/** 每个 go.mod 是一个独立模块，根目录的 ./... 不会进入子目录里的模块，所以各自生成。 */
function goChecks(root, dirs) {
  const when = ["**/*.go", "go.mod", "go.sum"];
  return dirs
    .filter((dir) => existsSync(join(root, dir, "go.mod")))
    .flatMap((dir) => [
      located(dir, "go-test", { when, cmd: ["go", "test", "-count=1", "./..."] }),
      located(dir, "go-build", { when, cmd: ["go", "build", "./..."] }),
    ]);
}

// 常见的类型检查脚本名：typecheck、create-vue 的 type-check、Turborepo 的 check-types，以及带冒号的写法。
const TYPECHECK_SCRIPTS = ["typecheck", "type-check", "check-types", "check:types", "types:check"];
const LOCKFILES = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["package-lock.json", "npm"],
  ["npm-shrinkwrap.json", "npm"],
];
const NODE_SOURCES = "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,vue,svelte}";

/** 只为 scripts 里声明了类型检查脚本的 package.json 生成，命令用项目自己的包管理器执行这个脚本。 */
function nodeChecks(root, dirs) {
  const rootManifest = readPackageJson(join(root, "package.json"));
  const workspace = Boolean(rootManifest?.workspaces) || existsSync(join(root, "pnpm-workspace.yaml"));
  // 工作区根目录有类型检查脚本时由它统管各个成员，再为成员生成会把同一批代码查两遍。
  const rootCovers = workspace && Boolean(typecheckScript(rootManifest));
  const checks = [];
  for (const dir of dirs) {
    // 工作区成员不会有自己的锁文件；自带锁文件的子目录是独立项目。
    const member = workspace && dir !== "" && !LOCKFILES.some(([file]) => existsSync(join(root, dir, file)));
    if (member && rootCovers) continue;
    const manifest = dir ? readPackageJson(join(root, dir, "package.json")) : rootManifest;
    const script = typecheckScript(manifest);
    if (!script) continue;
    const scopes = dir ? [[dir, manifest], ["", rootManifest]] : [["", manifest]];
    const manager = packageManager(root, scopes);
    // Yarn PnP 没有 node_modules，按依赖目录判定的检查会一直记为未执行，不如不生成。
    if (manager.name === "yarn" && yarnPnp(root, scopes)) continue;
    const own = under(dir, "node_modules");
    // 成员的依赖装在根目录：npm、yarn、bun 提升到根目录的 node_modules，
    // pnpm 的成员目录里只有指向根目录 .pnpm 的链接，两处都要有，除非把 node-linker 改成了 hoisted。
    const requires = !member ? [own] : manager.name === "pnpm" && !pnpmHoisted(root) ? ["node_modules", own] : ["node_modules"];
    const check = located(dir, "typecheck", {
      when: [NODE_SOURCES, "**/package.json", "**/tsconfig*.json"],
      cmd: [manager.name, "run", script],
      requires,
    });
    if (manager.lockfile) check.when.push(manager.lockfile);
    checks.push(check);
  }
  return checks;
}

const typecheckScript = (manifest) => TYPECHECK_SCRIPTS.find((name) => typeof manifest?.scripts?.[name] === "string");

/** pnpm 的 node-linker 可以写在 .npmrc，新版本也可以写在 pnpm-workspace.yaml。 */
function pnpmHoisted(root) {
  const read = (rel) => (existsSync(join(root, rel)) ? readFileSync(join(root, rel), "utf8") : "");
  return /^\s*node-linker\s*=\s*hoisted\b/m.test(read(".npmrc")) || /^\s*nodeLinker:\s*["']?hoisted\b/m.test(read("pnpm-workspace.yaml"));
}

function readPackageJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

const declaredManager = (manifest) => /^(npm|pnpm|yarn|bun)@/.exec(String(manifest?.packageManager ?? ""))?.[1];

/**
 * 依次看包自己、再看根目录：packageManager 字段优先，其次是锁文件；都没有时用 npm。
 * lockfile 是相对仓库根的锁文件路径，依赖变化时也要触发检查。
 */
function packageManager(root, scopes) {
  for (const [dir, manifest] of scopes) {
    const declared = declaredManager(manifest);
    const lock = LOCKFILES.map(([file, name]) => ({ rel: dir ? `${dir}/${file}` : file, name }))
      .filter((item) => !declared || item.name === declared)
      .find((item) => existsSync(join(root, item.rel)));
    if (declared) return { name: declared, lockfile: lock?.rel ?? null };
    if (lock) return { name: lock.name, lockfile: lock.rel };
  }
  return { name: "npm", lockfile: null };
}

/** Yarn 2 起默认 Plug'n'Play：有 .pnp.cjs，或者 .yarnrc.yml 没把 nodeLinker 改成别的；没有 .yarnrc.yml 时看声明的版本。 */
function yarnPnp(root, scopes) {
  for (const [dir] of scopes) {
    if (existsSync(join(root, dir, ".pnp.cjs")) || existsSync(join(root, dir, ".pnp.js"))) return true;
    const rc = join(root, dir, ".yarnrc.yml");
    if (existsSync(rc)) return (/^\s*nodeLinker:\s*["']?([\w-]+)/m.exec(readFileSync(rc, "utf8"))?.[1] ?? "pnp") === "pnp";
  }
  const major = scopes.map(([, manifest]) => /^yarn@(\d+)/.exec(String(manifest?.packageManager ?? ""))?.[1]).find(Boolean);
  return Number(major) >= 2;
}

/** 根目录是 Cargo workspace 时成员由根目录的 cargo test 统一测试；否则每个 Cargo.toml 各自生成。 */
function rustChecks(root, dirs) {
  const manifest = join(root, "Cargo.toml");
  const workspace = existsSync(manifest) && /^\s*\[workspace[\].]/m.test(readFileSync(manifest, "utf8"));
  // 不写 requires: cargo 自己会创建 target，要求它先存在会让全新克隆永远跳过这项检查。
  return (workspace ? [""] : dirs)
    .filter((dir) => existsSync(join(root, dir, "Cargo.toml")))
    .map((dir) => located(dir, "cargo-test", { when: ["**/*.rs", "**/Cargo.toml", "Cargo.lock"], cmd: ["cargo", "test", "--all-targets"] }));
}

/** 根目录的 pytest 会递归收集子目录里的测试，根目录有配置时不再为子目录单独生成。 */
function pytestChecks(root, dirs) {
  const found = hasPytestConfig(root) ? [""] : dirs.filter((dir) => dir && hasPytestConfig(join(root, dir)));
  return found.map((dir) => located(dir, "pytest", { when: ["**/*.py"], cmd: ["python3", "-m", "pytest", "-q"] }));
}

/**
 * 只认 pytest 自己会读的配置，避免在没装 pytest 的仓库里凭空失败。
 * setup.cfg 与 tox.ini 常常只给别的工具用，里面有 pytest 的段落才算。
 */
function hasPytestConfig(dir) {
  for (const rel of ["pytest.ini", ".pytest.ini", "pytest.toml", ".pytest.toml", "conftest.py", "tests/conftest.py"]) {
    if (existsSync(join(dir, rel))) return true;
  }
  const sections = [
    ["pyproject.toml", /^\s*\[tool\.pytest/m],
    ["setup.cfg", /^\s*\[tool:pytest\]/m],
    ["tox.ini", /^\s*\[pytest\]/m],
  ];
  return sections.some(([rel, pattern]) => existsSync(join(dir, rel)) && pattern.test(readFileSync(join(dir, rel), "utf8")));
}

/**
 * 判断主分支名。
 * 刚 git init 的仓库还没有任何提交，refs/heads 下两个分支都不存在，只能看 HEAD 指向谁；
 * 这时如果一律回落 master，就会把 main 仓库的配置写错。
 */
export function detectMainBranch(root) {
  for (const name of ["main", "master"]) {
    if (refExists(root, `refs/heads/${name}`)) return name;
  }
  const head = git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const name = head.status === 0 ? head.stdout.trim() : "";
  if (name) return name;
  // 分离头指针且没有 main/master，只能按最通用的约定起名。
  return "main";
}

function stackOf(verify) {
  const generic = new Set(["lint", "harness-golden"]);
  return verify.checks.map((check) => check.id).filter((id) => !generic.has(id));
}

function planProjectScaffolding(root, changes) {
  const pitfalls = join(root, PITFALL_FILE);
  if (changes.read(pitfalls) === null) changes.set(pitfalls, PITFALL_HEADER);
  const agents = join(root, "AGENTS.md");
  changes.set(agents, renderManagedBlock(changes.read(agents), managedBlockBody()));
}

const jsonText = (value) => `${JSON.stringify(value, null, 2)}\n`;
const GOLDEN_REL = ".harness/golden/tasks.json";

export function initProject({ cwd = process.cwd(), force = false, dryRun = false, takeOver = false } = {}) {
  return runProjectInstall({
    cwd, command: "init", force, dryRun, takeOver,
    planExtra: ({ root, changes }) => {
      const verify = starterVerify({ cwd: root });
      for (const [name, value] of Object.entries({ config: defaultConfig({ mainBranch: detectMainBranch(root) }), policy: starterPolicy(), verify })) {
        const file = join(root, ".harness", `${name}.json`);
        if (changes.read(file) === null || force) changes.set(file, jsonText(value));
      }
      const golden = join(root, GOLDEN_REL);
      if (changes.read(golden) === null) {
        changes.set(golden, jsonText({ version: 1, doc: "项目自己的黄金任务。内置用例随 harness 版本更新，同 id 的用例覆盖内置，disableBuiltin 列出要停用的内置用例 id。", tasks: [] }));
      }
      changes.mkdir(join(root, ".harness/acceptance"));
      planProjectScaffolding(root, changes);
      return { stack: stackOf(verify) };
    },
    inspect: ({ root }) => ({ report: survey({ root }) }),
  });
}

export function upgradeProject({ cwd = process.cwd(), force = false, dryRun = false } = {}) {
  return runProjectInstall({
    cwd, command: "upgrade", force, dryRun,
    planExtra: ({ root, changes }) => {
      planProjectScaffolding(root, changes);
      const file = join(root, GOLDEN_REL);
      const text = changes.read(file);
      const golden = text === null ? {} : parseInstallJson(text, file);
      if (golden.tasks !== undefined && (!Array.isArray(golden.tasks) || golden.tasks.some((task) => !task || typeof task.id !== "string"))) {
        throw new Error(`${file} 的 tasks 应是带 id 的任务数组`);
      }
      const { kept, removed, overrides } = planBuiltinCopies(golden);
      if (removed.length > 0) changes.set(file, jsonText({ ...golden, tasks: kept }));
      return { golden: { removed, overrides } };
    },
  });
}
