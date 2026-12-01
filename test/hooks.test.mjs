import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { commit, CONFIG, copyPackage, git, makeRepo, sh, write, writeReview } from "./helpers.mjs";
import { PACKAGE_ROOT as PACKAGE_ROOT_TEST } from "./helpers.mjs";
import { starterVerify } from "../src/install/init.mjs";
import { OPTIONS } from "../src/install/optional.mjs";
import { managedBlockBody, packageVersion as currentVersion } from "../src/install/managed.mjs";
import { matchAny } from "../src/lib/glob.mjs";
import { checkRecord } from "../src/lib/store.mjs";

let repos = [];
afterEach(() => {
  for (const repo of repos) repo.cleanup();
  repos = [];
});
function setup(opts = {}) {
  const repo = makeRepo(opts);
  repos.push(repo);
  return repo;
}

// 起始检查在临时 git 仓库里生成：被忽略的目录要按 .gitignore 判定。
const GENERIC = ["lint", "harness-golden"];
let stackDirs = [];
afterEach(() => {
  for (const dir of stackDirs) rmSync(dir, { recursive: true, force: true });
  stackDirs = [];
});
function starterVerifyFor(files) {
  const dir = mkdtempSync(join(tmpdir(), "harness-stack-"));
  stackDirs.push(dir);
  sh(dir, "git", ["init", "-q"]);
  for (const [rel, content] of Object.entries(files)) write(dir, rel, content);
  return starterVerify({ cwd: dir });
}
const starterChecks = (files) => Object.fromEntries(starterVerifyFor(files).checks.map((check) => [check.id, check]));
const starterIds = (files) => starterVerifyFor(files).checks.map((check) => check.id);
const pkg = (scripts, extra = {}) => JSON.stringify({ name: "demo", scripts, ...extra });

const BASIC = "feat(demo): 增加示例\n\n- 增加一个文件\n- 补充说明";
// 私钥类文件用常量拼出来，避免命令文本里出现完整扩展名而触发密钥保护规则。
const SECRET_FILE = `config/server.${"pem"}`;

function assertBranchNamingGuidance(repo) {
  const core = readFileSync(join(repo.root, ".harness/rules/core.md"), "utf8");
  const naming = core.match(/(?:^|\n)## 分支命名\n([\s\S]*?)(?=\n## |$)/)?.[1];
  assert.ok(naming, "项目规则包含分支命名指引");
  assert.match(naming, /`\.harness\/policy\.json`.*`branch-name`/);
  assert.doesNotMatch(naming, /类型采用|项目已有明确的分支命名规则时优先遵循/, "规则正文不再单独维护命名要求或承诺自然语言优先");
  const agents = readFileSync(join(repo.root, "AGENTS.md"), "utf8");
  const block = agents.slice(agents.indexOf("<!-- harness:start -->"), agents.indexOf("<!-- harness:end -->"));
  assert.doesNotMatch(block, /分支命名|branch-name/, "分支命名指引由 core.md 与 harness.md 承载");
  const workflow = readFileSync(join(repo.root, ".harness/rules/harness.md"), "utf8");
  assert.match(workflow, /`\.harness\/policy\.json`.*`branch-name`/);
}

describe("git 层钩子", () => {
  test("pre-commit 拦住写密钥文件", () => {
    // 在任务分支验证：主分支上的提交会先被引用保护拦下，看不到 pre-commit 的判定。
    const repo = setup();
    git(repo.root, "checkout", "-q", "-b", "task/secret");
    write(repo.root, SECRET_FILE, "-----BEGIN PRIVATE KEY-----\n");
    // 强制加入被忽略的私钥文件，模拟“已经暂存即将提交”的真实场景。
    git(repo.root, "add", "-f", SECRET_FILE);
    const before = git(repo.root, "rev-parse", "--short", "HEAD");
    const result = sh(repo.root, "git", ["commit", "-q", "-m", BASIC], { ...repo.env });
    assert.equal(git(repo.root, "rev-parse", "--short", "HEAD"), before, "提交不应成功");
    assert.match(result.stderr, /密钥|已拦截/);
  });

  test("pre-commit 拦住迁移里的触发器", () => {
    const repo = setup({
      project: {
        ".harness/policy.json": {
          version: 1,
          presets: ["git-safety"],
          rules: [
            {
              id: "no-trigger",
              kind: "content-forbid",
              paths: ["migrations/**/*.sql"],
              patterns: ["create\\s+trigger\\b"],
              reason: "禁止触发器",
              fix: "放到应用层",
            },
          ],
        },
      },
    });
    git(repo.root, "checkout", "-q", "-b", "task/trigger");
    write(repo.root, "migrations/001.sql", "CREATE TRIGGER t AFTER INSERT ON a FOR EACH ROW SET @x=1;\n");
    git(repo.root, "add", "-A");
    const result = sh(repo.root, "git", ["commit", "-q", "-m", BASIC], repo.env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /禁止触发器/);
  });

  test("commit-msg 拦住不合规的提交信息", () => {
    const repo = setup();
    git(repo.root, "checkout", "-q", "-b", "task/msg");
    write(repo.root, "a.txt", "a\n");
    git(repo.root, "add", "-A");
    const bad = sh(repo.root, "git", ["commit", "-q", "-m", "update code"], repo.env);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /提交信息/);
    const good = sh(repo.root, "git", ["commit", "-q", "-m", BASIC], repo.env);
    assert.equal(good.status, 0, good.stderr);
  });

  test("commit-msg 拦住共同作者行", () => {
    const repo = setup();
    write(repo.root, "a.txt", "a\n");
    git(repo.root, "add", "-A");
    const result = sh(repo.root, "git", ["commit", "-q", "-m", `${BASIC}\n\nCo-Authored-By: X <x@y>`], repo.env);
    assert.notEqual(result.status, 0);
  });

  test("引用保护拒绝直接更新主分支，应急开关可放行", () => {
    const repo = setup();
    git(repo.root, "checkout", "-q", "-b", "task/a");
    write(repo.root, "a.txt", "a\n");
    git(repo.root, "add", "-A");
    git(repo.root, "commit", "-q", "-m", BASIC);
    const target = git(repo.root, "rev-parse", "task/a");
    git(repo.root, "checkout", "-q", "main");
    const refused = sh(repo.root, "git", ["update-ref", "refs/heads/main", target], repo.env);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /只允许由 harness merge 更新/);
    const allowed = sh(repo.root, "git", ["update-ref", "refs/heads/main", target], { ...repo.env, HARNESS_MAIN_BYPASS: "1" });
    assert.equal(allowed.status, 0, allowed.stderr);
  });

  test("pack-refs 与 gc 整理主分支引用时放行，主分支提交保持不变", () => {
    const repo = setup();
    const head = git(repo.root, "rev-parse", "refs/heads/main");
    const looseMain = join(repo.root, ".git/refs/heads/main");
    assert.ok(existsSync(looseMain), "夹具里主分支起初是松散引用");
    const packed = sh(repo.root, "git", ["pack-refs", "--all"], repo.env);
    assert.equal(packed.status, 0, packed.stderr);
    assert.doesNotMatch(packed.stderr, /拒绝直接更新/);
    assert.equal(existsSync(looseMain), false, "两个阶段都放行，松散副本被清掉");
    assert.match(readFileSync(join(repo.root, ".git/packed-refs"), "utf8"), new RegExp(`^${head} refs/heads/main$`, "m"));
    assert.equal(git(repo.root, "rev-parse", "refs/heads/main"), head);

    // gc 内部也会整理引用：先让主分支再成为松散引用，确认 gc 不再被钩子拦下。
    git(repo.root, "checkout", "-q", "-b", "task/gc");
    write(repo.root, "gc.txt", "gc\n");
    git(repo.root, "add", "-A");
    git(repo.root, "commit", "-q", "-m", BASIC);
    git(repo.root, "checkout", "-q", "main");
    assert.equal(sh(repo.root, "git", ["update-ref", "refs/heads/main", git(repo.root, "rev-parse", "task/gc")], { ...repo.env, HARNESS_MAIN_BYPASS: "1" }).status, 0);
    const moved = git(repo.root, "rev-parse", "refs/heads/main");
    const gc = sh(repo.root, "git", ["gc", "-q"], repo.env);
    assert.equal(gc.status, 0, gc.stderr);
    assert.doesNotMatch(gc.stderr, /拒绝直接更新|aborted by hook/);
    assert.equal(git(repo.root, "rev-parse", "refs/heads/main"), moved);
  });

  test("不带旧值删除主分支被拒绝，删除再重建不能绕过合并令牌", () => {
    const repo = setup();
    const original = git(repo.root, "rev-parse", "refs/heads/main");
    git(repo.root, "checkout", "-q", "-b", "task/evil");
    write(repo.root, "evil.txt", "evil\n");
    git(repo.root, "add", "-A");
    git(repo.root, "commit", "-q", "-m", BASIC);
    const evil = git(repo.root, "rev-parse", "task/evil");
    git(repo.root, "checkout", "-q", "--detach");
    const mainNow = () => sh(repo.root, "git", ["rev-parse", "--verify", "--quiet", "refs/heads/main"], repo.env).stdout.trim();
    const attempt = (label, cwd, args, input) => {
      const refused = sh(cwd, "git", args, repo.env, input);
      assert.notEqual(refused.status, 0, `${label} 应被拒绝`);
      assert.match(refused.stderr, /只允许由 harness merge 更新/, label);
      assert.equal(mainNow(), original, `${label} 不能删掉主分支`);
      const recreated = sh(repo.root, "git", ["update-ref", "refs/heads/main", evil], repo.env);
      assert.notEqual(recreated.status, 0, `${label} 之后不能把主分支改到未经合并的提交`);
      assert.equal(mainNow(), original);
    };

    // 钩子对这些删除收到的是全零旧值、全零新值，要按引用当前值判断。
    attempt("松散引用 update-ref -d", repo.root, ["update-ref", "-d", "refs/heads/main"]);
    attempt("update-ref --stdin delete", repo.root, ["update-ref", "--stdin"], "delete refs/heads/main\n");
    const linked = join(repo.root, "..", "linked-delete");
    git(repo.root, "worktree", "add", "-q", "-b", "task/linked", linked, "main");
    git(linked, "checkout", "-q", "--detach");
    attempt("Linked Worktree 里 branch -D main", linked, ["branch", "-D", "main"]);
    assert.equal(sh(repo.root, "git", ["pack-refs", "--all"], repo.env).status, 0);
    assert.equal(existsSync(join(repo.root, ".git/refs/heads/main")), false);
    attempt("已打包后 update-ref -d", repo.root, ["update-ref", "-d", "refs/heads/main"]);

    // 应急开关仍可放行删除；主分支不存在时删除它没有可保护的内容。
    const bypass = { ...repo.env, HARNESS_MAIN_BYPASS: "1" };
    assert.equal(sh(repo.root, "git", ["update-ref", "-d", "refs/heads/main"], bypass).status, 0);
    assert.equal(mainNow(), "");
    assert.equal(sh(repo.root, "git", ["update-ref", "-d", "refs/heads/main"], repo.env).status, 0, "删除不存在的主分支不拦");
    assert.equal(sh(repo.root, "git", ["update-ref", "refs/heads/main", original], bypass).status, 0);
  });

  test("目标不变的维护放行不能被用来回退、删除或重写主分支", () => {
    const repo = setup();
    const first = git(repo.root, "rev-parse", "refs/heads/main");
    git(repo.root, "checkout", "-q", "-b", "task/c");
    write(repo.root, "c.txt", "c\n");
    git(repo.root, "add", "-A");
    git(repo.root, "commit", "-q", "-m", BASIC);
    git(repo.root, "checkout", "-q", "main");
    const bypass = { ...repo.env, HARNESS_MAIN_BYPASS: "1" };
    assert.equal(sh(repo.root, "git", ["update-ref", "refs/heads/main", git(repo.root, "rev-parse", "task/c")], bypass).status, 0);
    const second = git(repo.root, "rev-parse", "refs/heads/main");

    // 重写成同一个提交：没有变化，放行。
    const same = sh(repo.root, "git", ["update-ref", "refs/heads/main", second], repo.env);
    assert.equal(same.status, 0, same.stderr);

    // 松散引用时回退或带旧值删除：仍要拒绝。
    for (const args of [["update-ref", "-d", "refs/heads/main", second], ["update-ref", "refs/heads/main", first], ["update-ref", "refs/heads/main", first, second]]) {
      const refused = sh(repo.root, "git", args, repo.env);
      assert.notEqual(refused.status, 0, args.join(" "));
      assert.match(refused.stderr, /只允许由 harness merge 更新/);
      assert.equal(git(repo.root, "rev-parse", "refs/heads/main"), second, `${args.join(" ")} 不能改动主分支`);
    }

    // 主分支已打包、没有松散副本时回退或带旧值删除：同样拒绝，打包状态不能成为绕过入口。
    assert.equal(sh(repo.root, "git", ["pack-refs", "--all"], repo.env).status, 0);
    assert.equal(existsSync(join(repo.root, ".git/refs/heads/main")), false);
    for (const args of [["update-ref", "refs/heads/main", first], ["update-ref", "-d", "refs/heads/main", second]]) {
      const refused = sh(repo.root, "git", args, repo.env);
      assert.notEqual(refused.status, 0, `已打包后 ${args.join(" ")}`);
      assert.match(refused.stderr, /只允许由 harness merge 更新/);
      assert.equal(git(repo.root, "rev-parse", "refs/heads/main"), second, `已打包后 ${args.join(" ")} 不能改动主分支`);
    }

    // 打包条目与松散副本同时指向同一提交时，删除的钩子输入与 pack-refs 清理松散副本相同，必须仍被拒绝。
    write(repo.root, ".git/refs/heads/main", `${second}\n`);
    assert.match(readFileSync(join(repo.root, ".git/packed-refs"), "utf8"), new RegExp(`^${second} refs/heads/main$`, "m"));
    const both = sh(repo.root, "git", ["update-ref", "-d", "refs/heads/main", second], repo.env);
    assert.notEqual(both.status, 0, both.stderr);
    assert.match(both.stderr, /只允许由 harness merge 更新/);
    assert.equal(git(repo.root, "rev-parse", "refs/heads/main"), second);

    // 同一事务里先“重写成同值”再改目标，也不能借道放行。
    const batch = sh(repo.root, "git", ["update-ref", "--stdin"], repo.env, `start\nupdate refs/heads/main ${second}\nprepare\ncommit\n`);
    assert.equal(batch.status, 0, batch.stderr);
    const smuggled = sh(repo.root, "git", ["update-ref", "--stdin"], repo.env, `update refs/heads/main ${first} ${second}\n`);
    assert.notEqual(smuggled.status, 0);
    assert.equal(git(repo.root, "rev-parse", "refs/heads/main"), second);
  });

  test("任务分支上的提交不受引用保护影响", () => {
    const repo = setup();
    git(repo.root, "checkout", "-q", "-b", "task/b");
    write(repo.root, "b.txt", "b\n");
    git(repo.root, "add", "-A");
    const result = sh(repo.root, "git", ["commit", "-q", "-m", BASIC], repo.env);
    assert.equal(result.status, 0, result.stderr);
  });
});

