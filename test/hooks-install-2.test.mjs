import { describe, test } from "node:test";
import { GENERIC, assertBranchNamingGuidance, pkg, register, setup, starterChecks, starterIds } from "./hooks-shared.mjs";
import { CONFIG, commit, git, makeRepo, sh, write } from "./helpers.mjs";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { packageVersion as currentVersion } from "../src/install/managed.mjs";
import { PACKAGE_ROOT as PACKAGE_ROOT_TEST } from "./helpers.mjs";
import { managedBlockBody } from "../src/install/managed.mjs";
import { matchAny } from "../src/lib/glob.mjs";
import { createHash } from "node:crypto";
describe("安装与自检", () => {
  test("Node 起始检查只按项目声明的类型检查脚本与包管理器生成", () => {
    // 根目录的项目：包管理器看锁文件，触发路径不依赖 src/ 布局，改文档不触发
    const root = starterChecks({ "package.json": pkg({ typecheck: "tsc --noEmit" }), "pnpm-lock.yaml": "" }).typecheck;
    assert.deepEqual(root.cmd, ["pnpm", "run", "typecheck"]);
    assert.equal(root.tier, "gate");
    assert.equal(root.cwd, undefined);
    assert.deepEqual(root.requires, ["node_modules"]);
    assert.ok(matchAny("app/page.tsx", root.when) && matchAny("pnpm-lock.yaml", root.when));
    assert.equal(matchAny("docs/guide.md", root.when), false);

    // 一级子目录：检查名带目录前缀，frontend 仍叫 frontend-typecheck
    const web = starterChecks({ "web/package.json": pkg({ "type-check": "vue-tsc --noEmit" }), "web/yarn.lock": "" })["web-typecheck"];
    assert.equal(web.cwd, "web");
    assert.deepEqual(web.cmd, ["yarn", "run", "type-check"]);
    assert.deepEqual(web.requires, ["web/node_modules"]);
    assert.ok(matchAny("web/components/App.vue", web.when) && matchAny("web/yarn.lock", web.when));
    assert.equal(matchAny("api/main.ts", web.when), false);

    // packageManager 字段优先于锁文件；子目录没有声明时沿用根目录的，都没有时用 npm
    const declared = starterChecks({ "frontend/package.json": pkg({ typecheck: "tsc" }, { packageManager: "pnpm@9.0.0" }), "frontend/package-lock.json": "{}" });
    assert.deepEqual(declared["frontend-typecheck"].cmd, ["pnpm", "run", "typecheck"]);
    const inherited = starterChecks({ "package.json": pkg({}), "bun.lock": "", "frontend/package.json": pkg({ "check-types": "tsc" }) });
    assert.deepEqual(inherited["frontend-typecheck"].cmd, ["bun", "run", "check-types"]);
    assert.ok(matchAny("bun.lock", inherited["frontend-typecheck"].when));
    assert.deepEqual(starterChecks({ "frontend/package.json": pkg({ typecheck: "tsc" }) })["frontend-typecheck"].cmd, ["npm", "run", "typecheck"]);

    // 没有类型检查脚本不生成：生成了也必然失败，挡住每一个改前端的任务
    assert.deepEqual(starterIds({ "frontend/package.json": pkg({ build: "vite build" }), "frontend/package-lock.json": "{}" }), GENERIC);
    // Yarn PnP 没有 node_modules，按依赖目录判定会一直记为未执行，同样不生成
    assert.deepEqual(starterIds({ "package.json": pkg({ typecheck: "tsc" }), "yarn.lock": "", ".yarnrc.yml": "enableTelemetry: false\n" }), GENERIC);
    assert.deepEqual(starterIds({ "package.json": pkg({ typecheck: "tsc" }), "yarn.lock": "", ".yarnrc.yml": "nodeLinker: node-modules\n" }), ["typecheck", ...GENERIC]);

    // 工作区根目录有类型检查脚本时由它统管各个包，避免同一批代码查两遍
    const sub = { "web/package.json": pkg({ typecheck: "tsc" }) };
    assert.deepEqual(starterIds({ "package.json": pkg({ typecheck: "tsc -b" }, { workspaces: ["web"] }), ...sub }), ["typecheck", ...GENERIC]);
    assert.deepEqual(starterIds({ "package.json": pkg({ typecheck: "tsc -b" }), "pnpm-workspace.yaml": "packages: [web]\n", ...sub }), ["typecheck", ...GENERIC]);
    assert.deepEqual(starterIds({ "package.json": pkg({ build: "x" }), ...sub }), ["web-typecheck", ...GENERIC]);
    // 根目录没有时按成员各自生成：npm、yarn、bun 把依赖提升到根目录，成员目录常常没有自己的 node_modules
    const npmMember = starterChecks({ "package.json": pkg({ build: "x" }, { workspaces: ["web"] }), "package-lock.json": "{}", ...sub })["web-typecheck"];
    assert.deepEqual(npmMember.cmd, ["npm", "run", "typecheck"]);
    assert.equal(npmMember.cwd, "web");
    assert.deepEqual(npmMember.requires, ["node_modules"]);
    assert.ok(matchAny("package-lock.json", npmMember.when) && matchAny("web/src/a.ts", npmMember.when));
    // pnpm 的成员目录里只有指向根目录 .pnpm 的链接，两处都要有；node-linker=hoisted 时只有根目录
    const pnpmRoot = { "package.json": pkg({ build: "x" }, { packageManager: "pnpm@9.0.0" }), "pnpm-lock.yaml": "", "pnpm-workspace.yaml": "packages:\n  - web\n" };
    assert.deepEqual(starterChecks({ ...pnpmRoot, ...sub })["web-typecheck"].requires, ["node_modules", "web/node_modules"]);
    assert.deepEqual(starterChecks({ ...pnpmRoot, ".npmrc": "node-linker=hoisted\n", ...sub })["web-typecheck"].requires, ["node_modules"]);
    // 自带锁文件的子目录是独立项目，不是工作区成员，根目录统管成员时它照样生成
    const standalone = starterChecks({ ...pnpmRoot, ...sub, "web/package-lock.json": "{}" })["web-typecheck"];
    assert.deepEqual(standalone.cmd, ["npm", "run", "typecheck"]);
    assert.deepEqual(standalone.requires, ["web/node_modules"]);
    const covered = { "package.json": pkg({ typecheck: "tsc -b" }, { workspaces: ["web"] }), ...sub, "docs-site/package.json": pkg({ typecheck: "astro check" }), "docs-site/yarn.lock": "" };
    assert.deepEqual(starterIds(covered), ["typecheck", "docs-site-typecheck", ...GENERIC]);

    // 被 .gitignore 忽略的目录、隐藏目录与 node_modules 不参与探测
    const declaredElsewhere = pkg({ typecheck: "tsc" });
    assert.deepEqual(
      starterIds({ ".gitignore": "dist/\n", "dist/package.json": declaredElsewhere, ".cache/package.json": declaredElsewhere, "node_modules/package.json": declaredElsewhere }),
      GENERIC,
    );
  });
  test("Go、Rust、pytest 起始检查同样探测根目录与一级子目录", () => {
    const go = starterChecks({ "go.mod": "module x\n" });
    assert.deepEqual(go["go-test"].cmd, ["go", "test", "-count=1", "./..."]);
    assert.deepEqual(go["go-build"].cmd, ["go", "build", "./..."]);
    assert.ok(matchAny("internal/a.go", go["go-test"].when) && matchAny("go.sum", go["go-test"].when));
    const backend = starterChecks({ "backend/go.mod": "module x\n" })["backend-go-test"];
    assert.equal(backend.cwd, "backend");
    assert.ok(matchAny("backend/cmd/main.go", backend.when));
    assert.equal(matchAny("tools/main.go", backend.when), false);

    const cargo = starterChecks({ "rust/Cargo.toml": "[workspace]\n" })["rust-cargo-test"];
    assert.equal(cargo.cwd, "rust");
    assert.deepEqual(cargo.cmd, ["cargo", "test", "--all-targets"]);
    // target 由 cargo 自己创建，不能作为前置条件，否则全新克隆永远跳过这项检查
    assert.equal(cargo.requires, undefined);
    assert.equal(starterChecks({ "Cargo.toml": "[package]\n" })["cargo-test"].cwd, undefined);
    // 根目录是 Cargo workspace 时成员由根目录统一测试
    assert.deepEqual(starterIds({ "Cargo.toml": '[workspace]\nmembers = ["core"]\n', "core/Cargo.toml": "[package]\n" }), ["cargo-test", ...GENERIC]);

    // 只认 pytest 自己会读的配置：只用来写元数据的 setup.cfg 不算
    assert.deepEqual(starterIds({ "app/main.py": "print(1)\n" }), GENERIC);
    assert.deepEqual(starterIds({ "setup.cfg": "[metadata]\nname = x\n" }), GENERIC);
    assert.deepEqual(starterIds({ "setup.cfg": "[tool:pytest]\naddopts = -q\n" }), ["pytest", ...GENERIC]);
    assert.deepEqual(starterIds({ "tox.ini": "[pytest]\n" }), ["pytest", ...GENERIC]);
    assert.equal(starterChecks({ "pyproject.toml": "[tool.pytest.ini_options]\n" }).pytest.tier, "gate");
    const api = starterChecks({ "api/tests/conftest.py": "" })["api-pytest"];
    assert.equal(api.cwd, "api");
    assert.ok(matchAny("api/app/main.py", api.when));
    // 根目录的 pytest 会递归收集子目录，不再为子目录单独生成
    assert.deepEqual(starterIds({ "pytest.ini": "[pytest]\n", "api/tests/conftest.py": "" }), ["pytest", ...GENERIC]);
  });
  test("只有文档的项目只保留通用检查，不再写入示例检查", () => {
    assert.deepEqual(starterIds({ "README.md": "demo\n" }), GENERIC);
  });
  test("包内只有一份版本号，版本目录清单覆盖源码、资源与入口", () => {
    // 版本号只来自 package.json；两份来源迟早对不上。
    const root = PACKAGE_ROOT_TEST;
    assert.equal(existsSync(join(root, "VERSION")), false, "包根目录不应再有 VERSION 文件");    const repo = setup();
    const manifest = JSON.parse(readFileSync(join(repo.env.HARNESS_STORE, currentVersion(), "MANIFEST.json"), "utf8"));
    assert.equal(manifest.version, currentVersion());
    assert.ok(Object.keys(manifest.files).some((rel) => rel.startsWith("src/")), "应包含源码");
    assert.ok(Object.keys(manifest.files).some((rel) => rel.startsWith("assets/")), "应包含资源");
    assert.ok(Object.keys(manifest.files).includes("bin/harness.mjs"), "应包含入口");
  });
  test("init 不把内置黄金任务拷进项目，开箱按内置用例全部通过", () => {
    const repo = makeRepo({ install: false, project: { ".harness/config.json": null, ".harness/policy.json": null, ".harness/verify.json": null } });
    register(repo);
    assert.equal(repo.rawCli("init").status, 0);
    const project = JSON.parse(readFileSync(join(repo.root, ".harness/golden/tasks.json"), "utf8"));
    assert.deepEqual(project.tasks, [], "项目文件只放项目自己的用例");
    const builtin = JSON.parse(readFileSync(join(PACKAGE_ROOT_TEST, "assets/golden/builtin.json"), "utf8")).tasks;
    assert.ok(builtin.length >= 10, "内置用例随版本分发");
    const golden = repo.rawCli("golden", "--worktree");
    assert.equal(golden.status, 0, golden.stdout + golden.stderr);
    assert.match(golden.stdout, /PASS g04-recursive-delete/);
    assert.match(golden.stdout, /PASS g17-plan-first/);
    assert.match(golden.stdout, /PASS g16-main-worktree-merge-only/, "新项目默认启用主 Worktree 隔离并重放对应用例");
  });
  test("项目自己的黄金任务与内置用例一起重放", () => {
    const repo = setup({
      project: {
        ".harness/golden/tasks.json": {
          version: 1,
          tasks: [{ id: "p01-own", title: "项目自己的用例", kind: "policy", steps: [{ kind: "shell", command: "rm -rf build", expect: "deny" }] }],
        },
      },
    });
    const golden = repo.cli("golden");
    assert.equal(golden.status, 0, golden.stdout + golden.stderr);
    assert.match(golden.stdout, /PASS p01-own/);
    assert.match(golden.stdout, /PASS g04-recursive-delete/);
  });
  test("项目里同 id 的用例覆盖内置用例，输出里标明", () => {
    const repo = setup({
      project: {
        ".harness/golden/tasks.json": {
          version: 1,
          tasks: [{ id: "g04-recursive-delete", kind: "policy", steps: [{ kind: "shell", command: "rm -rf build", expect: "allow" }] }],
        },
      },
    });
    const golden = repo.cli("golden");
    assert.notEqual(golden.status, 0);
    assert.match(golden.stdout, /FAIL g04-recursive-delete.*覆盖内置/);
    assert.match(golden.stdout, /步骤 1 期望 allow，实际 deny/);
  });
  test("disableBuiltin 停用内置用例，输出里记为跳过并说明原因", () => {
    const repo = setup({
      project: {
        ".harness/policy.json": { version: 1, presets: ["secrets", "git-safety", "gate-self"], disabled: ["shell-recursive-delete"], rules: [] },
        ".harness/golden/tasks.json": { version: 1, disableBuiltin: ["g04-recursive-delete"], tasks: [] },
      },
    });
    const golden = repo.cli("golden");
    assert.equal(golden.status, 0, golden.stdout + golden.stderr);
    assert.match(golden.stdout, /SKIP g04-recursive-delete.*项目停用/);
  });
  test("启用可选预设后，使用自定义分支命名也能重放对应的黄金任务", () => {
    const presets = ["secrets", "git-safety", "gate-self", "main-worktree", "plan-first"];
    const rules = [{ id: "team-branch-name", kind: "branch-name", pattern: "^team/ABC-[0-9]+$", reason: "按工单命名", fix: "使用 team/ABC- 工单前缀" }];
    const repo = makeRepo({ project: { ".harness/policy.json": { version: 1, presets, disabled: [], rules } } });
    register(repo);
    const golden = repo.cli("golden");
    assert.equal(golden.status, 0, golden.stdout + golden.stderr);
    assert.match(golden.stdout, /PASS g16-main-worktree-merge-only/);
    assert.match(golden.stdout, /PASS g17-plan-first/);
    assert.doesNotMatch(golden.stdout, /跳过/);
  });
  test("改坏规则后黄金任务能发现退化", () => {
    const repo = makeRepo();
    register(repo);
    // 关掉递归删除规则，g04 应当失败。
    const policy = JSON.parse(readFileSync(join(repo.root, ".harness/policy.json"), "utf8"));
    policy.disabled = [...(policy.disabled ?? []), "shell-recursive-delete"];
    writeFileSync(join(repo.root, ".harness/policy.json"), `${JSON.stringify(policy, null, 2)}\n`);
    commit(repo.root, "chore: 关闭规则\n\n- 测试用\n- 验证黄金任务");
    const golden = repo.cli("golden");
    assert.notEqual(golden.status, 0);
    assert.match(golden.stdout, /FAIL g04/);
  });
  test("黄金任务的检查计划选中写错的 gate 检查时失败，并说明原因", () => {
    const repo = makeRepo();
    register(repo);
    const verify = JSON.parse(readFileSync(join(repo.root, ".harness/verify.json"), "utf8"));
    // unit 漏写 cmd：以前被静默跳过，g11 照样通过。
    verify.checks = verify.checks.map(({ cmd, ...check }) => (check.id === "unit" ? check : { ...check, ...(cmd ? { cmd } : {}) }));
    writeFileSync(join(repo.root, ".harness/verify.json"), `${JSON.stringify(verify, null, 2)}\n`);
    commit(repo.root, "chore: 漏写命令\n\n- 测试用\n- 验证黄金任务");
    const golden = repo.cli("golden");
    assert.notEqual(golden.status, 0);
    assert.match(golden.stdout, /FAIL g11/);
    assert.match(golden.stdout, /检查 unit 配置无效: gate 检查没有可执行的 cmd/);
  });
  test("doctor 报告各项状态，已信任的客户端不再标为待验证", () => {
    const repo = setup();
    const result = repo.cli("doctor");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\[ok\] client:claude: PreToolUse 与收尾检查 Stop 配置已接入/);
    assert.match(result.stdout, /\[ok\] client:codex: PreToolUse 与收尾检查 Stop 已接入且已信任/);
    assert.match(result.stdout, /client:dsh/);
    const clients = [...result.stdout.matchAll(/client:(claude|codex|dsh|antigravity)/g)].map((match) => match[1]);
    assert.deepEqual(clients, ["claude", "codex", "dsh", "antigravity"]);
  });
  test("Codex 钩子未信任时 doctor 明确要求先批准", () => {
    const repo = makeRepo({ trustCodex: false });
    register(repo);
    const result = repo.cli("doctor");
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /尚未信任/);
  });
});
