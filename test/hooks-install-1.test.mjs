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
    assert.match(rules, /代码评审跑过的，汇报里写一行评审者，照抄 `harness status`/, "实际运行过评审的交付汇报要求写评审者摘要");
    assert.match(rules, /达到上限后交付时，汇报引用交付日志中的评审结论、连续拒绝轮次、原因与重点发现/, "达到上限后交付须汇报拒绝情况");
    assert.match(rules, /摘要里的端点域名只写在对用户的汇报里/, "端点域名不进外发内容");
    assert.match(rules, /交出方案时，把命令首行“方案评审完成:”之后的评审者摘要/, "方案评审在交出方案时汇报评审者");
    // 高危发现的证伪由编码 Agent 完成：写申辩交下一轮评审复核，而不是让评审者在只读材料里自行揣测。
    assert.match(rules, /只能靠假设数据状态、调用顺序或外部配置才成立的最多标 medium/, "规则写明高危发现的可达性要求");
    assert.match(rules, /由你而不是评审者完成证伪/, "证伪职责在编码 Agent");
    assert.match(rules, /harness review --branch <任务分支> --fresh --rebuttal <申辩文件>/, "规则给出申辩命令");
    assert.match(rules, /按 `harness review` 输出里的“编号”（findingKey）逐条对应/, "申辩按 findingKey 绑定上一轮发现");
    assert.match(rules, /申辩是待核对的材料，不是证据/, "申辩不能被当成放行证据");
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
    assert.match(core, /代码评审跑过的，汇报带一行评审者，照抄 `harness merge`、`harness submit` 日志或 `harness status` 里“评审者”之后的摘要/, "core.md 直接写明汇报实际评审者的要求");
    assert.match(core, /达到评审轮次上限后交付的，明确说明评审未通过、拒绝轮次、原因与主要发现/, "core.md 要求收尾汇报披露未通过的评审");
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
    for (const pattern of [/在第一条回复里说明判断和依据/, /分析、评审、诊断类请求保持只读/, /需求已明确的小优化、小迭代或缺陷修复/, /没有新增或删除核心契约 `contract\.md` 的，直接实施/, /阈值、依赖清单与敏感路径的条件以 `core\.md` 为准/, /^  不满足或拿不准时先探索/m, /harness verify --plan/]) {
      assert.match(block, pattern, `托管块应包含: ${pattern}`);
    }
    assert.match(block, /只写实施方案不会触发先方案后实施，写、改或删除核心契约才会/, "托管块写明分级标记是核心契约");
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
    assert.match(rules, /此时不因评审继续修复或重评，不上报请用户决定/);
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
});