describe("安装与自检", () => {
  test("install 生成 shim、三处 git 钩子与三个客户端配置", () => {
    const repo = setup();
    assert.ok(existsSync(join(repo.root, ".harness/bin/harness")));
    const hooksDir = join(repo.root, ".git/hooks");
    for (const name of ["pre-commit", "commit-msg", "reference-transaction"]) {
      assert.match(readFileSync(join(hooksDir, name), "utf8"), /# harness:hook/, name);
    }
    assert.match(readFileSync(join(repo.root, ".agents/hooks.json"), "utf8"), /\.harness\/bin\/harness.*hook --client antigravity/);
    assert.match(readFileSync(join(repo.root, ".claude/settings.json"), "utf8"), /\.harness\/bin\/harness.*hook --client claude/);
    assert.match(readFileSync(join(repo.root, ".codex/hooks.json"), "utf8"), /\.harness\/bin\/harness.*hook --client codex/);
    // 入口入库，Linked Worktree 检出后直接可用。
    assert.equal(git(repo.root, "ls-files", ".harness/bin/harness"), ".harness/bin/harness");
  });

  test("重装 Codex 钩子保留其他工具的条目，--take-over 才移除", () => {
    const repo = setup();
    const file = join(repo.root, ".codex/hooks.json");
    const config = JSON.parse(readFileSync(file, "utf8"));
    config.hooks.PreToolUse.unshift({ matcher: "Bash", hooks: [{ type: "command", command: "other-guard" }] });
    config.hooks.PostToolUse = [{ matcher: "*", hooks: [{ type: "command", command: "other-log" }] }];
    writeFileSync(file, JSON.stringify(config));

    assert.equal(repo.cli("install").status, 0);
    const kept = JSON.parse(readFileSync(file, "utf8")).hooks;
    const commands = (entries) => entries.flatMap((entry) => entry.hooks.map((hook) => hook.command));
    assert.ok(commands(kept.PreToolUse).includes("other-guard"));
    assert.equal(commands(kept.PreToolUse).filter((command) => /hook --client codex/.test(command)).length, 1, "harness 条目只有一份");
    assert.deepEqual(commands(kept.PostToolUse), ["other-log"]);

    assert.equal(repo.cli("install", "--take-over").status, 0);
    const taken = JSON.parse(readFileSync(file, "utf8")).hooks;
    assert.ok(!commands(taken.PreToolUse).includes("other-guard"));
    assert.deepEqual(commands(taken.PostToolUse), ["other-log"], "接管只动拦截，不动其他事件");
  });

  test("init 会写出配置、规则与托管块，且可重复执行", () => {
    const repo = setup({ install: false, project: { ".harness/config.json": null, ".harness/policy.json": null, ".harness/verify.json": null } });
    const first = repo.rawCli("init");
    assert.equal(first.status, 0, first.stderr);
    for (const rel of [".harness/config.json", ".harness/policy.json", ".harness/verify.json", ".harness/rules/core.md", ".harness/rules/harness.md", ".harness/rules/method-backfill-tests.md", ".harness/templates/spec.md", ".harness/templates/test-backfill.md", ".harness/managed-files.json"]) {
      assert.ok(existsSync(join(repo.root, rel)), rel);
    }
    const backfill = readFileSync(join(repo.root, ".harness/rules/method-backfill-tests.md"), "utf8");
    for (const pattern of [/完整的只读盘点/, /按.*风险.*排序/s, /单元、集成与 E2E/, /不修改生产代码/, /既有失败只阻塞相关候选/, /独立候选继续/, /覆盖率只作辅助证据/]) {
      assert.match(backfill, pattern, `补测方法应包含: ${pattern}`);
    }
    const managed = JSON.parse(readFileSync(join(repo.root, ".harness/managed-files.json"), "utf8"));
    assert.equal(managed.version, 1);
    assert.match(managed.files["rules/core.md"], /^[a-f0-9]{64}$/);
    assert.match(managed.files["templates/test-backfill.md"], /^[a-f0-9]{64}$/);
    const agents = readFileSync(join(repo.root, "AGENTS.md"), "utf8");
    assert.match(agents, /harness:start/);
    assert.match(agents, /本项目的门禁由 harness 管理，以下要求适用于所有任务，不得跳过：/);
    assert.doesNotMatch(agents, /合并成功后清理任务 Worktree/);
    // 托管块只放每次任务都要遵守的硬性要求；产品使用方式与协作职责写在 core.md，不重复进每个项目的 AGENTS.md。
    const block = agents.slice(agents.indexOf("<!-- harness:start -->"), agents.indexOf("<!-- harness:end -->"));
    assert.doesNotMatch(block, /合并后保留任务 Worktree|harness worktree clean/, "未启用 Worktree 的项目不应收到清理规则");
    for (const pattern of [/日常语言/, /固定话术/, /不要求用户/, /Agent 按项目规则准备任务分支/, /验收证据、最终合并状态/]) {
      assert.doesNotMatch(block, pattern, `托管块不应包含: ${pattern}`);
    }
    for (const pattern of [/\.harness\/rules\/core\.md/, /先判断任务分级/, /直接实施也必须先写简短验收清单/, /最初提出需求或回答澄清问题都不算/, /先红后绿/, /harness merge --branch/, /轮次长短、耗时与上下文大小都不是停下的理由/]) {
      assert.match(block, pattern, `托管块应保留: ${pattern}`);
    }
    const rules = readFileSync(join(repo.root, ".harness/rules/harness.md"), "utf8");
    assert.match(rules, /## 收尾：清理任务 Worktree/);
    assert.match(rules, /harness worktree clean/);
    assert.match(rules, /汇报里写一行代码评审的评审者，照抄 `harness status`/, "交付汇报要求写评审者摘要");
    assert.match(rules, /摘要里的端点域名只写在对用户的汇报里/, "端点域名不进外发内容");
    assert.match(rules, /交出方案时，把命令首行“方案评审完成:”之后的评审者摘要/, "方案评审在交出方案时汇报评审者");
    // 自审放在提交之后、verify 之前：自审改出的新提交会让已有证据与评审作废。
    assert.match(rules, /提交后、`harness verify` 之前按 `method-review\.md` 自审/, "一次任务写明自审的时机");
    const review = readFileSync(join(repo.root, ".harness/rules/method-review.md"), "utf8");
    for (const pattern of [/交付前自审放在提交之后、`harness verify` 之前/, /合并前验收清单每条都对应到测试、命令输出或已登记的外部证据/, /`commit-message` 规则把关/, /`git status` 洁净/, /diff 之外的调用方、配置、文档和测试夹具/, /沿实际 diff、调用方和相关数据流核对适用的安全项/, /命令、SQL、路径、URL、反序列化或 HTML/, /权限边界与敏感信息/, /无关类别无需逐项填写/, /适用但未检查的标 `not_evaluated`/, /自审结论不交给独立评审/]) {
      assert.match(review, pattern, `method-review.md 的自审清单应包含: ${pattern}`);
    }
    const core = readFileSync(join(repo.root, ".harness/rules/core.md"), "utf8");
    assert.match(core, /直接实施的任务也必须先写验收清单/, "小任务同样要有验收依据");
    assert.match(core, /不需要另写 spec\.md 与 plan\.md，也不新增实施授权/, "小任务的轻量清单不扩大方案与授权要求");
    assert.doesNotMatch(core, /直接实施的任务也建议写验收清单/, "验收清单不再是小任务的可选建议");
    assert.match(core, /遗留仓库.*补齐.*测试.*\[遗留补测\]\(method-backfill-tests\.md\)/, "core.md 按场景路由补测方法");
    assert.match(core, /提交后、验证前按\[需求与工程双维评审\]\(method-review\.md\)自审/, "core.md 写明自审的时机");
    assert.doesNotMatch(core, /交付前自审，按验收清单/, "自审与交付时给出验收证据分成两条");
    // 评审者汇报要求写进每次任务都读的 core.md：只放在 harness.md 时，升级发生在会话中途或会话没重读 harness.md 就会漏。
    assert.match(core, /交付汇报必须带一行代码评审的评审者，照抄 `harness merge`、`harness submit` 日志或 `harness status` 里“评审者”之后的摘要/, "core.md 直接写明汇报评审者的要求");
    assert.match(core, /格式与端点域名限制见 `harness\.md` 的交付流程/, "core.md 指向 harness.md 的格式细则");
    // 二次执行不覆盖已有配置
    writeFileSync(join(repo.root, ".harness/config.json"), JSON.stringify({ version: 1, mainBranch: "main", marker: "保留" }, null, 2));
    const second = repo.rawCli("init");
    assert.equal(second.status, 0, second.stderr);
    assert.match(readFileSync(join(repo.root, ".harness/config.json"), "utf8"), /保留/);
  });

  test("init 分发 UI 与跨平台规则包并纳入场景路由和托管清单", () => {
    const repo = setup({ install: false, project: { ".harness/config.json": null, ".harness/policy.json": null, ".harness/verify.json": null } });
    const result = repo.rawCli("init");
    assert.equal(result.status, 0, result.stderr);
    const files = [
      ".harness/rules/method-ui-visual.md",
      ".harness/rules/method-cross-platform.md",
      ".harness/templates/visual-contract.md",
      ".harness/templates/platform-matrix.md",
    ];
    for (const rel of files) assert.ok(existsSync(join(repo.root, rel)), rel);
    const core = readFileSync(join(repo.root, ".harness/rules/core.md"), "utf8");
    assert.match(core, /页面、组件.*\[UI 视觉验收\]\(method-ui-visual\.md\)/);
    assert.match(core, /多平台支持.*\[跨平台兼容\]\(method-cross-platform\.md\)/);
    const ui = readFileSync(join(repo.root, ".harness/rules/method-ui-visual.md"), "utf8");
    for (const pattern of [/不从当前实现反推目标/, /可访问角色、名称和可见文本/, /功能 E2E 通过不等于视觉对齐/, /不设置通用像素阈值/, /保存当前截图.*不能.*通过/s, /键盘/, /自动化.*评分.*不等于.*可用性/s, /not_evaluated/]) {
      assert.match(ui, pattern, `UI 规则应包含: ${pattern}`);
    }
    const platform = readFileSync(join(repo.root, ".harness/rules/method-cross-platform.md"), "utf8");
    for (const pattern of [/不默认支持全部操作系统/, /模拟.*真实.*不能互替/s, /不用 skip/, /最终交付形态/, /not_evaluated/]) {
      assert.match(platform, pattern, `跨平台规则应包含: ${pattern}`);
    }
    const managed = JSON.parse(readFileSync(join(repo.root, ".harness/managed-files.json"), "utf8"));
    for (const rel of ["rules/method-ui-visual.md", "rules/method-cross-platform.md", "templates/visual-contract.md", "templates/platform-matrix.md"]) {
      assert.match(managed.files[rel], /^[a-f0-9]{64}$/, rel);
    }
    for (const rel of files) rmSync(join(repo.root, rel));
    const upgraded = repo.rawCli("upgrade");
    assert.equal(upgraded.status, 0, upgraded.stderr);
    for (const rel of files) assert.ok(existsSync(join(repo.root, rel)), `升级恢复 ${rel}`);
  });

  test("init 默认启用主 Worktree 隔离且关闭自动清理，升级不替旧项目开启隔离", () => {
    const repo = setup({ install: false, project: { ".harness/config.json": null, ".harness/policy.json": null, ".harness/verify.json": null } });
    const result = repo.rawCli("init");
    assert.equal(result.status, 0, result.stderr);
    const policyFile = join(repo.root, ".harness/policy.json");
    const config = JSON.parse(readFileSync(join(repo.root, ".harness/config.json"), "utf8"));
    assert.equal(config.worktree.autoClean, false);
    assert.ok(JSON.parse(readFileSync(policyFile, "utf8")).presets.includes("main-worktree"));

    const existing = JSON.parse(readFileSync(policyFile, "utf8"));
    existing.presets = existing.presets.filter((name) => name !== "main-worktree");
    write(repo.root, ".harness/policy.json", `${JSON.stringify(existing, null, 2)}\n`);
    const upgraded = repo.rawCli("upgrade");
    assert.equal(upgraded.status, 0, upgraded.stderr);
    assert.ok(!JSON.parse(readFileSync(policyFile, "utf8")).presets.includes("main-worktree"));
  });

  test("init 生成默认分支命名 policy 并分发统一指引", () => {
    const projectRules = "# 项目规范\n\n分支统一采用 team/ABC-123 格式。\n";
    const repo = setup({
      install: false,
      project: { ".harness/config.json": null, ".harness/policy.json": null, ".harness/verify.json": null },
      files: { "AGENTS.md": projectRules },
    });
    const result = repo.rawCli("init");
    assert.equal(result.status, 0, result.stderr);
    const policy = JSON.parse(readFileSync(join(repo.root, ".harness/policy.json"), "utf8"));
    const rule = policy.rules.find((item) => item.kind === "branch-name");
    assert.ok(rule, "init 在 policy.json 中定义分支命名规则");
    assert.equal(rule.id, "branch-name");
    assert.ok(new RegExp(rule.pattern).test(rule.example), "默认示例符合生成的规则");
    for (const type of ["feature", "fix", "docs", "refactor", "test", "chore"]) {
      assert.ok(new RegExp(rule.pattern).test(`${type}/123-policy-check`), `默认规则允许 ${type}`);
    }
    assertBranchNamingGuidance(repo);
    assert.ok(readFileSync(join(repo.root, "AGENTS.md"), "utf8").startsWith(`${projectRules}\n`), "已有项目规范原样保留在托管块之外");
  });

  test("托管块写出没有机械判定的分级条件，机械条件交给 core.md 与 verify --plan", () => {
    const block = managedBlockBody();
    for (const pattern of [/在第一条回复里说明判断和依据/, /分析、评审、诊断类请求保持只读/, /需求已明确的小优化、小迭代或缺陷修复/, /不改库表、对外接口契约与数据兼容性，预计代码改动少于 500 行（测试、文档与锁文件不计）的，直接实施/, /阈值、依赖清单与敏感路径的条件以 `core\.md` 为准/, /^  不满足或拿不准时先探索/m, /harness verify --plan/]) {
      assert.match(block, pattern, `托管块应包含: ${pattern}`);
    }
    // 访问控制属于业务逻辑，由澄清与评审把关，不作为分级条件。
    assert.doesNotMatch(block, /接口契约、权限/, "分级条件不含权限");
    const core = readFileSync(join(PACKAGE_ROOT_TEST, "assets/rules/core.md"), "utf8");
    assert.match(core, /^- 不改库表结构与迁移，不改对外接口契约与数据兼容性。$/m, "core.md 的分级条件不含权限");
    // 机械条件由 core.md 与 verify --plan 判定，托管块再复述一遍容易与规则不一致。
    for (const pattern of [/intent\.plan\.maxLines/, /risk\.(mode|paths|deps)/, /observe/]) {
      assert.doesNotMatch(block, pattern, `托管块不应复述机械条件: ${pattern}`);
    }
  });

  test("规则、模板与托管块写清授权后自主修订的同一条分界，不再要求改清单先取得同意", () => {
    const read = (rel) => readFileSync(join(PACKAGE_ROOT_TEST, rel), "utf8");
    const core = read("assets/rules/core.md");
    assert.match(core, /先方案后实施的任务一律在方案目录里写唯一的 `contract\.md`，授权只绑定这份核心契约；没有契约时不能记录授权/);
    assert.match(core, /核心契约范围内，Agent 按实施中的实际情况自主修订验收清单、行为说明与实施方案，不停下等确认/);
    assert.match(core, /可以自主修订：细化、加严或新增验收条目，换用等价或更强的验证方式，调整实现路径与技术方案，修正方案中的事实错误/);
    assert.match(core, /必须改核心契约并由人重新确认：改变用户目标或交付结果，删除或放宽验收底线，删除必需证据，扩大权限（新增依赖、外部写入、库表或数据迁移、破坏对外兼容、不可逆操作）/);
    assert.match(core, /确需改核心契约时不要停下来等：先按新判断继续实施/);
    assert.match(core, /交付汇报原样附上 `harness merge` 或 `status --handoff` 输出的“授权后修订摘要”/);

    const workflow = read("assets/rules/harness.md");
    assert.doesNotMatch(workflow, /之后要改清单，先向用户说明改动并取得同意/, "不能与契约任务可持续修订的规则冲突");
    assert.match(workflow, /首次记录授权时方案目录里必须有 `contract\.md`，否则 `approve` 拒绝/);
    assert.match(workflow, /契约变化后授权标记为待确认：实施照常继续/);
    assert.match(workflow, /授权时没有契约的旧记录仍绑定整份验收清单/);
    assert.match(workflow, /阶段文件里每个阶段都要有 `contract` 字段/);

    const planning = read("assets/rules/method-design-planning.md");
    assert.match(planning, /内部技术方案写进实施方案，不写进契约/);
    assert.match(planning, /在“授权后修订”章节记一行：改动、类型（细化 \/ 加严 \/ 新增 \/ 删除 \/ 放宽 \/ 实现调整）、理由、证据/);

    const contract = read("assets/templates/contract.md");
    assert.doesNotMatch(contract, /技术方案：/, "契约模板不再要求写内部技术方案");
    assert.match(contract, /用户可见的重要交互选择/);
    assert.doesNotMatch(contract, /<!--\s*harness:evidence\s+id="[^"<]+"/, "模板示例不能是可解析的真实声明，避免被照抄成无效证据");
    assert.match(contract, /approve 会拒绝记录授权/);
    assert.match(read("assets/templates/plan.md"), /^## 授权后修订$/m);

    assert.match(managedBlockBody(), /授权只绑定核心契约 `contract\.md`；契约范围内按实际情况修订验收清单与方案，不停下确认/);
  });

  test("托管块只保留通用上报规则，具体情形由规则与项目配置承载", () => {
    const block = managedBlockBody();
    assert.match(block, /需要人决定的阻塞先 `harness escalate open` 上报/);
    assert.match(block, /只差用户同意实施或人工确认时，说明要人做什么后结束，不用上报/);
    assert.doesNotMatch(block, /需要停下时先/, "不能把交方案、等确认也划进上报");
    assert.doesNotMatch(block, /授权后连续实施到完成/, "连续执行只在后文完整说明一次");
    assert.doesNotMatch(block, /需要人决定的阻塞（|收尾检查会拦下/);
    const core = readFileSync(join(PACKAGE_ROOT_TEST, "assets/rules/core.md"), "utf8");
    const rules = readFileSync(join(PACKAGE_ROOT_TEST, "assets/rules/harness.md"), "utf8");
    for (const text of [core, rules]) {
      assert.match(text, /escalate\.triggers/);
      assert.match(text, /不自动触发/);
    }
  });

  test("澄清先查证，仅对无法自行获得的关键信息提问，不扩大授权", () => {
    const core = readFileSync(join(PACKAGE_ROOT_TEST, "assets/rules/core.md"), "utf8");
    const method = readFileSync(join(PACKAGE_ROOT_TEST, "assets/rules/method-requirements.md"), "utf8");
    assert.match(core, /明确.*契约.*技术实现.*兼容性.*失败处理/);
    assert.match(core, /无法自行获得.*影响结果.*才询问/);
    assert.doesNotMatch(core, /行为、权限、兼容性或失败语义的未决问题须经用户确认/);
    assert.match(method, /可用资料、工具和相关入口/);
    assert.match(method, /推断和假设/);
    for (const text of [core, method]) {
      assert.match(text, /产品语义/);
      assert.match(text, /权限/);
      assert.match(text, /不.*扩大.*授权/);
    }
  });

  test("授权内的步骤不向用户征询是否继续，压缩或续接后沿用已有分级与授权", () => {
    // 压缩后托管块仍在上下文里，core.md 不一定会重读，所以约束同时写进托管块。
    const block = managedBlockBody();
    assert.match(block, /实现、提交、验证、按评审意见修改和交付直接执行，不以提问或选项征询是否继续/);
    assert.match(block, /上下文压缩或续接已有任务后，沿用已确定的分级与授权/);
    const core = readFileSync(join(PACKAGE_ROOT_TEST, "assets/rules/core.md"), "utf8");
    assert.match(core, /不把命令清单交给用户逐条运行，也不以提问或选项征询是否继续/);
    assert.match(core, /上下文压缩或续接已有任务时，沿用已确定的分级与授权，不因此重新分级或重新征询授权/);
    const rules = readFileSync(join(PACKAGE_ROOT_TEST, "assets/rules/harness.md"), "utf8");
    assert.match(rules, /不需要用户安排，也不向用户征询是否修复/);
    // 规则对所有编程智能体通用，不写某个客户端的提问工具名。
    for (const text of [block, core, rules]) {
      assert.doesNotMatch(text, /request_user_input|AskUserQuestion/);
    }
  });

  test("init 在没有任何提交的新仓库上按 HEAD 判断主分支名", () => {
    const repo = setup({ install: false, project: { ".harness/config.json": null, ".harness/policy.json": null, ".harness/verify.json": null } });
    // 删掉分支等价于刚 git init：refs/heads 下没有任何分支，只有 HEAD 指向 main。
    git(repo.root, "update-ref", "-d", "refs/heads/main");
    assert.equal(git(repo.root, "symbolic-ref", "--short", "HEAD"), "main");

    const result = repo.rawCli("init");
    assert.equal(result.status, 0, result.stderr);
    assert.match(readFileSync(join(repo.root, ".harness/config.json"), "utf8"), /"mainBranch": "main"/);
  });

  test("配置里的主分支名与仓库实际不符时给出明确提示", () => {
    const repo = setup({ project: { ".harness/config.json": { ...CONFIG, mainBranch: "master" } } });
    const status = repo.cli("status", "--branch", "main");
    assert.equal(status.status, 1);
    assert.match(status.stderr, /只有 main/);
  });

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
    repos.push(repo);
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
    repos.push(repo);
    const golden = repo.cli("golden");
    assert.equal(golden.status, 0, golden.stdout + golden.stderr);
    assert.match(golden.stdout, /PASS g16-main-worktree-merge-only/);
    assert.match(golden.stdout, /PASS g17-plan-first/);
    assert.doesNotMatch(golden.stdout, /跳过/);
  });

  test("改坏规则后黄金任务能发现退化", () => {
    const repo = makeRepo();
    repos.push(repo);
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
    repos.push(repo);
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
    repos.push(repo);
    const result = repo.cli("doctor");
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /尚未信任/);
  });

  test("Linked Worktree 的 Codex 钩子未登记但主 Worktree 已信任且钩子内容一致时，doctor 不报失败", () => {
    const repo = setup();
    const linked = join(repo.root, "..", "linked-task");
    git(repo.root, "worktree", "add", "-q", "-b", "task/codex-trust", linked, "main");
    const result = sh(linked, join(linked, ".harness/bin/harness"), ["doctor"], repo.env);
    assert.equal(result.status, 0, result.stdout);
    assert.match(result.stdout, /\[\?\] client:codex: .*随主 Worktree/);
    assert.doesNotMatch(result.stdout, /\[!!\] client:codex/);
  });

  test("Linked Worktree 与主 Worktree 的 Codex 钩子都未信任时，doctor 仍报尚未信任", () => {
    const repo = setup({ trustCodex: false });
    const linked = join(repo.root, "..", "linked-task");
    git(repo.root, "worktree", "add", "-q", "-b", "task/codex-trust", linked, "main");
    const result = sh(linked, join(linked, ".harness/bin/harness"), ["doctor"], repo.env);
    assert.match(result.stdout, /\[!!\] client:codex: 钩子已接入但尚未信任/);
  });

  test("已安装版本内容被改动时 doctor 报错", () => {
    const repo = setup();
    const file = join(repo.env.HARNESS_STORE, `${currentVersion()}/src/policy/engine.mjs`);
    writeFileSync(file, `${readFileSync(file, "utf8")}\n// 被改动\n`);
    const result = repo.cli("doctor");
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /内容被改动|内容与清单一致/);
  });

  test("升级预览与执行都拒绝本地修改的托管规则，显式 force 才覆盖", () => {
    const repo = setup();
    const file = join(repo.root, ".harness/rules/core.md");
    write(repo.root, ".harness/rules/core.md", "# 项目本地修改\n");
    const before = readFileSync(file, "utf8");
    const preview = repo.cli("upgrade", "--dry-run");
    assert.equal(preview.status, 1, preview.stdout + preview.stderr);
    assert.match(preview.stdout, /冲突.*\.harness\/rules\/core\.md/);
    assert.match(preview.stdout, /--force/);
    assert.equal(readFileSync(file, "utf8"), before, "预览不修改冲突文件");
    const refused = repo.cli("upgrade");
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /托管文件冲突[\s\S]*\.harness\/rules\/core\.md/);
    assert.match(refused.stderr, /由人在自己的终端执行：\.harness\/bin\/harness upgrade --force/);
    assert.equal(readFileSync(file, "utf8"), before, "普通升级不覆盖本地修改");
    const forced = repo.cli("upgrade", "--force");
    assert.equal(forced.status, 0, forced.stderr);
    assert.equal(readFileSync(file, "utf8"), readFileSync(join(PACKAGE_ROOT_TEST, "assets/rules/core.md"), "utf8"));
  });

  test("旧项目没有托管清单时按已安装版本识别本地修改", () => {
    const repo = setup();
    rmSync(join(repo.root, ".harness/managed-files.json"), { force: true });
    write(repo.root, ".harness/rules/core.md", "# 旧项目本地规则\n");
    const result = repo.cli("upgrade", "--dry-run");
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /冲突.*\.harness\/rules\/core\.md/);
  });

  test("旧项目托管文件未改时无需 force 即可补齐清单", () => {
    const repo = setup();
    rmSync(join(repo.root, ".harness/managed-files.json"), { force: true });
    const result = repo.cli("upgrade");
    assert.equal(result.status, 0, result.stderr);
    const manifest = JSON.parse(readFileSync(join(repo.root, ".harness/managed-files.json"), "utf8"));
    assert.equal(manifest.version, 1);
    assert.match(manifest.files["rules/core.md"], /^[a-f0-9]{64}$/);
  });

  test("托管规则是符号链接时拒绝跟随，force 也只替换链接本身", () => {
    const repo = setup();
    const outside = join(repo.root, "..", "outside-rule.md");
    const file = join(repo.root, ".harness/rules/core.md");
    writeFileSync(outside, "不能改的外部文件\n");
    rmSync(file);
    symlinkSync(outside, file);
    const refused = repo.cli("upgrade");
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /符号链接/);
    assert.equal(readFileSync(outside, "utf8"), "不能改的外部文件\n");
    const forced = repo.cli("upgrade", "--force");
    assert.equal(forced.status, 0, forced.stderr);
    assert.equal(lstatSync(file).isSymbolicLink(), false);
    assert.equal(readFileSync(outside, "utf8"), "不能改的外部文件\n");
  });

  test("force 也不会穿过符号链接父目录", () => {
    const repo = setup();
    const rules = join(repo.root, ".harness/rules");
    const outside = join(repo.root, "..", "outside-rules");
    mkdirSync(outside);
    rmSync(rules, { recursive: true });
    symlinkSync(outside, rules, "dir");
    const result = repo.cli("upgrade", "--force");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /父目录是符号链接/);
    assert.equal(existsSync(join(outside, "core.md")), false);
  });

  test("升级分发 policy 指引并保留项目规范、配置与分支", () => {
    const prefix = "# 项目规范\n\n分支统一采用 team/ABC-123 格式。\n\n";
    const suffix = "\n\n## 发布规范\n\n发布分支采用 release/版本号。\n";
    const repo = setup({ files: { "AGENTS.md": `${prefix}<!-- harness:start -->\n旧托管块\n<!-- harness:end -->${suffix}` } });
    git(repo.root, "checkout", "-q", "-b", "task/existing-branch");
    const oldRule = "# 旧规则\n";
    write(repo.root, ".harness/rules/core.md", oldRule);
    const manifestFile = join(repo.root, ".harness/managed-files.json");
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
    manifest.files["rules/core.md"] = createHash("sha256").update(oldRule).digest("hex");
    write(repo.root, ".harness/managed-files.json", `${JSON.stringify(manifest, null, 2)}\n`);
    const configs = ["config.json", "policy.json", "verify.json"];
    const before = configs.map((file) => readFileSync(join(repo.root, ".harness", file), "utf8"));
    const refs = git(repo.root, "for-each-ref", "--format=%(refname):%(objectname)");
    const result = repo.cli("upgrade");
    assert.equal(result.status, 0, result.stderr);
    assertBranchNamingGuidance(repo);
    assert.deepEqual(configs.map((file) => readFileSync(join(repo.root, ".harness", file), "utf8")), before, "升级保留全部 JSON 配置");
    const agents = readFileSync(join(repo.root, "AGENTS.md"), "utf8");
    assert.ok(agents.startsWith(prefix), "托管块之前的项目规范原样保留");
    assert.ok(agents.endsWith(suffix), "托管块之后的项目规范原样保留");
    assert.doesNotMatch(agents, /旧托管块/);
    assert.equal(git(repo.root, "branch", "--show-current"), "task/existing-branch");
    assert.equal(git(repo.root, "for-each-ref", "--format=%(refname):%(objectname)"), refs, "升级不重命名或改写已有分支");
  });

  test("升级移除项目里与内置完全相同的旧副本，改过的用例保留并提示", () => {
    const repo = setup();
    const builtin = JSON.parse(readFileSync(join(PACKAGE_ROOT_TEST, "assets/golden/builtin.json"), "utf8")).tasks;
    const identical = builtin.find((task) => task.id === "g01-secret-read-denied");
    const stale = { ...builtin.find((task) => task.id === "g02-secret-write-denied"), steps: [{ kind: "write", path: ".env", expect: "deny" }] };
    const own = { id: "p01-own", kind: "policy", steps: [{ kind: "shell", command: "rm -rf build", expect: "deny" }] };
    const file = join(repo.root, ".harness/golden/tasks.json");
    write(repo.root, ".harness/golden/tasks.json", `${JSON.stringify({ version: 1, tasks: [identical, stale, own] }, null, 2)}\n`);
    const result = repo.cli("upgrade");
    assert.equal(result.status, 0, result.stderr);
    const after = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(after.tasks.map((task) => task.id), ["g02-secret-write-denied", "p01-own"]);
    assert.match(result.stdout, /g01-secret-read-denied/, "说明移除了哪些旧副本");
    assert.match(result.stdout, /覆盖内置.*g02-secret-write-denied/s);
  });

  test("升级不动没有内置副本的黄金任务文件", () => {
    const repo = setup();
    const file = join(repo.root, ".harness/golden/tasks.json");
    const own = { id: "p01-own", kind: "policy", steps: [{ kind: "shell", command: "rm -rf build", expect: "deny" }] };
    write(repo.root, ".harness/golden/tasks.json", `${JSON.stringify({ version: 1, tasks: [own] })}\n`);
    const before = readFileSync(file, "utf8");
    const result = repo.cli("upgrade");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(file, "utf8"), before);
    assert.doesNotMatch(result.stdout, /覆盖内置/);
  });
});

describe("客户端钩子入口", () => {
  const payload = (command, cwd) => JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd });

  test("claude 入口：拒绝退出码 2，放行退出码 0", () => {
    const repo = setup();
    const deny = sh(repo.root, join(repo.root, ".harness/bin/harness"), ["hook", "--client", "claude"], repo.env, payload("git stash", repo.root));
    assert.equal(deny.status, 2);
    assert.match(deny.stderr, /正确做法/);
    const allow = sh(repo.root, join(repo.root, ".harness/bin/harness"), ["hook", "--client", "claude"], repo.env, payload("git status", repo.root));
    assert.equal(allow.status, 0);
  });

  test("codex 入口：拒绝时输出 permissionDecision", () => {
    const repo = setup();
    const output = sh(repo.root, join(repo.root, ".harness/bin/harness"), ["hook", "--client", "codex"], repo.env, payload("rm -rf build", repo.root));
    const parsed = JSON.parse(output.stdout);
    assert.equal(parsed.hookSpecificOutput.permissionDecision, "deny");
    assert.match(parsed.hookSpecificOutput.permissionDecisionReason, /正确做法/);
  });

  test("dsh 入口：同样载荷也能拒绝", () => {
    const repo = setup();
    const input = JSON.stringify({ name: "bash", arguments: { command: `cat ${SECRET_FILE}` } });
    const output = sh(repo.root, join(repo.root, ".harness/bin/harness"), ["hook", "--client", "dsh"], repo.env, input);
    assert.equal(output.status, 2);
    assert.match(output.stderr, /密钥|已拦截/);
  });

  test("三个客户端对同一操作判定一致", () => {
    const repo = setup();
    const cases = [
      [{ name: "bash", arguments: { command: "git stash" } }, { tool_name: "Bash", tool_input: { command: "git stash" } }],
      [{ name: "bash", arguments: { command: "git status" } }, { tool_name: "Bash", tool_input: { command: "git status" } }],
      [{ name: "write", arguments: { file_path: SECRET_FILE, content: "x" } }, { tool_name: "Write", tool_input: { file_path: SECRET_FILE, content: "x" } }],
    ];
    for (const [dshPayload, claudePayload] of cases) {
      const dshOut = sh(repo.root, join(repo.root, ".harness/bin/harness"), ["hook", "--client", "dsh"], repo.env, JSON.stringify(dshPayload));
      const claudeOut = sh(repo.root, join(repo.root, ".harness/bin/harness"), ["hook", "--client", "claude"], repo.env, JSON.stringify({ ...claudePayload, cwd: repo.root }));
      assert.equal((dshOut.status !== 0) === (claudeOut.status !== 0), true, JSON.stringify(claudePayload));
    }
  });

  test("无效输入按失败处理，不放行", () => {
    const repo = setup();
    const output = sh(repo.root, join(repo.root, ".harness/bin/harness"), ["hook", "--client", "claude"], repo.env, "not json");
    assert.equal(output.status, 2);
  });
});

describe("status 与 uninstall", () => {
  test("status 指出还差哪几步", () => {
    const repo = setup();
    repo.branch("task/a", { "src/a.js": "x\n" });
    const none = repo.cli("status", "--branch", "task/a");
    assert.equal(none.status, 1);
    assert.match(none.stdout, /缺验证证据/);
    assert.match(none.stdout, /缺独立评审/);

    assert.equal(repo.cli("verify", "--branch", "task/a").status, 0);
    const half = repo.cli("status", "--branch", "task/a");
    assert.equal(half.status, 1);
    assert.match(half.stdout, /缺独立评审/);
    assert.doesNotMatch(half.stdout, /缺验证证据/);

    const head = git(repo.root, "rev-parse", "task/a");
    writeReview(repo, head, "approve");
    const ready = repo.cli("status", "--branch", "task/a");
    assert.equal(ready.status, 0, ready.stdout);
    assert.match(ready.stdout, /可以合并/);
  });

  test("status 给出验收清单的真实位置与有无，intent.mode 为 required 时缺清单算阻塞", () => {
    const repo = setup();
    repo.branch("task/a", { "src/a.js": "x\n" });
    assert.match(repo.cli("status", "--branch", "task/a").stdout, /\[!!\] acceptance: 没有验收清单 \.harness\/acceptance\/task-a\.md：评审只评工程质量/);
    repo.branch("task/b", { "src/b.js": "x\n", ".harness/acceptance/task-b.md": "- 验收\n" });
    assert.match(repo.cli("status", "--branch", "task/b").stdout, /\[ok\] acceptance: 验收清单 \.harness\/acceptance\/task-b\.md 已随任务分支提交/);

    const strict = setup({ project: { ".harness/config.json": { ...CONFIG, intent: { mode: "required", dir: "acceptance" } } } });
    strict.branch("task/c", { "src/c.js": "x\n" });
    const status = strict.cli("status", "--branch", "task/c");
    assert.match(status.stdout, /\[FAIL\] acceptance: 缺少验收清单 \.harness\/acceptance\/task-c\.md：intent\.mode 为 required，没有清单不能合并/);
    assert.match(status.stdout, /缺验收清单/);
  });

  test("status 提示门禁改动待确认", () => {
    const repo = setup();
    repo.branch("task/g", {
      "src/a.js": "x\n",
      ".harness/policy.json": `${JSON.stringify({ version: 1, presets: ["secrets"], disabled: [], rules: [] }, null, 2)}\n`,
    });
    assert.equal(repo.cli("verify", "--branch", "task/g").status, 0);
    writeReview(repo, git(repo.root, "rev-parse", "task/g"), "approve");
    const status = repo.cli("status", "--branch", "task/g");
    assert.equal(status.status, 1);
    assert.match(status.stdout, /门禁改动待确认/);
  });

  test("uninstall 移除生成物并保留项目配置", () => {
    const repo = setup();
    const dry = repo.cli("uninstall", "--dry-run");
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /git 钩子 pre-commit/);
    // dry-run 不应真的删掉东西
    assert.ok(existsSync(join(repo.root, ".harness/bin/harness")));

    const real = repo.cli("uninstall");
    assert.equal(real.status, 0, real.stderr);
    assert.equal(existsSync(join(repo.root, ".harness/bin")), false);
    assert.equal(existsSync(join(repo.root, ".harness/dsh-plugin")), false);
    assert.ok(existsSync(join(repo.root, ".harness/policy.json")), "项目配置应保留");
    assert.equal(readFileSync(join(repo.root, "AGENTS.md"), "utf8").includes("harness:start"), false);
    const preCommit = readFileSync(join(repo.root, ".git/hooks/pre-commit"), "utf8");
    assert.equal(preCommit.includes("# harness:hook"), false);
  });

  test("uninstall --purge 连 .harness 一起删", () => {
    const repo = setup();
    const result = repo.cli("uninstall", "--purge");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(repo.root, ".harness")), false);
  });
});

describe("证据密钥", () => {
  test("轮换后旧证据给出明确原因，重跑即恢复", () => {
    const repo = setup();
    repo.branch("task/k", { "src/a.js": "x\n" });
    assert.equal(repo.cli("verify", "--branch", "task/k").status, 0);

    // 不带 --yes 只预览，不能真的换掉密钥
    const keyFile = join(repo.keyDir, "evidence.key");
    const original = readFileSync(keyFile, "utf8");
    const preview = repo.cli("key", "rotate");
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /由人在自己的终端执行：\.harness\/bin\/harness key rotate --yes/);
    assert.equal(readFileSync(keyFile, "utf8"), original);

    const rotated = repo.cli("key", "rotate", "--yes");
    assert.equal(rotated.status, 0, rotated.stderr);
    assert.match(rotated.stdout, /已轮换证据密钥/);
    assert.notEqual(readFileSync(keyFile, "utf8"), original);
    assert.equal(readdirSync(join(repo.keyDir, "retired")).length, 1, "旧密钥应移入 retired/");

    const status = repo.cli("status", "--branch", "task/k");
    assert.equal(status.status, 1);
    assert.match(status.stdout, /另一把密钥签发/);
    assert.match(status.stdout, /harness verify --branch/);
    assert.match(repo.cli("key", "status").stdout, /由另一把密钥签发 1 条/);

    assert.equal(repo.cli("verify", "--branch", "task/k").status, 0);
    assert.doesNotMatch(repo.cli("status", "--branch", "task/k").stdout, /缺验证证据/);
  });

  test("密钥丢失时说明旧记录作废，重跑会生成新密钥", () => {
    const repo = setup();
    repo.branch("task/k", { "src/a.js": "x\n" });
    assert.equal(repo.cli("verify", "--branch", "task/k").status, 0);
    rmSync(join(repo.keyDir, "evidence.key"));

    const status = repo.cli("status", "--branch", "task/k");
    assert.match(status.stdout, /缺少证据密钥/);
    assert.match(status.stdout, /会生成新密钥/);
    const doctor = repo.cli("doctor");
    assert.notEqual(doctor.status, 0);
    assert.match(doctor.stdout, /key: 缺少证据密钥/);

    assert.equal(repo.cli("verify", "--branch", "task/k").status, 0);
    assert.ok(existsSync(join(repo.keyDir, "evidence.key")));
    assert.doesNotMatch(repo.cli("status", "--branch", "task/k").stdout, /缺验证证据/);
  });

  test("密钥格式不正确时拒绝使用，不静默签名", () => {
    const repo = setup();
    repo.branch("task/k", { "src/a.js": "x\n" });
    writeFileSync(join(repo.keyDir, "evidence.key"), "short\n");
    const verified = repo.cli("verify", "--branch", "task/k");
    assert.notEqual(verified.status, 0);
    assert.match(verified.stderr, /格式不正确/);
    const status = repo.cli("key", "status");
    assert.equal(status.status, 1);
    assert.match(status.stdout, /不可用/);
  });

  test("未知记录类型的恢复提示不重复拼接运行与生成", () => {
    const repo = setup();
    const previous = process.env.HARNESS_KEY_DIR;
    process.env.HARNESS_KEY_DIR = repo.keyDir;
    try {
      // attestation 与 submit 已经进入 RECORD_KINDS，能给出具体重跑命令；这里用仍不认识的两类记录验证兜底文案。
      for (const kind of ["experiment-note", "adhoc-marker"]) {
        const result = checkRecord({ kind, key: "broken", signature: "0".repeat(64) }, kind, "broken");
        assert.equal(result.ok, false);
        assert.equal(result.code, "signature");
        assert.match(result.reason, new RegExp(`重新生成 ${kind} 记录`));
        assert.doesNotMatch(result.reason, /重新运行 重新生成/);
      }
      for (const kind of ["attestation", "submit"]) {
        const result = checkRecord({ kind, key: "broken", signature: "0".repeat(64) }, kind, "broken");
        assert.equal(result.code, "signature");
        assert.match(result.reason, /重新运行 harness (attest|submit)/);
      }
    } finally {
      if (previous === undefined) delete process.env.HARNESS_KEY_DIR;
      else process.env.HARNESS_KEY_DIR = previous;
    }
  });

  test("密钥对其他用户可读时 doctor 报错", () => {
    const repo = setup();
    chmodSync(join(repo.keyDir, "evidence.key"), 0o644);
    const doctor = repo.cli("doctor");
    assert.notEqual(doctor.status, 0);
    assert.match(doctor.stdout, /其他用户可读/);
  });
});

describe("多 Worktree 与已有钩子", () => {
  // 按 settings.json 里登记的命令原样执行一次，等价于 Claude Code 调用钩子。
  function runClaudeSetting(root, env, payload) {
    const settings = JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8"));
    const command = settings.hooks.PreToolUse.at(-1).hooks[0].command;
    return sh(root, "sh", ["-c", command], { ...env, CLAUDE_PROJECT_DIR: root }, JSON.stringify(payload));
  }

  test("新建的 Linked Worktree 不用重新安装就能拦截与校验提交", () => {
    const repo = setup();
    const wt = join(repo.root, "..", "wt");
    git(repo.root, "worktree", "add", "-q", "-b", "task/wt", wt);
    assert.ok(existsSync(join(wt, ".harness/bin/harness")), "入口应随仓库检出");

    const denied = runClaudeSetting(wt, repo.env, { tool_name: "Bash", tool_input: { command: "git stash" }, cwd: wt });
    assert.equal(denied.status, 2, denied.stderr);
    assert.match(denied.stderr, /已拦截/);

    write(wt, SECRET_FILE, "-----BEGIN PRIVATE KEY-----\n");
    git(wt, "add", "-f", SECRET_FILE, repo.env);
    const committed = sh(wt, "git", ["commit", "-q", "-m", BASIC], repo.env);
    assert.notEqual(committed.status, 0, "Linked Worktree 里的提交也要经过 harness");
    assert.match(committed.stderr, /密钥|已拦截/);
  });

  test("已有钩子提前退出时 harness 检查仍会执行", () => {
    const repo = setup({ install: false });
    // 模拟 husky 一类的钩子：没有前端改动就直接 exit 0。
    write(repo.root, ".git/hooks/pre-commit", "#!/bin/sh\nexit 0\n");
    chmodSync(join(repo.root, ".git/hooks/pre-commit"), 0o755);
    assert.equal(repo.rawCli("install").status, 0);
    const hook = readFileSync(join(repo.root, ".git/hooks/pre-commit"), "utf8");
    assert.ok(hook.indexOf("# harness:hook") < hook.indexOf("exit 0"), "harness 块必须排在原有内容之前");

    git(repo.root, "checkout", "-q", "-b", "task/early-exit");
    write(repo.root, SECRET_FILE, "-----BEGIN PRIVATE KEY-----\n");
    git(repo.root, "add", "-f", SECRET_FILE);
    const result = sh(repo.root, "git", ["commit", "-q", "-m", BASIC], repo.env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /密钥|已拦截/);
  });

  test("reference-transaction 原有脚本仍能读到标准输入，主分支仍受保护", () => {
    const repo = setup({ install: false });
    const capture = join(repo.root, "..", "ref-input.log");
    write(repo.root, ".git/hooks/reference-transaction", `#!/bin/sh\ncat >> ${JSON.stringify(capture)}\n`);
    chmodSync(join(repo.root, ".git/hooks/reference-transaction"), 0o755);
    assert.equal(repo.rawCli("install").status, 0);

    git(repo.root, "branch", "side");
    assert.match(readFileSync(capture, "utf8"), /refs\/heads\/side/, "原有脚本应收到完整输入");

    git(repo.root, "checkout", "-q", "side");
    write(repo.root, "a.txt", "a\n");
    git(repo.root, "add", "-A");
    git(repo.root, "commit", "-q", "-m", BASIC);
    const target = git(repo.root, "rev-parse", "side");
    const refused = sh(repo.root, "git", ["update-ref", "refs/heads/main", target], repo.env);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /只允许由 harness merge 更新/);
  });

  test("重复安装替换旧版追加在末尾的钩子块", () => {
    const repo = setup();
    const file = join(repo.root, ".git/hooks/pre-commit");
    // 旧版本把块追加在末尾且没有结束标记。
    writeFileSync(file, "#!/bin/sh\necho original\n# harness:hook pre-commit\nold-command || exit $?\n");
    assert.equal(repo.cli("install").status, 0);
    const text = readFileSync(file, "utf8");
    assert.equal(text.split("# harness:hook pre-commit").length, 2, "只应保留一个块");
    assert.doesNotMatch(text, /old-command/);
    assert.match(text, /echo original/);
  });

  test("项目全局忽略 bin/ 时入口仍能入库", () => {
    // Go 项目常见的 bin/ 忽略规则会连带忽略 .harness/bin/。
    const repo = setup({ install: false, files: { ".gitignore": "bin/\n*.log\n" } });
    assert.equal(repo.rawCli("install").status, 0);
    const ignored = sh(repo.root, "git", ["check-ignore", "-q", ".harness/bin/harness"], repo.env);
    assert.notEqual(ignored.status, 0, "入口不应再被忽略");
    assert.equal(sh(repo.root, "git", ["check-ignore", "-q", "bin/app"], repo.env).status, 0, "项目自己的 bin/ 仍被忽略");
    const text = readFileSync(join(repo.root, ".gitignore"), "utf8");
    assert.match(text, /^!\.harness\/bin\/$/m);
    // 再装一次不重复追加
    assert.equal(repo.rawCli("install").status, 0);
    assert.equal(readFileSync(join(repo.root, ".gitignore"), "utf8"), text);
  });

  test("去掉旧版要求的 .harness/bin/ 忽略规则，入口不再被忽略", () => {
    const repo = setup({ install: false, files: { ".gitignore": "*.log\n.harness/bin/\n" } });
    assert.equal(repo.rawCli("install").status, 0);
    assert.equal(readFileSync(join(repo.root, ".gitignore"), "utf8"), "*.log\n");
    assert.notEqual(sh(repo.root, "git", ["check-ignore", "-q", ".harness/bin/harness"], repo.env).status, 0);
  });

  test("本机没装入口锁定的版本时，提交照常进行，主分支仍受保护", () => {
    const repo = setup();
    // 模拟另一台机器：入口随仓库检出，但版本目录为空。
    const env = { ...repo.env, HARNESS_STORE: join(repo.root, "..", "empty-store") };
    git(repo.root, "checkout", "-q", "-b", "task/no-store", env);
    write(repo.root, "a.txt", "a\n");
    git(repo.root, "add", "-A", env);
    const committed = sh(repo.root, "git", ["commit", "-q", "-m", BASIC], env);
    assert.equal(committed.status, 0, committed.stderr);
    assert.match(committed.stderr, /本机没有安装门禁锁定的版本/);

    const target = git(repo.root, "rev-parse", "HEAD", env);
    git(repo.root, "checkout", "-q", "main", env);
    const refused = sh(repo.root, "git", ["update-ref", "refs/heads/main", target], env);
    assert.notEqual(refused.status, 0, "主分支保护不能因为没装版本而放开");
    assert.match(refused.stderr, /本机没有安装门禁锁定的版本/);
  });

  test("本机没装入口锁定的版本时，实时拦截一律拒绝，不能静默放行", () => {
    const repo = setup();
    const env = { ...repo.env, HARNESS_STORE: join(repo.root, "..", "empty-store") };
    const shim = join(repo.root, ".harness/bin/harness");
    const payload = JSON.stringify({ tool_name: "Bash", tool_input: { command: "cat .env" }, cwd: repo.root });

    // Claude Code 只有退出码 2 才拦截，其他非零退出码按非阻塞错误继续执行。
    const claude = sh(repo.root, shim, ["hook", "--client", "claude"], env, payload);
    assert.equal(claude.status, 2, claude.stderr);
    assert.match(claude.stderr, /本机没有安装门禁锁定的版本/);

    // Codex 读标准输出里的 permissionDecision。
    const codex = sh(repo.root, shim, ["hook", "--client", "codex"], env, payload);
    assert.equal(codex.status, 0, codex.stderr);
    const decision = JSON.parse(codex.stdout).hookSpecificOutput;
    assert.equal(decision.permissionDecision, "deny");
    assert.match(decision.permissionDecisionReason, /本机没有安装门禁锁定的版本/);
  });

  test("没有接入 harness 的仓库共用这些钩子时不受影响", () => {
    const repo = setup();
    const plain = join(repo.root, "..", "plain");
    mkdirSync(plain);
    git(plain, "init", "-q", "-b", "main", {});
    git(plain, "config", "user.name", "t", {});
    git(plain, "config", "user.email", "t@e", {});
    for (const name of ["pre-commit", "commit-msg", "reference-transaction"]) {
      writeFileSync(join(plain, ".git/hooks", name), readFileSync(join(repo.root, ".git/hooks", name), "utf8"));
      chmodSync(join(plain, ".git/hooks", name), 0o755);
    }
    write(plain, "a.txt", "a\n");
    git(plain, "add", "-A", {});
    const result = sh(plain, "git", ["commit", "-q", "-m", "anything"], {});
    assert.equal(result.status, 0, result.stderr);
  });

  test("golden --worktree 按工作区里的配置重放，用于验证任务分支改过的规则", () => {
    const repo = setup();
    const policy = JSON.parse(readFileSync(join(repo.root, ".harness/policy.json"), "utf8"));
    policy.disabled = [...(policy.disabled ?? []), "shell-recursive-delete"];
    writeFileSync(join(repo.root, ".harness/policy.json"), `${JSON.stringify(policy, null, 2)}\n`);
    assert.equal(repo.cli("golden").status, 0, "默认按主分支配置，未提交的改动不生效");
    const worktree = repo.cli("golden", "--worktree");
    assert.notEqual(worktree.status, 0);
    assert.match(worktree.stdout, /FAIL g04/);
  });
});

describe("版本管理", () => {
  test("versions 列出已安装版本，prune 保留指定版本", (t) => {
    const repo = setup();
    const store = repo.env.HARNESS_STORE;
    const older = "0.0.9";
    const pkg = copyPackage();
    t.after(() => rmSync(pkg, { recursive: true, force: true }));
    const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
    write(pkg, "package.json", JSON.stringify({ ...manifest, version: older }));
    const publish = sh(repo.root, process.execPath, [join(pkg, "bin/harness.mjs"), "publish"], repo.env);
    assert.equal(publish.status, 0, publish.stderr);
    const listed = repo.cli("versions");
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, new RegExp(currentVersion().replaceAll(".", "\\.")));
    assert.match(listed.stdout, /0\.0\.9/);

    const dry = repo.cli("prune", "--dry-run");
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /0\.0\.9/);
    assert.ok(existsSync(join(store, older)));
    assert.equal(repo.cli("prune").status, 0);
    assert.equal(existsSync(join(store, older)), false);
    assert.ok(existsSync(join(store, currentVersion())));
  });
});

describe("升级时列出尚未配置的可选项", () => {
  test("缺哪项列哪项，并区分只记录与会拦截，不改任何配置文件", () => {
    const repo = setup();
    const before = ["config.json", "verify.json"].map((name) => readFileSync(join(repo.root, ".harness", name), "utf8"));
    const result = repo.cli("upgrade");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /尚未配置的可选项/);
    assert.match(result.stdout, /risk.*observe.*只记录/s);
    assert.match(result.stdout, /testFirst.*observe/s);
    assert.match(result.stdout, /coverage.*observe/s);
    assert.match(result.stdout, /requiredPaths.*直接拦截/s);
    assert.match(result.stdout, /delivery\.push.*仅本地交付.*推送权限/s);
    assert.match(result.stdout, /worktree\.autoClean.*默认 false.*合并后义务完成/s);
    const after = ["config.json", "verify.json"].map((name) => readFileSync(join(repo.root, ".harness", name), "utf8"));
    assert.deepEqual(after, before);
  });

  test("已配置的项不再列出，全部配置时不输出这一段", () => {
    const repo = setup();
    const config = JSON.parse(readFileSync(join(repo.root, ".harness/config.json"), "utf8"));
    const verify = JSON.parse(readFileSync(join(repo.root, ".harness/verify.json"), "utf8"));
    write(repo.root, ".harness/config.json", `${JSON.stringify({ ...config, risk: { mode: "observe", paths: [], deps: [] } })}\n`);
    write(repo.root, ".harness/verify.json", `${JSON.stringify({ ...verify, testFirst: {}, coverage: {} })}\n`);
    const partial = repo.cli("upgrade");
    assert.equal(partial.status, 0, partial.stderr);
    assert.match(partial.stdout, /requiredPaths/);
    assert.match(partial.stdout, /delivery\.push/);
    assert.match(partial.stdout, /worktree\.autoClean/);
    assert.doesNotMatch(partial.stdout, /risk[^\n]*observe/);
    assert.doesNotMatch(partial.stdout, /testFirst/);
    assert.doesNotMatch(partial.stdout, /coverage/);

    write(repo.root, ".harness/verify.json", `${JSON.stringify({ ...verify, testFirst: {}, coverage: {}, requiredPaths: { match: ["src/**"] } })}\n`);
    const nearly = repo.cli("upgrade");
    assert.equal(nearly.status, 0, nearly.stderr);
    assert.doesNotMatch(nearly.stdout, /requiredPaths/);
    assert.match(nearly.stdout, /delivery\.push/);

    write(repo.root, ".harness/config.json", `${JSON.stringify({ ...config, risk: { mode: "observe", paths: [], deps: [] }, delivery: { ...config.delivery, push: false }, worktree: { ...config.worktree, autoClean: false } })}\n`);
    const full = repo.cli("upgrade");
    assert.equal(full.status, 0, full.stderr);
    assert.doesNotMatch(full.stdout, /尚未配置的可选项/);
  });

  test("远程交付下不提示 delivery.push，它在那里是配置错误", () => {
    const repo = setup();
    const config = JSON.parse(readFileSync(join(repo.root, ".harness/config.json"), "utf8"));
    write(repo.root, ".harness/config.json", `${JSON.stringify({ ...config, delivery: { mode: "remote", provider: "github" } })}\n`);
    const result = repo.cli("upgrade");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /尚未配置的可选项/);
    assert.doesNotMatch(result.stdout, /delivery\.push/);
  });

  test("登记表的每一项都出现在参考手册“升级”一节的提示说明里", () => {
    const reference = readFileSync(new URL("../docs/reference.md", import.meta.url), "utf8");
    const line = reference.split("\n").find((text) => text.startsWith("`upgrade` 结束时列出"));
    assert.ok(line, "docs/reference.md 里找不到 upgrade 结束时的提示说明");
    for (const option of OPTIONS) assert.ok(line.includes(`\`${option.path}\``), `${option.path} 没有出现在 upgrade 的提示说明里`);
  });
});
