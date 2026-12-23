# harness 参考手册

harness 是一套面向 AI 编程 Agent 的 AI-Native 研发流程与交付门禁。Agent 主导从需求到交付的研发执行，关键决策由你确认；门禁检查其中可以机械判定的交付条件。

这里是 harness 的完整参考，按需查阅。
第一次使用请先看 [README 的快速开始](../README.md#快速开始) 和 [图文使用教程](https://windvalley.github.io/harness/)。
日常协作用自然语言表达需求，Agent 按项目规则执行；下文命令供 Agent、维护者和手工排障时查阅。
必须由人执行的命令会单独标明。

- [工作原理](#工作原理)
- [授权与执行矩阵](#授权与执行矩阵)
- [安装](#安装)
- [接入一个项目](#接入一个项目)
- [日常使用](#日常使用)
- [新成员或新机器](#新成员或新机器)
- [升级](#升级)
- [配置](#配置)
- [独立评审的后端](#独立评审的后端)
- [命令速查](#命令速查)
- [信任模型与已知限制](#信任模型与已知限制)
- [常见问题](#常见问题)
- [卸载与版本管理](#卸载与版本管理)

## 工作原理

### 三层防线

```text
Agent 调用工具 ----> [1] 实时拦截：读写文件、执行命令之前按规则判定
      |
  git commit ------> [2] git 钩子：pre-commit 查分支名与暂存内容，commit-msg 查提交信息
      |
  任务分支 --> verify --> review --> confirm --> merge  --> 本地主分支
               签名证据   独立评审    人工确认      或 submit --> PR/MR，平台合并后 sync 快进本地主分支
                                    (仅门禁改动)  [3] 受控合并：reference-transaction 拒绝其他写入
```

| 层 | 何时生效 | 管什么 | 覆盖谁 |
| --- | --- | --- | --- |
| 实时拦截 | 支持并已启用钩子的客户端调用工具之前 | 读取密钥、改写门禁入口、不可逆的 git 操作、绕过开关、明确新建的任务分支名称 | 已正确接入钩子的客户端 |
| git 钩子 | 本机钩子安装并生效时的提交与引用更新 | 分支命名、提交信息、暂存的密钥文件、主分支的写入 | 经过本机 git 钩子的客户端和人 |
| 受控交付 | 通过 `harness merge` 或 `harness submit` 交付时 | 验证证据、独立评审、实施授权、门禁改动与交付设置变化的人工确认 | 使用 harness 交付命令的任务 |

前两层负责当场纠正：拦截信息里带着原因和正确做法，Agent 照着改道即可。
第三层负责结果把关：通过 `harness merge` 或 `harness submit` 交付时，缺少必需的验证证据、独立评审、人工确认或实施授权会被拒绝；本地主分支的 git 钩子在生效时还会阻止未经授权的引用更新。harness 不能代替 GitHub/GitLab 的平台分支保护，也不能阻止拥有本机权限的人有意绕过规则。
门禁拒绝后由 Agent 按原因修复并重新验证、评审；遇到需要人工决策或无法自行解决的问题时停下，见“一次任务”里的“门禁拒绝时”。

三层都只管“不该进去的进不去”，管不了 Agent 做到一半自己结束回复。
为此实时拦截所在的客户端钩子还挂了一个收尾检查：Agent 每次结束回复前核对本会话推进过的任务是否已经交付，没有交付又没有上报阻塞时让它接着做，见“收尾检查”。

### 交付前要满足什么

1. `verify`：在固定的独立检出里，按改动路径选出要跑的检查并执行，结果写成绑定分支提交的签名证据。
   它只验证已提交的内容，工作区里未提交的改动不在其中。
2. `review`：启动一个不了解实现过程的评审进程，只给它验收清单、证据摘要、提交说明、改动文件统计和 diff，从需求符合度与工程质量两个维度给出结论。
3. `confirm`：改动涉及门禁本身（配置、规则、入口、钩子）时，由人看过摘要后确认一次。
   Agent 执行 `harness confirm --branch <分支> --yes` 会被拦截，执行主体与保障方式见[授权与执行矩阵](#授权与执行矩阵)。
   启用 `plan-first` 时，大改动还要有你同意实施的记录，见“任务分级与实施授权”。
   改动命中 `risk.paths` 配置的敏感路径时，同样要人确认，见“风险分级”。
4. 交付：本地交付用 `merge`，核对上面的记录仍然有效，再更新本地主分支；远程交付用 `submit`，核对同样的条件后推送任务分支并创建或更新 PR/MR，见“交付方式：本地与远程”。
   `reference-transaction` 钩子只放行带合并令牌的写入，令牌由证据密钥对“旧提交、新提交”签名得到，只有 `harness merge` 与 `harness sync` 能生成。
   主分支指向的提交不变的维护操作不需要令牌：`git pack-refs`、`git gc` 把主分支写进 `packed-refs` 并删除冗余的松散副本，钩子据此放行；回退、改指向或删除主分支（包括不带旧值的 `update-ref -d` 与 `branch -D`）仍要令牌，删除后也就无法再借“新建引用”把主分支重建到未经合并的提交。

证据和评审按分支提交索引，分支上再提交或改写提交后，需要重新 verify 和 review。
主分支前进后再合并时，只有触发范围被主分支新改动波及的检查会重跑，其余直接复用。
主分支改了检查配置（新增、删除或改动某项检查）时，合并按当前配置重新验证，定义没变的检查仍然沿用旧结果。
主分支在评审之后改了本分支也改过的文件时，评审不再有效：合并结果里这些文件的内容评审没有看过，即使三方合并没有冲突。

### 任务分支放宽不了自己的门禁

- 配置一律从主分支的 git 对象读取：任务分支里改过的规则与检查不影响它自己的判定，合入主分支后才生效。
- 代码不放在项目里：项目只入库一个入口 `.harness/bin/harness`，它锁定版本号并转发到 `~/.local/share/harness/versions/<版本>/`。
  版本目录带内容哈希清单，`harness doctor` 会校验它没有被就地改写。
- 改配置、规则、入口或钩子的分支，交付前（`merge` 或 `submit`）必须由人确认；确认绑定门禁内容摘要（门禁文件内容、交付设置与风险/方案配置），命中的敏感路径另有一份按内容绑定的风险确认。
- 证据、评审与确认都用本机密钥做 HMAC 签名，记录被改动、密钥已轮换或丢失都能识别出来，并提示该重跑哪一步。

首次接入时主分支上还没有配置，没有信任根可用。
这时 harness 按接入分支提议的配置执行，不论改了什么都要求人工确认，确认后以快进方式合入（远程交付下由平台合并、再 `sync` 导入），这份配置从此成为主分支的信任根。

### 文件放在哪

| 位置 | 内容 | 入库 |
| --- | --- | --- |
| `.harness/config.json`、`policy.json`、`verify.json` | 项目参数、拦截规则、检查映射 | 是 |
| `.harness/golden/tasks.json` | 项目自己的黄金任务，以及对内置用例的覆盖与停用 | 是 |
| `.harness/rules/`、`.harness/templates/` | 给 Agent 读的研发规范，以及验收、方案、补测、UI 与平台模板；`upgrade` 按托管哈希更新，冲突时停止 | 是 |
| `.harness/managed-files.json` | 托管规则与模板的 SHA-256 清单，用于识别本地修改；属于门禁文件 | 是 |
| `.harness/acceptance/` | 验收清单 | 是 |
| `.harness/pitfalls.md` | 本项目反复踩的坑与做法，由 `harness pitfall` 维护；项目自有，`upgrade` 不覆盖，不属于门禁文件 | 是 |
| `.harness/bin/harness`、`.harness/VERSION` | 入口与锁定的版本号 | 是 |
| `.agents/hooks.json`、`.claude/settings.json`、`.codex/hooks.json` | 客户端的实时拦截与收尾检查配置 | 是 |
| `AGENTS.md` 里的托管块 | Agent 每次都会加载的硬性要求：先读规范、任务分级、先红后绿、按门禁流程合并 | 是 |
| `.git/hooks/` 或 `core.hooksPath` 指向的目录 | `pre-commit`、`commit-msg`、`reference-transaction` 三个钩子 | 默认不入库 |
| `.git/harness/` | 证据、评审、确认、实施授权、上报记录与账本 `ledger.jsonl`，所有 Worktree 共用；被其他工具占用时改用 `.git/harness.d/` | 否 |
| `~/.local/share/harness/versions/<版本>/` | 按版本安装的门禁代码，本机所有项目共用 | 否 |
| `~/.local/share/harness/evidence.key` | 签名密钥，权限 600 | 否 |
| `~/.local/share/harness/dsh-plugin/` | DeepSeek Harness 插件，本机所有项目共用，按项目锁定的版本转发 | 否 |
| `~/.cache/harness/checkouts/<哈希>/work` | verify 的固定检出，以分离头指针的 Linked Worktree 出现在 `git worktree list` 里；设置环境变量 `HARNESS_CACHE_DIR` 时位于 `$HARNESS_CACHE_DIR/checkouts/` | 否 |

## 授权与执行矩阵

`--yes` 只表示从预览切换为执行，不代表所有命令共用一种授权方式。
“需要人决定”说明授权来源，“需要人亲自执行”说明执行通道限制，“Agent 可在用户同意后执行”说明委托执行。
其他章节引用本表，不把同一种授权语义另写成不同的规则。

| 场景 | 预览方式 | 写入命令 | 人的决定 | 执行主体 | 授权绑定对象 | 现有保障 |
| --- | --- | --- | --- | --- | --- | --- |
| 门禁或高风险改动确认 | `harness confirm --branch <分支>` | `harness confirm --branch <分支> --yes` | 需要人核对并确认 | 人 | 门禁文件内容、交付设置与风险/方案配置的摘要；命中的敏感路径内容另有一份风险确认 | `confirm-human-only` 实时拦截 Agent；确认记录签名并绑定内容摘要 |
| 普通实施授权 | `harness approve --branch <分支>` | `harness approve --branch <分支> --yes --note "<用户原话>"` | 需要人在对话中明确同意实施 | Agent | 用户原话、验收清单；有核心契约时同时绑定契约 | 授权记录签名并绑定内容哈希；普通 `approve --yes` 不被人工规则拦截 |
| 全部阶段授权 | `harness approve --branch <分支> --stages <阶段文件>` | `harness approve --branch <分支> --yes --note "<用户原话>" --stages <阶段文件> [--stage <阶段>]` | 需要人在对话中明确同意覆盖全部阶段 | Agent | 用户原话、阶段文件和全部阶段清单及契约 | 方案级授权记录签名并绑定全部阶段材料，材料变化后失效 |
| 后续阶段派生授权 | `harness approve --branch <新分支> --from-stages <阶段文件> --stage <阶段>` | `harness approve --branch <新分支> --yes --from-stages <阶段文件> --stage <阶段>` | 不需要新决定，继承有效方案级授权 | Agent | 已有方案级授权、本阶段清单和契约 | 派生时核对阶段材料与前序阶段；普通 `approve --yes` 不被人工规则拦截 |
| 核心契约重新确认 | `harness approve --branch <分支>` 查看差异 | `harness approve --branch <分支> --yes --note "<用户针对本次差异的新确认>" --confirm-contract <新hash>` | 需要人针对最终内容重新确认，实施不因它中断 | 人 | 新核心契约或阶段材料的确认 hash、用户新确认 | `contract-reapproval-human-only` 实时拦截 Agent；执行时核对 hash；只在交付前拦住 merge/submit |
| 清理任务 Worktree | `harness worktree clean` | `harness worktree clean --yes` | 需要人授权安全清理，异常对象由 Agent 保留 | Agent | 安全清理类别及逐项状态检查，不绑定预览对象清单 | 执行前和关联清理命令后逐项复查，异常对象自动保留；没有专门拦截 Agent 的规则 |
| 清理含本机文件的 Worktree | `harness worktree clean --with-local-files` | `harness worktree clean --yes --with-local-files` | 需要人另行明确同意删除本机文件 | Agent | 本机文件删除授权及逐项状态检查 | 默认跳过含本机文件的对象；获得单独授权后仍逐项复查 |
| 轮换证据密钥 | `harness key rotate` | `harness key rotate --yes` | 需要人确认全部既有记录将失效 | 人 | 本机密钥轮换及全部既有验证、评审、授权和确认记录 | `key-rotate-human-only` 实时拦截 Agent；轮换后旧记录签名校验失效 |
| 覆盖托管文件冲突升级 | `harness upgrade --dry-run` | `harness upgrade --force` | 需要人明确同意覆盖预览列出的冲突 | 人 | 预览列出的托管文件冲突 | **只有流程规范约束，没有专门的 Agent 拦截规则**；托管哈希与非普通文件检查仍然生效 |
| 本机评审者配置 | `harness reviewer list` | `harness reviewer set`、`remove`、`prefer` | 人决定模型、端点和 key，也可委托 Agent 按决定操作 | Agent 或人 | 本机 `reviewers.json`，不绑定仓库提交 | 有意允许 Agent 操作；文件权限、key 标准输入和输出脱敏提供保护，不触发门禁确认 |

表中的“实时拦截”依赖已接入并生效的客户端钩子，不能理解为对本机所有进程的强制隔离。
文档写明由人执行、但没有对应机器拦截的场景必须按上表理解为已知限制，不能声称存在机器保障。
`worktree clean` 由用户授权安全清理，Agent 负责逐项判断；它不使用 `confirm` 那样的内容绑定确认，而是在执行前和关联清理命令后复查，异常对象自动保留。

## 安装

需要：

- macOS 或 Linux，Node.js 20 及以上，git 2.38 及以上（合并用到 `git merge-tree --write-tree`）。
- 一个用于独立代码评审的 AI 工具：推荐使用本机已登录的 Claude Code CLI（`claude`）或 Codex（`codex`）。
  也支持其他可通过命令行调用的 AI 工具或评审服务，但需按[独立评审的后端](#独立评审的后端)配置输入、输出格式。

在待接入项目里表达想接入 harness，并提供 [harness 仓库地址](https://github.com/windvalley/harness)即可。
Agent 可以把获取与[首次接入](#首次接入)连续完成；需要你登录评审后端等人工操作时再给出具体步骤。
手工获取的命令是：

```bash
git clone https://github.com/windvalley/harness.git ~/github/harness
```

首次接入时，Agent 会从 GitHub 获取 harness，并将所需版本安装到本机共享目录 `~/.local/share/harness/versions/<版本>/`；多个项目可以共享同一安装版本。
手工接入时，可以先用 `node ~/github/harness/bin/harness.mjs <命令>` 运行；接入之后用项目里的入口 `.harness/bin/harness <命令>`，它随仓库分发、锁定版本并转发到本机共享安装目录，每个 Linked Worktree 检出即可用。
克隆到别的目录也可以，把命令里的路径换掉即可。

下文写作 `harness <命令>` 的地方，都指项目里的入口 `.harness/bin/harness <命令>`。
示例里的主分支叫 `main`，叫 `master` 的项目相应替换。

## 接入一个项目

### 首次接入

在待接入项目中直接对 Agent 说：

```text
我想给当前项目接入 harness：https://github.com/windvalley/harness
请直接从 GitHub 获取最新版本并安装到本机，不依赖本机已有的 harness 仓库或安装；然后适配并接入当前项目，保留已有有效规则和配置，完成验证、评审与交付。需要我亲自操作时，请给出具体步骤。
```

Agent 应直接从 GitHub 获取最新版本并安装到本机，不依赖本机已有仓库；再阅读来源仓库的 README 和接入说明，调查项目规则、Git 状态、已有钩子和检查命令，预览改动并保留有效规则和检查。
首次接入先调查项目已有明确的分支命名规范，有则优先转换到 `init` 生成的 policy 中，首次提交接入改动前完成对齐；没有明确约定时才使用默认命名规则。
对齐时只调整 `branch-name` 规则，保留其他 presets、提交规范和项目规则，并保留原规范说明及出处，使其与 policy 一致；已有 policy 不自动覆盖。
接入默认走任务分支、验证、独立评审、人工确认和受控交付。
交付方式在提交接入改动前确定，默认本地交付；主分支在 GitHub 或 GitLab 上、合并走 PR/MR 时，见下面的“接入时就用 PR/MR”。
工作环境由 Agent 根据项目规则和现状准备，用户不需要先创建分支或 Worktree。
任务分支不等于必须新建 Linked Worktree：可以在现有目录切到接入分支，也可以使用符合隔离要求的现有 Worktree。
需要隔离未提交改动、多个会话并行或项目规则要求时，由 Agent 创建 Linked Worktree，让主 Worktree 保持在主分支且洁净。
Agent 应保留用户已有改动；确实需要处理这些改动时，先说明具体对象与选择。

接入后你应看到：改动和检查配置的摘要、验证证据、独立评审结果、人工确认的具体命令，以及最终交付状态。
`init` 生成的是起始检查，Agent 还应核对项目真实命令，说明哪些已经配置、哪些是占位或尚未执行。
合并后完成[客户端操作](#客户端那一侧)，再由 Agent 运行诊断，区分配置就位、已验证生效和仍待验证。

下面以新建 Linked Worktree 为例列出完整命令，供 Agent 执行或手工排障时参考。
示例假设项目没有已有分支命名约定；有明确规范时，接入分支名及下文命令参数都按该规范替换，并在首次提交前对齐 policy。
使用现有目录时省略 Worktree 创建步骤，合并前切回主分支，并改用 `node ~/github/harness/bin/harness.mjs merge`，因为主分支上还没有项目入口。

```bash
cd <项目>        # 主 Worktree，停在 main 且洁净
git worktree add -b chore/harness-onboard ../<项目>-onboard main
cd ../<项目>-onboard

# 1. 预览：调查现状，列出将写入的文件、与原有工具的冲突和处理建议，不写任何文件
node ~/github/harness/bin/harness.mjs init --dry-run

# 2. 写入；项目里已有其他门禁时，按预览结果决定是否加 --take-over
node ~/github/harness/bin/harness.mjs init
# 核对起始检查与项目真实命令，保留或迁移已有有效规则，再提交
# 分支命名有项目既有规范时，先把 policy.json 的 branch-name 对齐到该规范，保留其他规则

# 3. 提交；全部入库，包括入口 .harness/bin/harness
git add -A
git commit -m "chore(harness): 接入门禁" -m "- 写入门禁配置、规则与入口
- 接入 git 钩子与客户端拦截"

# 4. Agent 验证、评审并展示确认摘要
.harness/bin/harness verify  --branch chore/harness-onboard
.harness/bin/harness review  --branch chore/harness-onboard
.harness/bin/harness confirm --branch chore/harness-onboard          # 只读摘要
```

看过摘要后，由人在自己的终端执行 Agent 给出的确认命令：

```bash
.harness/bin/harness confirm --branch chore/harness-onboard --yes
```

这条命令只记录确认，不合并；自然语言同意不能替代它，Agent 也不能代为执行。
在 Claude Code 里，人可以在输入框用 `!` 前缀直接执行这一条。
然后告诉 Agent“已确认，请继续”，由它完成已获授权的本地合并：

```bash
.harness/bin/harness merge --branch chore/harness-onboard
```

合并后默认保留接入分支与任务 Worktree；开启 `worktree.autoClean` 或用户另行发起时才清理，见[清理任务 Worktree](#清理任务-worktree)。

#### 接入时就用 PR/MR

主分支在平台上、只接受 PR/MR 合并时，接入分支也要走 PR/MR，否则本地合并后推不上去，本地主分支会和远程分叉。
先由人在本机安装并登录 `gh` 或 `glab`，确认本地主分支与远程主分支一致。
在第 3 步提交之前，把 `.harness/config.json` 的 `delivery` 改为远程交付：

```json
"delivery": { "mode": "remote", "remote": "origin", "provider": "github" }
```

验证、评审与人工确认和上面相同，确认摘要会写明由此授予的推送与创建 PR/MR 的权限。
确认后用 `submit` 代替 `merge`，平台合并后在主 Worktree 运行 `sync`，主分支上还没有入口，两条都用源码入口执行：

```bash
node ~/github/harness/bin/harness.mjs submit --branch chore/harness-onboard   # 推送接入分支并创建 PR/MR
# 在平台上合并这个 PR/MR
cd <项目>
node ~/github/harness/bin/harness.mjs sync                                    # 快进本地主分支，沿用接入时的确认
```

`sync` 发现目标提交的门禁内容摘要与确认时一致，就沿用这条确认导入配置；之后的任务都走 PR/MR。
远程不叫 `origin` 时，`sync` 加 `--remote <远程名>`，并与接入提交里的配置核对。

提交信息要符合默认的提交规范：标题之后空一行，每行一条 `- ` 开头的要点。
接入期间钩子还没有生效，格式不对的提交要到合并时才被拒绝，见“提交信息”。

合并结束会列出客户端那一侧需要人做的事，见“客户端那一侧”。

### init 写了什么

1. `.harness/` 下的 `config.json`、`policy.json`、`verify.json`、`golden/tasks.json`、`rules/`、`templates/`、`managed-files.json`、`VERSION` 和空的 `acceptance/`。
   已存在的 `config.json`、`policy.json`、`verify.json` 保持不动，加 `--force` 才覆盖；已有的 `golden/tasks.json` 始终保留。
   `golden/tasks.json` 只是放项目自己用例的空文件，规则回归用的内置用例随 harness 版本分发，不拷进项目。
   另外补一个只有说明的 `.harness/pitfalls.md`（坑位记录），已有的文件始终保留，见“坑位记录”。
2. 起始检查只按项目声明过的命令生成，探测根目录与一级子目录：`go.mod` 对应 `go test` 与 `go build`，`package.json` 里声明的类型检查脚本用项目自己的包管理器执行，`Cargo.toml` 对应 `cargo test`，声明了 pytest 配置的项目对应 `pytest`。
   另外还有通用的 `lint` 占位与 `harness-golden` 规则回归检查，见“verify.json：检查映射”。
3. 把当前版本的代码装进 `~/.local/share/harness/versions/<版本>/` 并写入内容哈希清单；本机还没有签名密钥时生成一把。
4. 入口 `.harness/bin/harness`，锁定版本号。
5. `pre-commit`、`commit-msg`、`reference-transaction` 三个 git 钩子。
   harness 的块插在原有脚本之前，调用主 Worktree 的入口，只在主分支上已有 `.harness/config.json` 时生效。
   配置了 `git.hooksDir` 时改为整份生成在那个目录，见“由 harness 接管 git 钩子目录”。
6. `.agents/hooks.json`、`.claude/settings.json` 与 `.codex/hooks.json` 里的 `PreToolUse` 拦截和 `Stop` 收尾检查。
   `.claude/settings.json` 还接入 `PostToolUse`，用来接收 Claude Desktop 提问卡片的展示回执。
   默认保留原有设置和其他处理器。
   `policy.json` 启用 `secrets`、`git-safety`、`gate-self` 与 `plan-first` 四个预设。
7. `AGENTS.md` 里的托管块；项目的 `.gitignore` 会连带忽略入口时（例如全局忽略 `bin/`），自动放行入口。
8. 本机共用的 DeepSeek Harness 插件 `~/.local/share/harness/dsh-plugin/`，见“客户端那一侧”。
   已有的插件由更新的版本生成时保持不变。

### 已有其他门禁的项目

`init --dry-run` 会列出原有工具留下的东西，处理方式如下：

| 发现 | 默认 | 加 `--take-over` |
| --- | --- | --- |
| git 钩子里原有的脚本（lint、提交信息校验等） | 保留，harness 的检查插在最前面 | 同左 |
| `reference-transaction` 里原有的主分支保护 | 保留；合并时若被它拒绝，提示加 `--take-over` 重来 | 移除，由 harness 接管 |
| `.agents/hooks.json`、`.claude/settings.json`、`.codex/hooks.json` 里原有的 Agent 拦截 | 保留，两套拦截同时生效 | 移除，由 harness 接管 |
| `.gitignore` 会连带忽略入口（例如全局的 `bin/`） | 自动放行入口 | 同左 |
| `.git/harness` 已被其他工具占用 | harness 的数据改放 `.git/harness.d`，原有数据不动 | 同左 |
| 被钩子或 `AGENTS.md` 托管块引用的目录 | 列为可退役，不自动删除 | 同左 |

harness 不认识原有工具的配置格式，也不自动转换。
原有工具里仍需要的规则，改写进 `.harness/policy.json`（禁令）、`.harness/verify.json`（检查映射）和 `.harness/golden/tasks.json`（回归用例）。
这些文件 Agent 可以直接改，建议与接入放在同一个分支，人工确认时一起过目；否则接管之后、补上规则之前，那些规则不再生效。
原有工具的代码与配置，在接入合入后另开任务删除。

钩子目录入库的项目（例如 husky），钩子改动随分支走，合入主分支后才生效。
用默认 `.git/hooks` 的项目，钩子写入后立即对所有 Worktree 生效，只是在主分支有门禁配置之前不做任何检查。
钩子目录由某个子项目的工具管理时，可以改由 harness 接管，见“由 harness 接管 git 钩子目录”。

### 小项目直接在主分支接入

项目规则允许、没有其他门禁，并且你明确选择不走受控评审的小项目，可以在主分支上直接运行 `init` 并提交。
这是简化接入方式，Agent 应先说明它与默认受控流程的区别，由你决定是否采用。
这次提交时主分支上还没有配置，钩子不做检查；提交之后主分支立即受保护，再有改动就要走任务分支和 `harness merge`。

### 客户端那一侧

有几件事 harness 没法代劳，接入或合并结束时会列出来：

- Claude Code：钩子在会话启动时读入，接入后或客户端配置改动后，重启正在运行的会话。
- Codex：钩子要先被信任才会执行，未信任时命令不经过实时拦截，只有 git 层生效。
  在 Codex 里运行 `/hooks`，进入 `Review hooks` 后按 `t` 信任；拦截（`PreToolUse`）与收尾检查（`Stop`）各信任一次。
  信任按路径记录并绑定钩子内容的哈希：每个 Worktree 首次使用时各信任一次，钩子命令变化后要重新信任。
- DeepSeek Harness：每台机器为用到的 profile 注册一次本机插件，所有项目共用；以后接入新项目、项目升级 harness 版本都不用再注册。

桌面版的 profile 只能由 App 管理，独立安装的 `dsh` 会拒绝，要用 App 自带的命令行；App 把它装成 `/usr/local/bin/dsh` 后，也可以直接写 `dsh`。
先打开一次桌面版完成初始化，再完全退出，然后在自己的终端运行：

```bash
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add ~/.local/share/harness/dsh-plugin
```

浏览器版：

```bash
dsh plugin --profile web add ~/.local/share/harness/dsh-plugin
```

`--profile` 只能是 `desktop` 或 `web`，用别的名称会新建一个独立的 profile，桌面版和浏览器版都不会加载它。
注册后重启 DeepSeek Harness。
插件只做转发：按会话所在仓库的入口锁定的版本，导入那个版本的门禁代码判定，与 Claude Code、Codex、Antigravity 经入口执行的版本一致。
本机没有安装项目锁定的版本时，这个项目里的工具调用一律被拒绝，并提示运行 `install --local`。
没有入口的仓库用本机最新的版本判定：未接入 harness 的放行，主分支已有配置的照常拦截；不是 Git 仓库的目录直接放行。
插件本身由 `harness install` 与 `install --local` 维护，插件内容更新后重启 DeepSeek Harness 生效；项目升级 harness 版本不需要重启。
`harness doctor` 的 `client:dsh` 报告两个 profile 是否注册了本机插件，注册的是旧版生成在项目里的插件时报 `[!!]` 并给出改注册的命令。

- Antigravity：安装器写入工作区级 `.agents/hooks.json`，接入或配置变化后重启正在运行的会话。
  用一条应被拒绝的写密钥操作确认 `PreToolUse` 已真正调用；`doctor` 只确认配置已接入。

| 客户端 | 实时拦截 | 接入说明 |
| --- | --- | --- |
| Claude Code（CLI） | `PreToolUse`，拒绝时退出码 2；收尾检查走 `Stop` | 接入或配置变化后重启正在运行的会话 |
| Claude 桌面版 | 同一套钩子实现 | 接入或配置变化后重启正在运行的会话 |
| Codex CLI | `.codex/hooks.json` 的 `PreToolUse`；收尾检查走 `Stop` | 两个钩子都要先信任 |
| Codex 桌面版（ChatGPT.app 内置引擎） | 同上 | 需先信任钩子 |
| DeepSeek Harness 桌面版 | Cordis 插件 `tools/pre-execute`；收尾检查走 `agent/turn-stopping` | 需注册一次本机插件；插件内容更新后重启 DeepSeek Harness |
| DeepSeek Harness 浏览器版 | 同上 | 需注册一次本机插件；插件内容更新后重启 DeepSeek Harness |
| Antigravity App、CLI、IDE | `.agents/hooks.json` 的 `PreToolUse`；收尾检查走 `Stop` | 按[官方钩子协议](https://antigravity.google/docs/hooks/)实现；接入或配置变化后重启正在运行的会话 |

Antigravity 适配器识别 `run_command`、`write_to_file`、`replace_file_content`、`multi_replace_file_content`、`view_file`、`grep_search`、`find_by_name` 与 `list_dir`，同时兼容 `write_file`（`Path`、`Content`）、`edit_file`（`Path`、`Replacement`）与 `read_file`（`Path`）。
实时拦截显式返回 `allow` 或 `deny`，收尾检查用 `continue` 让 Agent 接着做，用 `stop` 放行结束。
`fullyIdle` 为 `false` 时后台任务尚未结束，不做收尾拦截。
`conversationId` 关联同一会话经手的任务分支，命令优先按 `Cwd` 定位项目，文件与搜索调用按目标所在工作区定位。

git 层对所有客户端生效，实时拦截没接上时，提交检查与主分支保护仍然有效。
`harness doctor` 逐项报告接入状态，`[!!]` 表示需要处理，`[?]` 表示文件已就位，当前项目中的实际调用仍待验证。
完成当前客户端的操作后，告知 Agent 已完成即可，由它接续诊断并解释待处理项的影响。
Agent 应结合诊断和当前客户端的实际调用给出证据，不能把生成配置或产品支持状态当作当前会话已验证生效。

## 日常使用


### 接入其他编码 Agent

内置适配的有 Claude Code、Codex、DeepSeek Harness 与 Antigravity，其他编码 Agent 按下面三层接入，不需要改 harness 源码。

| 层 | 做法 |
| --- | --- |
| git 钩子与合并门禁 | 与 Agent 无关，本来就生效，不需要适配 |
| 独立评审 | 用 `command` 评审者接入：提示从 stdin 读入，输出符合结构的 JSON，约定见“独立评审的后端” |
| 实时拦截 | 该 Agent 支持“工具调用前钩子”时，用 `harness hook --client generic` 接入；不支持时只有 git 层生效 |
| 收尾检查 | 该 Agent 支持“回合结束钩子”且载荷带 `session_id` 时，用 `harness hook --client generic --event stop` 接入；不支持时只有前两层 |

通用入口从 stdin 读一个统一载荷，钩子脚本负责把 Agent 自己的工具调用转成它：

```json
{ "kind": "shell", "command": "git push origin main" }
{ "kind": "write", "path": "config/server.pem", "content": "..." }
{ "kind": "read", "path": "config/server.pem" }
{ "kind": "search", "path": "src", "glob": "**/*.js" }
```

- `kind` 取 `shell`、`write`、`read`、`search`。
  `write` 一次改多个文件时可以用 `paths` 数组，任一被拒即拒。
- 可选 `cwd`（工具调用所在目录，默认是钩子进程的目录）、`session_id` 与通知展示的 `session_name`。
- 放行时退出码 0 且没有输出；拒绝时退出码 2，原因写在 stderr，应交给模型作为反馈。
- 载荷不是 JSON、`kind` 不认识、缺必填字段时同样退出码 2，不会当作放行。
- 收尾检查用 `--event stop`，载荷需要 `session_id` 与 `cwd`，可另带 `session_name`：阻止结束时退出码 2、原因在 stderr，放行时退出码 0，第一次放行还会在 stdout 给一行提示。
  收尾检查是流程提醒，输入无效或自身出错时同样放行并提示，不把会话困住。
- 钩子脚本应在本仓库的 `.harness/bin/harness` 上调用，这样跟随项目锁定的版本。

限制：通用入口只负责判定，Agent 自己必须在工具执行前调用钩子，并且真的因拒绝而不执行；harness 无法验证这一点，`harness doctor` 也不检查通用客户端是否接上。
收尾检查还要求客户端在两处都传同一个 `session_id`：实时拦截据此记下会话经手的任务分支，回合结束时用它取回。
harness 没有内置这类 Agent 的钩子协议，下面的 Kimi Code 示例做过实测，其他 Agent 接入后需要自己用一条应被拒绝的调用（例如写 `config/server.pem`）确认拦截生效。

#### 示例：Kimi Code

Kimi Code 2.0.2 的 `PreToolUse` 钩子可以接上通用入口，下面是实测过的接法。

- Kimi Code 的钩子只能写在用户级的 `~/.kimi-code/config.toml`，没有项目级配置，所以每台机器配一次，所有项目共用。
- 钩子从 stdin 收到 JSON，用到的字段是 `tool_name`、`tool_input`、`cwd`、`session_id`。
  客户端提供 `session_name` 时，桥接脚本原样转发，用于通知里的会话名称。
  Bash 的命令在 `tool_input.command`，Write 与 Read 的路径在 `tool_input.path`，Write 的内容在 `tool_input.content`。
- 退出码 0 放行，2 拒绝，stderr 的内容会原样交给模型作为反馈。
- Kimi Code 对退出码 2 以外的失败、超时和崩溃一律放行。
  所以桥接脚本把除放行外的所有情况都转成退出码 2，只有当前目录不在 Git 仓库里、仓库没有 `.harness/bin/harness` 入口、或者工具不在映射表里时才放行。

先把桥接脚本存成 `~/.kimi-code/hooks/harness-bridge.mjs`：

```js
// kimi 的 PreToolUse 载荷 -> harness 通用载荷。
// 项目没有接入 harness 时放行；其余任何失败都按拒绝处理，因为 kimi 对退出码 2 以外的失败一律放行。
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

function deny(text) {
  process.stderr.write(`[harness] ${text}\n`);
  process.exit(2);
}

let event;
try {
  event = JSON.parse(readFileSync(0, "utf8"));
} catch {
  deny("钩子载荷不是有效 JSON，按失败处理");
}
const input = event.tool_input ?? {};
const path = input.path ?? input.file_path;
const calls = {
  Bash: { kind: "shell", command: input.command ?? "" },
  Write: { kind: "write", path, content: input.content },
  Edit: { kind: "write", path, content: input.new_string },
  Read: { kind: "read", path },
  Grep: { kind: "search", path: input.path, glob: input.glob },
};
const call = calls[event.tool_name];
if (!call) process.exit(0);

const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: event.cwd, encoding: "utf8" });
if (top.status !== 0) process.exit(0);
const entry = join(top.stdout.trim(), ".harness/bin/harness");
if (!existsSync(entry)) process.exit(0);

const result = spawnSync(entry, ["hook", "--client", "generic"], {
  input: JSON.stringify({ ...call, cwd: event.cwd, session_id: event.session_id, session_name: event.session_name }),
  encoding: "utf8",
  cwd: event.cwd,
});
if (result.stderr) process.stderr.write(result.stderr);
process.exit(result.status === 0 ? 0 : 2);
```

再在 `~/.kimi-code/config.toml` 里加一段，`command` 里的 node 与脚本都写绝对路径（实测用的就是这种写法）：

```toml
[[hooks]]
event = "PreToolUse"
command = "/绝对路径/node /绝对路径/harness-bridge.mjs"
timeout = 10
```

实测结果：

- 在接入了 harness 的临时仓库里让 Kimi Code 真实执行三步。
  写 `config/server.pem` 被 `secrets-write` 拒绝，文件没有生成。
  写 `ok.txt` 成功。
  用 shell 运行 `cat config/server.pem` 被 `secrets-shell` 拒绝。
- 拒绝原文原样出现在模型的回复里，客户端显示为 `generic`。
- 桥接脚本另用手工构造的载荷核对过：`Read` 私钥被拒绝，载荷不是 JSON 时拒绝，入口异常退出时拒绝，目录不在 Git 仓库里时放行。

没有实测的部分：

- `Edit` 与 `Grep` 的工具名和字段是按推测映射的，Kimi Code 的文档只列出了 `Bash`。
  接入后用一次真实的编辑和搜索确认，映射不对时在脚本里改。
- 没有映射的工具（网页搜索、子任务等）一律放行，不经过 harness 判定。
- 收尾检查没有实测。Kimi Code 的 `Stop` 事件与上面的退出码约定一致，接入时另写下面这段桥接脚本。

Kimi Code 支持 `Stop` 事件，载荷带 `session_id` 与 `cwd`，退出码 0 放行、2 阻止并开启延续回合，延续回合里的阻止会被忽略，不会无限循环。
把下面这段存成 `~/.kimi-code/hooks/harness-stop-bridge.mjs`：

```js
// kimi 的 Stop 载荷 -> harness 通用收尾检查载荷。
// 项目没有接入 harness 时放行；其余失败也放行，因为收尾检查是流程提醒，不该把会话卡住。
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

function release(text) {
  if (text) process.stdout.write(`${text}\n`);
  process.exit(0);
}

let event;
try {
  event = JSON.parse(readFileSync(0, "utf8"));
} catch {
  release();
}
if (!event.session_id) release();

const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: event.cwd, encoding: "utf8" });
if (top.status !== 0) release();
const entry = join(top.stdout.trim(), ".harness/bin/harness");
if (!existsSync(entry)) release();

const result = spawnSync(entry, ["hook", "--client", "generic", "--event", "stop"], {
  input: JSON.stringify({ session_id: event.session_id, session_name: event.session_name, cwd: event.cwd }),
  encoding: "utf8",
  cwd: event.cwd,
});
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
// 只有退出码 2 表示阻止结束，其余都放行。
process.exit(result.status === 2 ? 2 : 0);
```

再在 `~/.kimi-code/config.toml` 里追加一段：

```toml
[[hooks]]
event = "Stop"
command = "/绝对路径/node /绝对路径/harness-stop-bridge.mjs"
timeout = 10
```

kimi 在 `Stop` 里用 `stderr` 作为阻止原因交给模型，通常写成 `console.error`；上面的脚本直接透传 harness 的输出，符合这一约定。
触发一次需要结束的回合即可核对：会话在任务分支上有未交付的改动时，kimi 会接着做，而不是结束。

自己验证时不要动日常配置：给 Kimi Code 设环境变量 `KIMI_CODE_HOME` 指向一个临时目录，在里面放一份只含登录凭据和上面 `[[hooks]]` 的 `config.toml`，用 `kimi -p "<提示>"` 非交互地跑一次。
`-p` 不能和 `--yolo`、`--auto` 同时使用。

### 任务分级与实施授权

Agent 开始任务前先判断分级，规则写在 `.harness/rules/core.md`，要点同时写进了 `AGENTS.md` 的托管块：

- 直接实施：小优化、小迭代或缺陷修复，不改库表与迁移，不改对外接口契约与数据兼容性，没有新增、修改或删除核心契约 `contract.md`，代码改动不超过 `intent.plan.maxLines`（默认 500 行，测试、文档与锁文件不计；纯空白调整与原样改名不计）。
- 先方案后实施：其余任务，以及拿不准的任务。

两类实施任务都要先写验收清单。
直接实施只写适用的正常结果、禁止行为与失败结果即可。
小任务的验收清单最多写 7 条独立、可判定的结果项，超过时按先方案后实施处理。
不得把独立的安全、权限、兼容性或失败行为合并成含糊的一条来凑数。
测试命令、证据详情和解释性文字不单独计数。
小任务不需要另写 `spec.md` 和 `plan.md`，也不新增实施授权；没有清单时独立评审的需求符合度仍只能是 `unknown`。

先方案后实施的节奏：

1. 探索：Agent 先读仓库，说明需求涉及的能力现在做到哪一步、相关定义在哪、有没有半成品，每条结论附 `文件:行号`。
2. 澄清：先查已有需求、契约、代码和可用资料；有明确契约支撑的技术实现、兼容性和失败处理取舍由 Agent 记录依据后继续。
   只有仍无法自行获得且影响结果的关键信息才询问，一次问一个问题并给出推荐答案；你说“待定”的问题会原样列进方案，不会被替你填上。
   产品语义、权限边界和用户可见承诺没有明确依据时仍须由你确认，主动判断不扩大实施授权、危险操作或外部副作用的权限。
3. 验收清单 `.harness/acceptance/<分支名>.md` 写清交付结果和边界，`docs/changes/<change-id>/spec.md` 写明行为，`contract.md` 固定核心授权契约，`plan.md` 说明实现、验证与可采用的备选路径。
   核心契约必写，是唯一授权来源，只写用户目标与交付结果、用户可见交互、验收底线、必需证据和权限边界；内部技术方案、测试映射与执行进度留在 `plan.md`。
   `spec.md` 的“这次不做”和“待确认”没有具体内容时删除整节，不保留 `- 无。` 等占位。
   交方案前核对适用的测试入口、依赖和评审者，提前说明已知阻塞和必须由人完成的操作。
   远程交付可用 `harness doctor --check-remote` 只读核对平台访问。
   本机配置了评审者（`reviewers.json`）时，交出前先跑一轮方案评审。
   把这些材料提交到任务分支后停下。
4. 授权：方案交付后，你在对话里明确表示同意实施该方案即可，不要求固定用语，也不需要执行命令。
   最初提出需求不能替代这一阶段的授权，对某个澄清答案或方案细节的认可也不等于同意实施。
5. Agent 连续实施到完成，先把每条验收写成测试并确认全部失败，再实现到全部通过，最后按验收清单逐条给出结果与证据。
   核心契约范围内，Agent 按实际情况自主修订验收清单、行为说明与实施方案，不停下等你确认，在 `plan.md` 的“授权后修订”章节写明理由。
   可以自主修订的是细化、加严或新增验收条目，等价或更强的验证方式，实现路径与技术方案的调整，方案中事实错误的修正。
   改变目标或交付结果、删除或放宽验收底线、删除必需证据、扩大权限（新增依赖、外部写入、库表或数据迁移、破坏对外兼容、不可逆操作）都要先改核心契约，由你重新确认，只暂停依赖该决定的部分。
   交付汇报附上 harness 机械生成的修订摘要，你看完有异议再追加澄清。
   新发现且独立于交付的工作留待以后。
   同一个问题连续三轮没有解决时停止重复尝试，说明阻塞及已尝试路径，并继续独立的已授权工作；独立评审的拒绝按 `review.consecutiveRejects` 处理，不适用这个通用次数。
   实现、提交、验证、按评审意见修改和交付不需要你逐步确认；上下文压缩或续接会话后，Agent 沿用已确定的分级与授权。

改变行为的实施默认先红后绿，直接实施的任务同样如此。
你在对话里给出不同的节奏时，Agent 按你说的做。

`plan-first` 预设给“停下等授权”加了兜底，不再只靠 Agent 自觉：

- 任务分支写了核心授权契约（默认 `docs/changes/*/contract.md`，包括还没提交的；删除或改名既有契约同样算）、还没有授权记录时，Agent 只能写 `docs/changes/` 与 `.harness/acceptance/` 下的文件，写测试和代码会被拦截。
  只写实施方案或行为说明不触发这条写保护。
- 你表达开始实施的意思后，Agent 运行 `harness approve --branch <分支> --yes --note "<你的原话>"` 记下授权，再开始写测试和代码。
  `--note` 必须照录你的原话，不写不予记录。写入前会按名字遮盖凭据值（`token=`、`--password` 这类写法），授权措辞原样保留；
  记录、账本与 PR/MR 描述里看到的都是遮盖后的内容，不要把凭据写进原话。
- 合并时，写了核心契约（含删除或改名）、改了库表相关文件或代码改动超过阈值的分支，必须有授权记录，否则报 `plan_unapproved`；没写契约就直接做了大改动的分支在这里被拦下。
  已经有授权记录、只是授权材料在授权后改过的分支报 `plan_reconfirm`：实施可以继续，交付前由人确认新内容。
- 合并输出、`harness status` 与 `harness approve --branch <分支>` 的摘要都会显示记录下来的原话，你可以随时核对 Agent 是否真的得到了你的同意。
  每次授权另外在账本里留下原话与验收清单指纹，记录被下一次授权覆盖后仍可回溯；展示时同样会再遮一次凭据。
- 授权记录按分支名归一化后存一份。两条分支只在 `/`、空格这类字符上不同（例如 `feat/login` 与 `feat-login`）时会落到同一个名字，
  后授权的一条会覆盖前一条，所以 `approve` 在写入前会发现并拒绝，提示先给其中一条分支改名；不会静默覆盖已有授权。
  两个会话同时对同一分支持续授权时，后写入的一方会读到自己那份之外的记录变化，拒绝覆盖并提示核对最新记录后再执行一次。
- 首次记录授权时方案目录里必须有 `contract.md`，缺少时 `approve` 预览提示按模板补写，`approve --yes` 拒绝且不写记录；主分支上其他任务的契约不能借用。
- 授权只绑定核心契约内容，验收清单、行为说明与实施方案在契约范围内可以持续修订；重要技术取舍可用 `harness amend --branch <分支> --reason "<原因>"` 留下签名修订记录。
  核心契约变化后实施不冻结：Agent 按新判断继续做，交付前先展示具体条目差异，再由你在自己的终端用 `--confirm-contract <新hash>` 针对最终内容确认一次；旧原话只用于审计，不能冒充对新契约的同意。
  已授权后删除或改写的必需证据声明如果在授权版本里本来就不可执行（ID 不存在、不是 extended、阶段不符），只算机械修订，不触发人工确认，`status` 会单独说明一行。
  授权时没有 `contract.md` 的旧记录继续绑定整份验收清单，不自动迁移授权语义；清单改动后，`status`、`verify` 与 `merge` 都会指出改了哪几段、各增删几条。
- 授权后修订摘要以授权记录里的授权时提交为基线机械生成，不依赖 Agent 自述：
  - 验收清单与 `spec.md` 按章节列出删除与新增的条目原文；`plan.md` 只列变化的章节与增删行数，执行进度的更新不会淹没实质修订。
  - 附上 `plan.md`“授权后修订”章节的内容作为修订理由，没写时明确提示。
  - `harness status` 多一行 `plan:revisions` 计数；`status --handoff`、`harness merge` 输出与 `harness submit` 生成的 PR/MR 描述给出完整摘要。
  - 授权时提交已被清理、无法还原时如实说明“无法还原授权时的版本”，不会报成没有修订，授权判定与交付不受影响；摘要里的凭据会被遮盖。
- 有授权记录后，独立评审把这份清单当作你同意过的需求来核对。
  授权后有修订时，评审提示额外附上核心契约原文与修订摘要，清单来源标为“授权后有修订”；修订与契约冲突，或删除、放宽了条目却没写理由时评为 `partial`，按已确认清单的规则拒绝。
- `harness approve --branch <分支>` 的摘要会列出主分支配置的合并后检查，以及本次改动是否命中 `when`：没命中时合并后不会产生这项义务，交付前就该发现。

一个分支交付不完的需求可以写成多阶段方案：方案目录里放阶段文件（默认 `docs/changes/*/stages.json`，可由 `intent.plan.stages` 覆盖），格式为 `{"stages": [{"id", "title", "branch", "acceptance", "contract"}]}`。
首次记录方案级授权时每个阶段都要有 `contract`，缺了的阶段会被点名拒绝；授权绑定各阶段的核心契约，阶段清单可继续细化。
已有的旧式方案级授权（阶段不带 `contract`）保持整份清单绑定。

- 你同意授权覆盖全部阶段时，Agent 在第一个阶段的分支上运行 `harness approve --branch <分支> --yes --note "<你的原话>" --stages <阶段文件> [--stage <阶段>]`，同时记下方案级授权，绑定阶段文件与全部阶段的核心契约。
  同一份方案只有一条当前记录，重新授权会覆盖它，历次授权都在账本里。
- 一个阶段合并后，收尾检查提示下一阶段：建分支、复制阶段清单与核心契约并提交，再运行 `harness approve --branch <新分支> --yes --from-stages <阶段文件> --stage <阶段>`。
  它不接受 `--note`，原话照搬方案级授权；主分支上的阶段文件与授权时不一致、本分支契约与该阶段授权时的契约不一致、前序阶段还没合入时拒绝。
- 阶段按 `id` 关联分支，建议分支名不符合当前命名规则时改用合规名称，不需要重新授权；`approve --stages` 会提示不合规的建议分支名。
- 授权失效按内容判断，`status`、`merge`、`submit`、评审与收尾检查一致：携带分支改了阶段文件或任何一个阶段的核心契约，或方案在别的分支重新授权后失效；后续阶段分支只看本阶段契约是否与当前方案级授权一致，其他阶段的修订不影响它。
  旧式不带契约的阶段仍按阶段清单判断。
- 阶段分支的 `harness status` 多一行 `stages`，显示已合入几个阶段与下一阶段；方案级授权失效时这一行提示需要你重新授权，收尾检查也只提示、不再生成下一阶段的欠项。

### 风险分级

任务分级的机械部分由 `risk` 配置与 `intent.plan` 共同决定。
每个信号带着自己的要求，一次改动的要求取并集：

| 信号 | 要求 | 来源 |
| --- | --- | --- |
| 写了核心契约 | 实施授权 | `intent.plan.markers` |
| 改了库表相关文件 | 实施授权 | `intent.plan.triggers` |
| 代码改动超过阈值 | 实施授权 | `intent.plan.maxLines` |
| 依赖清单变化 | 实施授权 | `risk.deps` |
| 命中敏感路径 | 人确认 | `risk.paths` |

- 没有任何信号命中的改动自动放行，只要验证与评审通过。
- 要实施授权的信号只在启用 `plan-first` 时执行，缺授权报 `plan_unapproved`。
- 要人确认的信号复用 `harness confirm`，不要求先写方案，缺确认报 `risk_unconfirmed`；它不受 `plan-first` 与 `governance.confirmOnGateChange` 影响。
- 两类要求互不替代：同时命中时，确认不能代替授权，授权也不能代替确认。
- 确认摘要列出命中的信号；只命中风险信号时不再显示“无需确认”。
- 风险确认排在验证与评审之后核对，免得人确认了一份随后验证失败、改完又要重新确认的版本；门禁改动的确认仍排在最前。
- 合并或提交被拒时，拒绝信息会一并列出其他还没满足的人工项（缺授权又缺确认时），让人一次处理完。
- `harness verify --plan` 与 `harness verify --branch` 的输出里有 `RISK` 行，提交前就能看到命中了哪些信号，不用等到合并才发现。
- `risk.exclude` 豁免敏感路径下的文档与测试夹具（默认 `**/*.md`、`**/testdata/**`、`**/test/**`、`**/tests/**`、`**/__tests__/**`、`**/fixtures/**`），写错形状同样按需要人确认处理。
- 删除或重命名敏感路径下的文件同样命中。
- 判定读主分支的配置，任务分支放宽不了自己的档位；分支改了 `risk` 或 `intent.plan` 属于门禁改动，确认摘要列出改前改后。
- `risk` 写错形状（例如 `paths` 不是数组）时按需要人确认处理，不会静默放行。
- 观察模式（`risk.mode: "observe"`）：`risk.paths` 与 `risk.deps` 命中的信号只记录、不拦截。
  记录在 `harness status` 的 `risk` 一行、`verify` 输出的 `RISK 观察` 行、`confirm` 摘要、合并与提交的日志里，以及账本 `merge` 与 `submit.ready` 事件的 `riskObserved` 字段，之后可以统计命中频率。
  观察模式只管 `risk` 里的两类信号，代码行数、库表、方案文件这些原有要求照常执行。
  已接入的项目想先试用，在任务分支里加上 `risk` 并写 `"mode": "observe"`；确认误报可以接受后，把 `mode` 改成 `enforce`，两次改动都是门禁改动，要人确认。
- `harness status` 在配置了 `risk` 的项目里多一行 `risk`，`harness submit` 写进 PR/MR 描述的门禁结果里有“风险确认”一行。
- 没有 `risk` 配置的项目行为不变；`init` 只给新项目写默认值，已接入项目要启用就在任务分支里加上这一项，它本身是门禁改动，要人确认。
- `risk.deps` 默认不含锁文件与 `package.json`：锁文件常被 `npm install`、`go mod tidy` 顺带改动，`package.json` 里还有 `scripts` 等无关字段，放进去会让小修复也要走方案；Node 项目默认没有依赖信号，要的话自己把对应文件加进 `risk.deps`。
- `init` 给新项目写 `"mode": "observe"`：先记录命中、不拦截，看过真实命中情况后把 `mode` 改成 `enforce` 才开始执行；改动是门禁改动，要人确认。
- 默认的敏感路径只放 CI 与部署文件；认证、支付一类目录名因项目而异，接入时按项目补充。

### 方案评审

先方案后实施的任务，方案提交到任务分支后、交给你之前，Agent 可以让另一个模型审一轮方案：

```sh
harness review-plan --branch feature/login        # 默认只展示 high 及以上的发现
harness review-plan --branch feature/login --all  # 展示全部
harness review-plan --branch feature/login --timeout-seconds 300 --attempt-timeout-seconds 90
harness review-plan --branch feature/login --max-queries 25  # 调整读仓库的查询次数上限
```

代码评审发生在实施之后，并且把验收清单当作既定标准；清单本身有遗漏或理解偏差时，实现会照着错的标准通过评审。
方案评审补的就是这一段：失败路径与边界有没有漏、验收条目能不能判定对错、与已有实现是否冲突、有没有范围蔓延、三份文件之间是否矛盾，以及有没有可以具体删掉的冗余内容。

> 注意：评审者读到的文件内容会随提示发往评审端点，请确认端点是你自己配置的，与代码评审的要求相同。
> codex 与 command 评审者没有工具层的密钥屏蔽，能读到 Worktree 里的任何文件，包括被 `.gitignore` 忽略的 `.env` 等本机文件，这些内容会随评审流程发往它们各自的端点。
> 评审者是 codex 或 command 时，请先确认这一点可以接受；claude 评审者在工具层屏蔽了密钥类文件。

处理流程：

1. Agent 在方案提交到任务分支后运行 `harness review-plan`。
   评审者复用本机 `reviewers.json` 的排序和密钥擦除规则，前一个失败或超时后尝试下一位，配置方式见[本机评审者文件](#本机评审者文件)。
2. 没有配置评审者、全部失败或结果不可信时，Agent 把原因告诉你并继续交付方案，不会为此换更弱的评审者。
   各类原因的含义与处理见下文“常见情况与排查”。
3. 有结果时，Agent 逐条判断采纳与否，记在 `spec.md` 的“方案评审意见与处理”一节。
   采纳的写改了什么，不采纳的写理由。
4. 采纳了 high 及以上的意见并实质修改方案后，才跑第二轮，最多两轮。
5. 把方案交给你。你仍然是唯一的实施授权人。

它是建议，不是门禁：不写评审或证据记录，不影响 `approve`、`merge`、`submit`，也不会让已有评审过期。
账本只追加一条 `plan.review` 事件（评审者、模型、各级别发现的数量、是否有仓库可读、费用），用于统计方案评审值不值。

#### 输出示例

下面是格式演示，内容为虚构。
每条发现带级别、类别、出处、概括、具体场景和建议；low 与 medium 默认只给数量。

完成行的评审者摘要写明评审者名称、客户端、模型和 effort，由备选完成时也会注明；没配 effort 的写“effort 客户端默认”。
Agent 交出方案时把这一行转告你，这样方案评审用了什么配置不必再去翻命令输出。

```text
方案评审完成: claude-main / claude / opus / effort max，可读仓库
  [high] failure-path plan.md#步骤 3 导入失败时没有回滚
      场景: 第 2 批写入失败后，前 1 批已落库，重试会产生重复数据
      建议: 补充事务边界或幂等键，并在验收清单里加一条失败回滚条目
  另有 2 条低于 high 的发现（medium 1，low 1），加 --all 查看
```

类别有 `failure-path`、`acceptance-quality`、`existing-conflict`、`scope-creep`、`inconsistency`、`redundancy` 和 `other`。
`redundancy` 只用于能够指出具体位置，且删除后不损失行为、权限、验收或证据含义的重复内容。
评审者只给发现，不给通过或拒绝的结论。

#### 常见情况与排查

| 输出里的提示 | 含义 | 处理 |
| --- | --- | --- |
| `没有评审者给出结论` 及逐位原因 | 所有评审者都被跳过或失败 | 用 `harness reviewer list` 查看本机评审者，按原因补全；Agent 把原因转告你并继续交付方案 |
| `单次评审超时，已终止` | 这位评审者用满单次时限，命令自动换下一位 | 方案很长时用 `--attempt-timeout-seconds` 调大后重跑 |
| `方案评审总时限耗尽` | 共享的总预算用完，评审结束 | 用 `--timeout-seconds` 调大后重跑 |
| `方案评审输出 ... 非法` 或 `缺失` | 评审者的输出没通过结构校验，按失败处理并换下一位 | command 评审者要让命令按 findings 的结构化格式输出；命令会自动换下一位，全部失败时按第一行处理 |
| `评审者改动了工作区 <路径>，这次评审结果不可信` | 评审前后 Worktree 的 HEAD 或 `git status` 变了 | 检查 `git status` 确认改了什么，处理后重跑；本次结果不要采信 |
| `仓库查询超限，改为只看方案文件与预取片段` | 评审者读仓库超过次数上限，同一位评审者不读仓库重试 | 结果仍有效，但没有完整核对仓库；需要核对时用 `--max-queries` 调大后重跑 |
| `没有读仓库，只看了方案文件` | 任务分支没有检出在任何 Worktree 里 | 把分支检出到 Worktree 后重跑 |
| `分支 ... 上没有方案文件` | 分支上没有命中方案标记的文件 | 先按项目约定写好方案并提交 |

#### 方案评审的机制细节

- 评审阶段默认共享 1200 秒总时限，每位最多 600 秒。
  `--timeout-seconds` 和 `--attempt-timeout-seconds` 接受 1 到 3600 的整数秒。
  首个评审者只预留一次备选评审时段，不会因为配置了多位评审者就把首轮时间均分。
  例如默认值下配置了 3 位评审者：第一位最多用 600 秒，另外 600 秒留给后面的评审者；第一位很快失败时，总预算基本还在，下一位仍可用满 600 秒。
  单次超时会回退，总时限耗尽会结束评审，收到 Ctrl-C 或 SIGTERM 会取消并终止当前评审进程。
- 运行中定期显示当前评审者、已用时间、剩余总预算和最近活动。
  Claude 提供模型响应、只读查询与重试等事件，并区分思考、正文、工具参数与结论四类输出，只显示各自的累计字符数；Codex 提供回合与命令事件，通用命令以子进程输出作为活动信号。
  进度只显示事件摘要，最终结论仍需通过结构校验。
- 评审前 harness 先把方案里引用的现有代码预取进提示：从验收清单、spec、plan 里识别 `路径`、`路径#L12`、`路径#L12-L30`、`路径:12` 与相对链接，按分支提交截取引用行前后的片段。
  最多 30 处、总量 8 万字符，只读提交里的文件；密钥类路径、方案自身、不存在或有歧义的引用一律不预取。
  评审者先用这些片段核对，不必自己在仓库里翻找。
- 读仓库有次数上限：评审者默认最多做 15 次仓库查询（Claude 的工具调用、Codex 的命令），用 `--max-queries` 调整，接受 1 到 100 的整数，超过就终止这一次评审，同一位评审者保留预取片段、关掉仓库工具重试一次，结果会标注“仓库查询超限，改为只看方案文件与预取片段”，账本里 `readsRepo` 为 `false`、`queryLimited` 为 `true`。
  评审者在读仓库上反复核对而迟迟不交出发现时，这是兜底，避免把整个单次时限耗在查询上。
- claude 评审者在任务分支的 Worktree 里运行，可以读整个仓库来核对已有实现，但没有任何写入类工具：只开 Read、Grep、Glob 和只读的 git 查询（`log`、`show`、`diff`、`grep`、`blame`、`ls-files`、`status`），`Edit`、`Write` 被禁用。
  `.env`、`*.pem`、`*.key`、`id_rsa*`、`credentials*` 在工具层被屏蔽，评审者的系统提示也要求不碰这类文件。
  评审前后会比对 Worktree 的 HEAD 与 `git status`，发现被改动时报错，不采信这次结果。
- codex 与 command 评审者同样在任务分支的 Worktree 里运行，但约束更弱：codex 用只读沙箱，command 是你自己写的任意命令，只能靠约定。
  它们没有 claude 那样的工具白名单，也屏蔽不了密钥文件，数据外发风险见上文“注意”。
  只读由事后比对兜底：评审前后 Worktree 的 HEAD 或 `git status` 变了，这次结果不被采信。
- 任务分支没有检出在任何 Worktree 里时，所有评审者都只看方案文件，输出会写明“没有读仓库”。

### 如何表达需求与后续协作

用自己的话描述想法、问题或希望的变化即可。
下面是普通需求示例，不是必须照抄的提示词模板；用户不需要预先填齐验收标准、安排工作流程或重复交付要求。

#### 大需求：先讨论，再授权实施

```text
给系统增加用户登录和权限管理功能，支持管理员创建用户、分配角色，并限制不同角色可以访问的页面和接口。
```

涉及登录和权限管理时，Agent 应先探索已有能力，再与你讨论登录方式、角色权限、现有用户数据兼容等关键问题。
关键问题已明确或由你标为待定后，Agent 主动整理验收清单、行为说明与实施方案，保留未决问题并说明影响，不需要你发出结束澄清或开始写方案的指令。
方案交付后它应停下，等待你明确同意实施该方案，再按规则记录授权、先红后绿并连续实施。
提出需求与批准实施是不同阶段，不能从初始需求推定你已经批准尚未交付的方案。

#### 小需求：核实范围后可以直接实施

```text
在创建用户的表单中增加邮箱格式校验，输入不合法时显示错误提示，并阻止提交。
```

Agent 核实这只是现有表单的局部校验，不需要调整接口、数据结构或权限且满足小任务条件后，可以直接实施，并验证合法与不合法邮箱的提交行为。
发现影响越界时，应停止直接实施，转入讨论、方案和授权流程。
如果用户当前只要求分析、评估或讨论，仍保持只读，不能因为需求看起来小就动手。

两类任务都由 Agent 整理验收标准，先查证仓库与已有契约，只对无法自行获得且影响结果的关键信息向你提问；产品语义和权限边界没有明确依据时仍需确认。
Agent 按规则准备工作环境、执行验证与独立评审，并在交付时主动给出结果入口、验收证据、最终合并状态和未完成项。
用户可以补充约束或调整节奏，但不需要记住固定话术来触发这些职责。

### 分支命名

分支命名运行时以 `.harness/policy.json` 的 `branch-name` 规则为唯一机器判定来源，Agent 和程序读取同一份要求。
首次接入先调查项目已有明确命名规范，有则优先转写到 `init` 生成的 `branch-name` 规则，首次提交接入改动前完成对齐；没有明确约定时才使用下面的默认规则。
对齐只调整这条规则，保留其他 presets、`commit-message` 和项目规则；已有 policy 不自动覆盖。
项目原有规范说明及出处继续保留，并与 policy 保持一致，不由运行时解析自然语言来选择执行要求。
例如项目明确采用 `team/ABC-123` 格式时，将 `pattern` 写成 `^team/ABC-[0-9]+$`，并同步这条规则的 `example` 和 `fix`。

`init` 生成的默认规则：

```json
{
  "id": "branch-name",
  "kind": "branch-name",
  "pattern": "^(feature|fix|docs|refactor|test|chore)/[a-z0-9]+(?:-[a-z0-9]+)*$",
  "example": "feature/add-policy-check",
  "reason": "任务分支名称必须符合项目分支规范",
  "fix": "使用类型前缀和小写 kebab-case 任务描述，例如 feature/add-policy-check"
}
```

默认名称采用 `<type>/<task>`，允许 `feature`、`fix`、`docs`、`refactor`、`test`、`chore` 前缀，任务描述使用小写英文和数字，单词以 `-` 分隔。
例如 `feature/add-policy-check`、`fix/123-login-timeout`、`docs/update-install-guide` 都符合默认规则，客户端名称前缀、大小写混用和下划线不符合。
`release/`、`hotfix/` 默认不豁免，需要时在项目的 `pattern` 中明确允许。

| 字段 | 要求 | 说明 |
| --- | --- | --- |
| `id`、`kind` | 默认均为 `branch-name` | 生效的 `branch-name` 规则最多一条 |
| `pattern` | 必填非空字符串 | JavaScript 正则，匹配实际分支名称；默认正则限定完整名称 |
| `example` | 可选字符串 | 拒绝时展示的正确命名示例 |
| `reason`、`fix` | 必填非空字符串 | 拒绝时展示的原因与正确做法 |

规则存在即执行，沿用 `disabled` 按规则 ID 关闭，例如 `"disabled": ["branch-name"]`。
自定义命名直接修改 policy，并同步项目原有规范说明；运行时只读取 policy，不同时执行另一套自然语言判定。
`upgrade` 更新规则指引和托管块，保留项目的 policy 配置。

| 位置 | 什么时候 | 不合规时 |
| --- | --- | --- |
| Agent 实时拦截（`PreToolUse`） | 对本仓库执行可静态识别的 `git worktree add -b`、`git switch -c`（`--create`）或 `git checkout -b` 之前 | 拒绝该工具调用，提示实际名称、规则和命名示例（如已配置） |
| `pre-commit` 钩子 | 每次提交，包括手工提交 | 拒绝提交，不产生提交 |
| `harness status` | 只读检查 | 列一项 `branch-name` 并标 `FAIL` |
| `harness merge`、`harness submit` | 交付之前 | 以 `bad_branch_name` 再次拒绝，绕过钩子或提交后改名也不能通过 |
| `harness doctor` | 项目诊断 | 规则配置错误时显示 `project:branch-name` |

提前检查要求客户端工具钩子已启用，并且能从直接命令确定目标是当前仓库及其新建分支的名称。
已有分支的挂载、分离检出、可能重置分支的 `-B` / `-C`、隐式建分支、脚本或动态参数不由这层命名检查拒绝。
未经过工具钩子的操作不受提前检查约束，后续的提交与交付检查仍然生效。

`verify`、`review` 面向提交内容，不因分支名称不合规而拒绝；任务分支提议的规则配置错误仍会在开始检查或调用评审者前报出，避免错误配置进入主分支。
检查前先按 Git 解析实际分支：`HEAD` 使用当前分支，`refs/heads/feature/login` 使用 `feature/login`，远程跟踪引用去掉实际远程名前缀后判断。
配置中的主分支名豁免任务命名要求，原有主分支写入保护继续生效；`origin/main` 等远程主分支仍可按下面的同步流程走门禁。
SHA、tag、detached HEAD 可用于纯内容验证与评审，不会被认定为分支命名通过；启用规则后的交付必须有明确的分支来源，detached HEAD 提交会被拒绝。
不合规时先修正任务分支名，并核对验收清单路径与 `harness status` 的结果；已有内容证据与评审仍有效时直接复用，不因只改分支名而重复执行。

实际判定以主分支 policy 为准，任务分支修改自己的规则不能放宽本次门禁；首次接入尚无主分支配置时，沿用接入分支提议配置和人工确认流程。
规则变更经人工确认合入主分支后生效。
字段类型错误、未知字段、无效正则或重复规则以 `branch_name_rule_invalid` 报告；任务分支提议的规则和最终合并结果都要检查，错误配置不能进入主分支。

### 一次任务

用户提出需求后，Agent 先理解需求并判断任务分级，再按相应流程负责澄清、工作环境准备、实现、提交、验证、独立评审和按项目交付方式的交付。
分支和 Worktree 按项目规则处理，不需要用户逐条安排命令。
下面是 Agent 执行的命令参考，以独立任务 Worktree 为例：

```bash
cd <项目>
git worktree add -b feature/login ../<项目>-login main
cd ../<项目>-login
# 先写简短验收清单 .harness/acceptance/feature-login.md
# 实现并提交
# 提交后按 .harness/rules/method-review.md 自审（含按 diff 核对适用安全项），发现问题先改完再提交一次
harness verify --branch feature/login   # 选检查，在固定检出里执行，写签名证据
harness review --branch feature/login   # 独立评审
harness status --branch feature/login   # 只读：还差哪几步才能交付
harness status --handoff --branch feature/login   # 只读：生成跨会话 Markdown 交接视图
harness merge  --branch feature/login   # 本地交付：核对证据与评审，更新本地主分支
# 远程交付改为：
# harness submit --branch feature/login # 推送核对过的提交，创建或更新 PR/MR
# harness sync                       # 平台合入后，快进本地主分支
```

- `harness verify --plan --branch <分支>` 只列出会执行、记为未执行、合并后检查和仅提示的检查，不执行也不写证据；选中了写错的检查时以 `ERR` 列出并附改法，退出码为 1。
  `verify` 的输出里写明配置来源（例如 `配置来源 main@1a2b3c4d5e6f`）：门禁判定只读主分支的 `.harness/*.json`，任务分支里改的同名文件不参与判定，配置来源能省掉按错误提示改分支配置的试错。
  分支名解析不到时报 `分支不存在` 并列出相近的本地分支，不把 git 的 fatal 原文抛给用户。
  配置了 `testFirst` 或 `coverage` 且这次改到它们管的文件时，另以 `RUN` 列出（标明 `mode` 与文件数，验证里复算）；`--json` 输出里是 `testEvidence`。`testFirst` 与 `coverage` 写错时同样以 `ERR` 列出。
- `extended` 检查在外部成功后，用 `harness attest --branch <分支> --check <检查ID> --command "<实际命令>" --report <报告>` 登记；下一次 `verify` 把它列为 `ATTESTED`，评审会收到实际命令与报告摘要。
  登记分两条路。这条分支为该项检查写过合并后义务时，按义务当时的定义登记：先取合入前证据里签名过的 `postMerge[].check`，取不到再用义务的分支顶端提交里的定义并与义务快照核对；两条都确认不了就报出已尝试的分支顶端，不会把报告登记成同名的合并前证据。这样主分支删掉这项检查、或把同名检查挪到合并前，旧义务都仍然关得掉。
  没有义务时用门禁配置里的定义：已接入项目取主分支，首次接入取接入分支；任务分支里自己改的配置不参与，所以分支创建于项目接入之前也能登记。
  报告最多 10 MiB，末尾最多 80 行、6000 字符作为摘要进入评审提示并发往评审端点，登记前必须确认已脱敏；密钥与凭据文件会被拒绝。
  命令只用于本机证据与评审，不写入 PR/MR 描述；平台只收到检查 ID 与报告 SHA-256。
  命令、`--note` 与报告摘要登记时会按名字遮盖常见凭据：`--token`、`--password`、`--api-key` 这类选项的值，`GITHUB_TOKEN=`、`API_KEY=` 这类赋值，`Authorization` 头与 `Bearer` 令牌，URL 里的用户信息与 `access_token=` 查询参数，保存和发往评审端点的都是遮盖后的内容。
  这是启发式，认不出的写法（位置参数里的密码、短选项）仍可能漏掉，所以命令里不要直接写凭据，改用环境变量或配置文件。
  需要后置到合并之后的检查见“合并后验收：完整示例”。
- 修复期间可运行 `harness verify --check <检查ID>` 做定向验证，默认读取当前任务 Worktree 的未提交内容；加 `--committed` 才读取当前提交。
  定向结果写入独立的 `verify-targeted` 记录，不能替代正式 `evidence`，也不会覆盖已有的正式证据。
  `harness review --exploratory` 同样只写独立的 `review-exploratory` 记录，可用于早期探索，不要求正式证据，也不能用于交付。
- 核心契约或验收清单可用 `<!-- harness:evidence id="<verify.json 中 extended 检查的 ID>" phase="pre-merge" -->` 声明必需证据，ID 必须真实存在。
  首次记录授权时 `approve` 会先校验这些声明，非法、重复或不是 extended 的声明直接拒绝，避免授权后才在验证阶段报错；改完契约再通过，就要人重新确认了。
  评审调用评审者前检查一次，`merge` 与 `submit` 对实际集成结果再核对；缺失、未知 ID、阶段错误或报告过期返回 `evidence_incomplete`，预检阶段不会调用评审者。
  必需检查没有命中当前改动时，计划阶段返回 `evidence_scope_mismatch`，先核对 `when` 的覆盖范围，不自动把报告塞进计划。
  报告按具体检查定义和覆盖文件复核，新增无关配置不会让有效报告失效；只有任务与主分支合并后的实际范围才用于最终判定。
  补登记后同一提交可以重新评审；未声明的 `extended` 继续只披露，不自动阻断。
- `review --json` 与 `status --json` 输出结构化结果，区分正式完成、预检阻塞、定向调试和探索性评审。
  正式评审的 `rejectionReasons` 可同时包含 `blocking_findings`、`requirement_partial`、`requirement_unmet`、`requirement_unknown` 等原因。
  历史发现无法可靠匹配时标为 `pending_recheck`，不会因为换措辞或下一轮没有提到就自动视为已修复。
  只有确定性指纹相同的阻断发现才累计轮次，连续三轮未解决时提示停止盲目重试并上报已尝试路径。
- 提交之后、`verify` 之前按 `.harness/rules/method-review.md` 自审：验收清单能逐条对上证据、提交说明与 diff 一致且格式合规、没有漏提交的文件与无关改动、diff 之外的调用方与文档已经一起改。
  还要沿实际 diff、调用方和相关数据流核对适用的命令、SQL、路径、URL、反序列化、HTML、权限与敏感信息安全项；无关类别不用逐项填表，适用但未检查的标 `not_evaluated` 并说明影响与补验方式。
  自审不是门禁，不留记录，结论也不交给独立评审。
  自审改出的新提交会让证据与评审作废，所以它放在 `verify` 之前，不放在 `verify` 与 `review` 之间。
- 分支上有新提交或改写过提交后，自动证据与评审随之失效，重新 verify、review；外部证据按检查覆盖文件判断，无关文档变化不会使其失效。
  合并复用外部证据时也校验当前检查定义与实际合并结果的覆盖文件，不能只看上次 `verify` 曾列为 `ATTESTED`。
  测试、夹具、配置或被测实现发生变化并命中 `when` 时，须补验并重新登记。
- `merge` 发现没有证据、主分支的新改动波及了某些检查，或检查配置变了时，会自己重跑需要的检查；评审不会自动重做，没有通过的评审直接拒绝合并。
- 主分支在评审之后改了本分支也改过的文件时，`merge` 以 `review_stale` 拒绝，`status` 也会报出来；在任务分支上 `git merge main` 并提交，再重新 verify、review。
- `merge --dry-run` 只做核对，不更新主分支。
- `merge`、`submit` 与 `sync` 共用一把合并锁，串行写入主分支。锁被占用时命令在 `merge.lockWaitSeconds`（默认 120 秒）内自动重试，超时后以 `merge_locked` 拒绝，重新运行即可。
- 核对期间主分支被不经过合并锁的操作推进时，`merge` 按新基线自动重放一次核对，确认记录按新的合并结果里的门禁内容摘要核对；连续前进才以 `main_moved` 拒绝，重新运行即可复用已有证据。
- 配置了 `phase: "post-merge"` 的检查不阻塞合并前门禁；本地合入后，或远程平台合入并 `sync` 后，按 `howToVerify` 执行并用 `attest` 登记。`status` 与收尾检查会跟踪到合并后验收完成。
  跟踪靠合入时写下的义务记录，不靠分支当前顶端的证据：
  - 义务按“检查 ID + 合入时的分支顶端”各一条，本地在 `merge` 更新主分支之前写，远程在 `submit` 时写；分支顶端已包含在主分支里即到期，没到期的不算待办。
  - `attest` 成功后，同一检查下、分支顶端已包含在被测提交里的全部义务一并关闭，所以修复分支登记通过后，原分支的义务也随之关闭。
  - 被测提交默认是登记时的主分支；测试之后、登记之前又有别的任务合入时，用 `--at <提交>` 指定实际被测的那个提交，它必须是当前主分支的祖先。
  - `harness status --post-merge` 列出全仓库到期而未登记的义务，有待办时退出码为 1；`status --branch` 在已合入但待验收时退出码同样为 1。
  - 记录验签失败（例如密钥轮换）时按待办处理，重新登记即可关闭；分支被删除后仍可用原分支名登记。
  - 平台以 squash 或 rebase 方式合入时按内容识别为已合入，规则见“远程交付：提交、同步与本地模式的区别”。
- `merge` 在哪个 Worktree 里运行都可以，但主 Worktree 必须停在主分支，没有已跟踪文件的未提交改动，也没有进行中的 merge、rebase 或 cherry-pick 等 git 操作。
  未跟踪或忽略的文件只在与本次检出冲突时阻塞；不冲突的文件原样保留。
  只用一个目录工作时，合并前先切回主分支。
- 合并有冲突时，在任务分支上 `git merge main` 解决冲突并提交，再按 `status` 补齐仍适用的门禁。
- 合并后任务 Worktree 保留，需要时按下面的“清理任务 Worktree”清理。

门禁拒绝时：

- 验证入口失败先按下面的“验证入口受阻时”做最小诊断，区分缺失证据与目标行为失败。
  找到符合项目规则且覆盖同一验收行为的定向入口时，继续完成验证；必需 `gate` 仍须通过，不能用外部证据跳过它。
- 验证失败、未达上限的评审拒绝、`review_stale`、合并冲突、`branch_name_rule_invalid`、`bad_commit_message`、`branch_commit_rule_invalid`、`branch_moved`、`main_moved` 这类拒绝，由 Agent 按原因处理，按 `status` 补齐仍适用的门禁后交付，不需要你安排。
  `branch_name_rule_invalid` 只有在任务分支提议的规则有误时才由 Agent 修正；主分支上已生效的规则有误时，需要人修正主分支配置。
- 修复只能改实现、测试或提交本身：任务分支放宽不了门禁，删测试、弱化断言、跳过检查也被项目规范禁止。
- 涉及门禁或风险改动时由人核对合并结果后确认。
- 其他需要人处理的情况如下。
  - `plan_unapproved` 表示需要有效的实施授权，例如大改动还没有方案授权。
  - `plan_reconfirm` 表示已经授权、但授权材料在授权后改过；实施可以继续，交付前由人确认新内容。
  - `platform_missing` 需要安装并登录对应的 CLI。
  - `platform_failed` 只有确认为登录或权限问题时才请人处理。
  - `version_missing`：同步来的主分支锁定的 harness 版本本机没装，由人运行 `install --version`。
  - `push_rejected`、`not_fast_forward` 或 `request_changed` 需要核对远端任务分支、本地主分支或原 PR/MR 的状态。
- 暂时故障先核对远端状态，按 `submit` 的阶段记录接续。
  如果平台尚未恢复，`status`、交接视图和收尾检查会提示同一条后续操作。

交付时用户检查：

- 从约定入口观察到需求中的结果，正常路径与约定边界都有验收证据。
- 验证与独立评审结果明确，缺少验收清单时不能把工程质量评审当作需求已经验收通过。
- 交付状态明确，并列出分支、提交、任务工作区与未完成项：本地交付是已合并、待用户同意合并或阻塞；远程交付是已提交 PR/MR 等平台合并、平台已合入并已同步或阻塞。

### 跨会话交接

`harness status --handoff --branch feature/login` 输出 Markdown 交接视图，默认分支同样是当前分支。
它只读取现有 Git、Worktree 与签名记录，不运行验证或评审，也不创建交接文件、账本事件或另一份状态真源。

视图包括分支与主分支完整提交、交付方式、方案文件、有效实施授权原话、验收清单正文、Worktree 未提交改动、当前有效验证与评审证据、阻塞、相关上报、下一步命令和恢复入口。
授权已失效或证据缺失时保持未决状态，不把历史记录写成当前有效事实。
外部副作用和恢复点没有结构化记录时会明确标出，接手者仍须核对实际上报、方案和运行环境，不能把“未记录”理解为“不存在”。

```bash
harness status --handoff --branch feature/login > /tmp/login-handoff.md
```

`--handoff` 与普通 `status` 使用相同的就绪退出语义，未就绪或仍有合并后验收义务时退出码为 1；它与 `--post-merge` 互斥。
授权原话、验收正文和上报等动态内容会按名字遮盖常见凭据，但脱敏是启发式的，粘贴到外部系统前仍须人工检查。

### 验证入口受阻时

验证命令失败只证明这条入口没有提供所需证据，不等于目标验收已经失败，也不等于真实 UI 或后端行为无法验证。
例如全局 UI 台账在浏览器启动前失败时，应核对项目是否允许定向浏览器测试，并用真实页面验证本次受影响交互。
只加载页面、只跑静态检查或单元测试，不能代替未覆盖的真实交互、权限或持久化证据。

Agent 先做最小诊断：

1. 对照验收清单与项目规则，列明必要验收、已有证据和仍缺的证据，区分 `gate`、可选的合并前 `extended` 与合并后义务。
2. 阅读每项检查的 `outcome`、`reasonCode`、日志与最终执行计划，确认失败发生在执行前还是已进入目标行为。
   `not_run` 的 `blockedBy` 列出上游阻断项，不能把它们逐个称为测试失败。
3. 声称存量问题时给出已有报告、同条件的定向基线复现或可比日志，不能只凭报错文件未修改或普通非零退出判断。
4. 核对等价合法的定向入口或隔离环境，在现有授权内补齐必要证据并写明覆盖范围与局限。
   不弱化断言、不替换被测实现、不绕过必需 `gate`，也不默认全量基线排查或扩修无关问题。
5. 必要验收仍无法完成且需要权限、业务判断或超出授权的改动时，再用上报交给人决定。
   同一个问题连续三轮没有解决时按规则停下，不要求穷尽所有可能入口。

合并前 `extended` 仍为可选检查，未登记时如实列入未执行项，不因某条入口失败自动升级为硬门禁。
这不免除项目明确要求的验收；需要的外部验证成功后，仍用 `attest` 登记实际命令与报告。
已经上报的技术阻塞消除后用 `escalate resolve` 记录原因和证据，继续验证、评审与交付，不把技术恢复冒充用户豁免。

### 清理任务 Worktree

默认情况下合并后 harness 不删除任务 Worktree：会话常常还停在里面，也可能要回来补改。
合并输出和 `harness doctor` 会报告已合并但还没清理的 Worktree 有几个。
需要手工清理时对 Agent 说：

```text
我想清理已经完成的任务工作区。
```

Agent 应先给出预览，列出具体目录、分支、会连带删除的本机文件和跳过原因，不立即删除。
用户授权安全清理后，Agent 逐项检查并执行，异常对象自动保留，其他安全对象继续处理。
含本机文件的目录需要你明确同意删除这些文件；不同意的目录保留。
下面是 Agent 使用的命令参考：

```bash
harness worktree clean                            # 预览，不删除
harness worktree clean --yes                      # 删除可清理的 Worktree 与分支
harness worktree clean --yes --with-local-files   # 含本机文件的也一起删
```

预览要逐个读取每个 Worktree 的状态，上百个 Worktree 需要二三十秒，开始时会先输出正在检查多少个。
批量执行时，每个对象在运行关联清理命令前和真正删除前都会重新检查；出现未提交文件、本机文件、未合并提交、进程或锁定时，只保留该对象，其他安全对象继续处理。
每个 Worktree 要删掉几万个文件，还要运行清理命令，一个常常需要好几秒。
删除时每处理一个就在 stderr 输出一行进度和用时，结果汇总写到 stdout。
中途按 Ctrl-C，会处理完当前这个 Worktree 再停下，并列出已完成的部分；再按一次立即退出。
清理命令和 git 在独立的进程组里运行，Ctrl-C 不会把它们打断在半路，重新运行会接着处理剩下的。

可清理的 Worktree 要同时满足：

- 检出的提交已在主分支上：有分支的看分支，分离头指针（例如 Codex 建的 Worktree）看 HEAD。
- 不是刚建好的：建好不到 24 小时、还没有新提交的 Worktree 和主分支指向同一个提交，看起来已合并，其实是刚开始的任务，按 Worktree 自己的 HEAD 日志认出来后跳过。
  建好超过 24 小时、一直没有提交的，已经没有独有的内容，可以清理。
- 没有未提交或未跟踪的文件。
- 没有进程的工作目录停在里面：Linux 读 `/proc`，其他系统用 `lsof`，只看得到当前用户的进程。
  每条命令都新开 shell 的客户端看不出来，例如 DeepSeek Harness 的主进程停在它自己的 profile 目录里，它正在用的 Worktree 要先锁定。
- 没有被 `git worktree lock` 锁定；想保留某个 Worktree，锁定它即可。

主 Worktree、命令当前所在的 Worktree 和 verify 的固定检出永远不删。
其他会话还要用的 Worktree，清理前锁定，用完再解锁：

```bash
git -C <主 Worktree> worktree lock <Worktree 路径>
git -C <主 Worktree> worktree unlock <Worktree 路径>
```

- 删除用不带 `--force` 的 `git worktree remove`，分支用 `git branch -d`；分离头指针的 Worktree 没有分支可删。
- `git worktree remove` 会连带删掉被忽略的文件，例如 `node_modules` 和构建产物，预览里逐个列出。
  其中本机文件（`.env` 这类环境文件、私钥、凭据）默认整个 Worktree 跳过，加 `--with-local-files` 才删。
  这份清单由固定清单与项目的读取保护规则取并集，读取限制放宽不会让清理连带删掉本机配置。
- 目录已经被手工删掉、只剩 git 记录的，清理记录与分支。
- Worktree 起的服务、建的数据库不会跟着删除，在 `.harness/config.json` 里配置删除前要运行的命令：

```json
{ "worktree": { "cleanup": [["make", "worktree.dev.down"], ["make", "worktree.db.drop"]] } }
```

命令在 Worktree 里依次运行，可以用 `{worktree}`、`{main}`、`{branch}` 占位符，或同义的 `HARNESS_WORKTREE`、`HARNESS_MAIN`、`HARNESS_BRANCH` 环境变量。
这些受信命令属于任务环境的正常清理动作，用户授权安全清理后由 Agent 执行，不需要逐项另行确认。
任一命令失败就保留那个 Worktree，结果里写明原因。
命令跑的是那个 Worktree 自己检出的文件，较早的检出里可能还没有这些目标，命令失败后那个 Worktree 会一直留着；这种情况先判断目标存在再执行：

```json
[["sh", "-c", "make -q worktree.dev.down >/dev/null 2>&1; [ $? -eq 2 ] || make --no-print-directory worktree.dev.down"]]
```

`make -q` 在目标不存在时退出码为 2，写在被 include 的文件里的目标也能认出来；用 `grep` 查 Makefile 认不出这种目标，清理会被静默跳过。

这份配置从主分支读取，改动属于门禁改动，合并前由人确认。
有进程停在里面的 Worktree 在运行清理命令之前就被跳过，还开着服务的先在那个 Worktree 里停掉。

需要交付后自动清理时，在主分支配置 `"worktree": { "autoClean": true, "cleanup": [] }`。
默认 `false`；开启相当于持续授权删除符合以下严格条件的本次任务 Worktree，而不是每次交付后再确认一次。
本地交付在 `merge` 成功后执行；远程交付在 `submit` 后不清，必须等平台合入并 `sync`。
每次只处理本次交付分支，远程同步只处理有匹配且验签通过的 `submit ready` 记录、记录提交等于分支顶端并已合入的分支。

自动模式除沿用上述条件外，还要求合并后验收义务已经全部关闭；无法检查进程时直接保留，不只给警告。
本机文件始终导致保留，不存在自动等价于 `--with-local-files` 的入口。
清理命令失败、读取状态失败或其他判断失败都保留并报告，不改变已经完成的合并或同步结果。

合并输出和 `harness doctor` 报告的“已合并但还没清理”的数量只看提交是否已在主分支上、是否锁定，不检查未提交文件、本机文件和进程，所以通常比预览里可清理的多。
`harness worktree clean` 只处理还有 Worktree 的分支；Worktree 早已删掉、只剩本地分支的，不在它的处理范围内。

### 验收清单

清单放在 `.harness/acceptance/<分支名>.md`，分支名里字母、数字、`.`、`_`、`-` 以外的字符换成 `-`，例如 `feature/login` 对应 `.harness/acceptance/feature-login.md`。
直接实施和先方案后实施的任务都要写。
小任务只保留适用的几条，最多 7 条独立、可判定的结果项。
超过 7 条时按先方案后实施处理，不得为了凑数合并独立的安全、权限、兼容性或失败行为。
测试命令、证据详情和解释性文字不单独计数。
每条写成能用测试或命令验证的结果。
清单可以随任务分支提交，评审会标注它“尚未经人工确认”；也可以先合入主分支。
从主分支继承、在任务分支上没有改过的清单，仍按主分支上确认过的清单对待。

- 有清单时评审必须逐条核对合并前内容，需求符合度评成 `unknown` 或 `unmet` 都会被拒绝。
- 默认所有章节都是合并前验收；只有 `## 合并后验收` 这个二级章节会后置，到下一个同级标题为止。该章节与 `verify.json` 中对应的 `phase: "post-merge"` 检查用于描述同一批后续义务，不影响本次合并前评审。
  该章节有内容但本次改动没有选中对应检查时，验证以 `acceptance:post-merge` 配置错误失败，不能评审或合并。
  这条判定与项目有没有配置过后置检查无关：只要清单写了真实的合并后条目，本次改动就必须命中至少一项 `post-merge` 检查。
  报错的改法按状态区分：首次接入阶段主分支还没有配置，按接入分支的配置改；分支已有合并后义务时给出两种选择（只是措辞或说明变动就还原章节后重跑，确实新增了验收要求才去主分支配置检查）；其余情况说明门禁配置只从主分支读取，并给出三条路径（改成合并前 `extended` 并 `attest`、另开分支把检查合入主分支后重新验证、确认不需要时删除章节）。
- 合并后验收不要求有部署环境，也不排除部署环境：它用于合并前取不到证据、必须等代码进入主分支的检查。能在任务 Worktree 验证的内容仍放在合并前，没有这类需求时不添加该章节。
- 清单经人确认过（在主分支上，或者是记录了实施授权的方案清单，含核心契约范围内的授权后修订）时，需求符合度评成 `partial` 也会被拒绝：清单就是约定的交付范围，要突破核心契约缩小范围，先改契约并由人重新确认。
  任务分支自带、未经确认的清单评成 `partial` 不阻断。
- 没有清单时需求符合度记为 `unknown`，评审只评工程质量，合并时打印提示。
- `config.json` 的 `intent.mode` 设为 `required` 时，没有清单不能合并；设为 `off` 时不再提示。
- `harness status` 的 `acceptance` 一项给出清单的实际路径和有没有：有清单标 `ok`，没有清单标 `!!`，`required` 下没有清单标 `FAIL` 并算作阻塞，`off` 时标 `-`，表示未启用清单要求。

### 合并后验收：完整示例

下面用一个任务从配置走到完成，说明合并后验收怎么用。
它是可选的：没有配置 `phase: "post-merge"` 检查的项目不会产生任何义务，流程与输出都不变。
示例用 Web 服务的登录功能。
harness 不解释检查的内容，换成别的项目只需要改 `howToVerify` 与 `when`。

**什么时候用**

判断标准是：这项证据能不能在合并前、在任务 Worktree 里取得。

- 能取得，并且可以自动执行：配成 `gate`。只有 `gate` 有阻断力，失败就不能合并。
- 能取得，但需要外部环境（真实浏览器、登录态、测试账号）：合并前执行，用 `attest` 登记。
  未登记的合并前 `extended` 检查不阻塞合并，只会列入未执行清单，它不是门禁。
- 取不到，必须等代码进入主分支才有意义：配成 `post-merge`。
  典型情况有三类：依赖由主分支部署出来的共享测试环境，依赖其他服务或其他已合入功能的交互，以及多个任务并行合入后的整体行为。

按项目类型举例，下面只是 `howToVerify` 的写法，harness 不解释其内容：

- Web 服务：主分支部署到测试环境后，针对本次功能的登录 e2e。
- 库：发布到私有仓库的预发布版本，用下游样例工程安装并运行。
- 命令行工具：对主分支构建出的产物运行冒烟脚本。
- 数据迁移：在预发库上演练迁移并核对结果。
- 服务间契约：与下游服务联调。

后置有代价：失败时代码已经进了主分支，harness 没有自动回滚，处理方式见“检查失败时”。
`when` 决定本次改动要不要产生这项义务，范围靠它收窄：只改文档或与登录无关的后端脚本时，没命中 `when`，就没有义务。
具体跑哪些用例，由 `howToVerify` 和验收清单写明。

**1. 配置检查与验收清单**

在 `.harness/verify.json` 里加一项 `extended` 检查并标 `phase: "post-merge"`。
`verify.json` 属于门禁文件，改动要人确认。

```json
{
  "id": "login-e2e",
  "tier": "extended",
  "phase": "post-merge",
  "when": ["src/login/**"],
  "reason": "需要主分支部署后的测试环境",
  "howToVerify": "确认测试环境已部署合入后的主分支，再运行 pnpm e2e --grep login，报告写明提交号"
}
```

在验收清单 `.harness/acceptance/feature-login.md` 里，把后置条目写进 `## 合并后验收` 二级章节：

```markdown
## 应该发生

- 用户用手机号和验证码可以登录。

## 合并后验收

- 测试环境部署主分支后，登录 e2e 通过。
```

清单有这个章节，本次改动却没有选中任何 `post-merge` 检查时，`verify` 以 `acceptance:post-merge` 失败，后置义务不会被静默跳过。

**2. 合并前：照常验证、评审**

```bash
harness verify --plan --branch feature/login
```

```text
相对 main 变更 2 个文件
  RUN  unit  pnpm test
  POST_MERGE login-e2e  确认测试环境已部署合入后的主分支，再运行 pnpm e2e --grep login，报告写明提交号
```

`unit` 是项目已有的 `gate` 检查。
`POST_MERGE` 表示这项检查在合并后才要求登记，不会在 `verify` 里执行，也不阻塞合并。
`harness verify`、`harness review` 照常运行：`verify` 的结果里同样列出 `POST_MERGE login-e2e`，`review` 只逐条核对合并前的清单内容，不评判 `## 合并后验收` 章节。
`harness status --branch feature/login` 里这项显示为 `[-] evidence:postMerge`，并提示“不阻塞本次交付”。

合并前提前登记会被拒绝，因为证据要绑定合入后的主分支提交：

```text
外部证据登记失败: 检查 login-e2e 属于合并后验收，必须在分支合入 main 后执行并登记；远程交付请先等平台合入并运行 harness sync
```

**3. 合并：交付完成，但任务还没有完成**

```bash
harness merge --branch feature/login
```

合并前，harness 为这项检查写下一条义务记录，键是检查 ID 加分支顶端。
`merge` 在输出末尾列出待办：

```text
合并后验收待完成:
  待验收 login-e2e（分支 feature/login）：确认测试环境已部署合入后的主分支，再运行 pnpm e2e --grep login，报告写明提交号
    登记: harness attest --branch feature/login --check login-e2e --command "<实际命令>" --report <报告>
```

之后 `harness status --branch feature/login` 显示如下，退出码为 1：

```text
  [ok] branch: 该分支已经包含在主分支中
  [FAIL] post-merge: 合并后验收待完成：login-e2e（确认测试环境已部署合入后的主分支，再运行 pnpm e2e --grep login，报告写明提交号）

已合入主分支；合并后验收待完成：login-e2e
```

这里的 `FAIL` 只表示还没有登记，不表示 e2e 失败。
`harness status --post-merge` 列出全仓库到期而未登记的义务，不依赖分支还在不在，跨会话、换客户端都能查。
会话在这个状态下收尾时，收尾检查会拦下，并给出 `howToVerify` 与填好分支名、检查 ID 的 `harness attest` 命令。
收尾检查只认本会话推进过的分支：换了新会话，不会被拦，要靠 `status --post-merge` 查。

登记时 harness 会记下这项检查当时覆盖文件的内容摘要。
之后主分支又改到同一批文件（`when` 范围内）时，`status` 与 `status --post-merge` 会多一行 `post-merge:stale` 提示“可按需重跑”。
这条提示只帮人判断这次验收是否还代表当前代码：它不重开义务、不拦截交付、不改变退出码，`verify` 与 `merge` 也不会因此多跑一轮。
要重跑就在主 Worktree 按 `howToVerify` 再执行一次并重新 `attest`，不重跑也不影响已完成的判定。

**4. 在主 Worktree 执行并登记**

harness 不部署，也不核对测试环境部署的是哪个提交。
环境没更新就跑 e2e 会得到假通过，所以 `howToVerify` 要求先确认部署版本，报告里写明提交号与环境地址。
报告里不要放账号、令牌等凭据，摘要会发往评审端点。

```bash
cd <主 Worktree>
pnpm e2e --grep login > /tmp/e2e-login.md 2>&1 \
  && harness attest --branch feature/login --check login-e2e \
       --command "pnpm e2e --grep login" \
       --report /tmp/e2e-login.md
```

用 `&&` 连接，e2e 失败时不会登记。
不要写成 `pnpm e2e ... | tee`：管道的退出码取最后一个命令，`tee` 会吞掉 e2e 的失败。

```text
已登记 feature/login 的 post-merge 外部证据 login-e2e（检查范围 a809357dc3ae，报告 183673f4d6e2），关闭 1 条合并后验收义务
```

再看 `harness status --branch feature/login`：

```text
  [ok] branch: 该分支已经包含在主分支中
  [ok] post-merge: 合并后验收已登记：login-e2e

交付与合并后验收均完成
```

- `attest` 只登记已经成功的验证，没有“登记失败”这个状态：没通过就不要登记，任务保持待完成。
- `attest` 是自述证据：harness 只保存命令文本和报告哈希，不核对命令是否真的跑过、跑在哪个版本上。
- 被测提交默认是登记时的主分支。
  测试之后、登记之前又有别的任务合入时，用 `--at <提交>` 指定实际被测的那个提交，它必须是当前主分支的祖先，只有它包含的义务会被关闭。
- 报告末尾最多 80 行、6000 字符会作为摘要保存，常见凭据写法会被遮盖，但登记前仍要确认已脱敏。
  PR/MR 描述不写原始命令。

**远程交付**

把第 3 步的 `merge` 换成 `harness submit --branch feature/login`，义务在 `submit` 时写下。
平台合入后运行 `harness sync`，`sync` 的输出列出待办，再按第 4 步登记。
`sync` 之前登记同样会被拒绝。
PR/MR 描述里这项显示为 `合并后验收 login-e2e: <howToVerify>（平台合入并 sync 后完成）`，只写检查 ID 与验收方式，不写 `attest` 登记的实际命令。

平台用 squash 或 rebase 合入时，原提交不在主分支历史里，harness 按内容识别，义务照常到期，识别规则见“远程交付：提交、同步与本地模式的区别”。
合入之后主分支又改了同一处时识别不出，需要对照 PR/MR 自行确认并登记。

**检查失败时**

e2e 失败说明合入的代码有问题，不要登记，任务保持待完成。
主分支此刻已经带着这个问题，harness 不会自动回滚，由人决定下一步：

- 前向修复：新建修复分支（例如 `fix/login-gateway`），走完 verify、review 与合入。
- 回退：由人决定是否回退这次合入，Agent 需要先用 `harness escalate open` 上报，写明现象与选项。

同一问题连续三轮没有解决时，按 `core.md` 的规则停下上报，不要无限修复。
每一轮修复的合入都需要你事先授权。

前向修复合入、e2e 通过后，只需要登记一次：

```bash
pnpm e2e --grep login > /tmp/e2e-login.md 2>&1 \
  && harness attest --branch fix/login-gateway --check login-e2e \
       --command "pnpm e2e --grep login" --report /tmp/e2e-login.md
```

关闭规则是：同一检查下，分支顶端已包含在被测提交里的全部义务一并关闭。
这次测试跑在同时包含 `feature/login` 与 `fix/login-gateway` 的主分支上，所以两个分支的义务都被关闭，不需要对原分支再登记。
修复分支只要改到该检查的 `when` 范围，合入后就同样产生这项义务，登记时一并关闭。

### 评审结论

- 主分支 `.harness/config.json` 中的 `merge.requireReview: false` 关闭独立评审门禁；缺少评审和已有拒绝均不阻止 `merge` 或 `submit`，仍可主动运行 `harness review`。
  验证证据由 `merge.requireEvidence` 独立控制；该开关启用时，正式评审前必须有通过的验证及必需证据。
- 有 `high` 或 `critical` 级别的发现时拒绝，阻断级别可以用 `review.blockSeverities` 调整。
  需求符合度也可能导致拒绝，具体见评审结果的 `rejectionReasons`。
- 发现按可达性定级：场景要说明触发路径，并在当前代码与数据约束下确实可达；只能靠假设数据状态、调用顺序或外部配置才成立的最多标 `medium` 并写明缺失的证据，“若存在”这类推测不算具体场景。
  单次评审、分批局部评审与全局集成评审使用同一要求。
- `high` 或 `critical` 被拒绝后，实现方核对代码与数据约束、确认评审描述的场景不可达时，可以写一份申辩交下一轮评审复核，而不是由评审者在只读材料里自行推断。
  申辩是 JSON 文件：`{"rebuttals":[{"findingKey":"f-…","reason":"…","evidence":"…","references":["src/a.js"]}]}`，按 `harness review` 输出里阻断发现的“编号”（findingKey）逐条对应上一轮仍开放的发现；`references` 可选，只能引用任务分支内已提交的相对路径，harness 会从任务分支原样读取，绝对路径、`..` 与密钥类文件会被拒绝。
  用 `harness review --branch <分支> --fresh --rebuttal <申辩文件>` 提交；申辩以“实现方撰写、未经验证”的标注与上一轮原发现并排进入提示词，评审者据此决定维持还是剔除。
  复核后不再报告的发现标为 `rebuttal_accepted`，不进入待复核清单；维持的发现保留原编号与轮次，可在 `rebuttalNote` 里写明申辩为什么不成立；重评里新冒出的同级问题仍会让评审拒绝，并标 `rebuttal_scope_mismatch`。
  申辩只针对上一轮阻断发现，没有上一轮拒绝、编号对不上、引用文件不存在或结构不合法时，在不调用评审者的情况下以 `rebuttal_*` 预检错误拒绝。
  同一提交已有记录且已复核同一份申辩时直接复用；附了不同申辩却不加 `--fresh` 时以 `rebuttal_not_reviewed` 拒绝；探索性评审不能附申辩。
  带申辩的复核与其他正式评审一样计为连续拒绝轮次。
- 同一提交已有可复用的正式评审记录时直接复用，不重复调用评审者；未达到正数轮次上限时可用 `--fresh` 复核上一次结论。
- 同一任务分支上一轮通过且已合入主分支后，再提交时默认按增量评审：只评这之后新增的提交，diff、提交说明与文件统计都从那次通过的提交算起，并在材料里继承它的需求符合度与工程质量结论。
  验收清单没有变化时，已合入部分实现的需求由既有结论覆盖，评审不会因为看不到那部分实现而判为 `unknown`；清单有变化时按变化后的条目核对。
  只继承签名有效、完整覆盖且没有阻断发现的通过记录，拒绝记录、探索性评审与改写掉的历史都不参与；`--fresh` 强制全量重评。
  评审记录里的 `incremental` 写明继承基线与当时的结论。
- 证据摘要会写明验证跑在哪个提交上、完成时间与本次评审的提交是否一致，评审据此核对“分支级 verify”这类验收条目。
- `review.consecutiveRejects` 设置最大连续正式拒绝轮次（默认 `6`）。
  一次完成的正式拒绝计一轮，包括同一提交的 `--fresh` 重评；缓存复用、探索性评审和没有完成的评审不计，正式评审通过后清零。
  设为 `0` 表示不设置拒绝上限，评审门禁持续生效，拒绝会继续阻塞交付，直到评审通过或关闭 `merge.requireReview`。
  设为负数、非整数或其他无效值时回退默认值并在 `status` 里注明。
- 达到正数上限的正式结果仍为 `reject`，不再为评审继续修复、重评或请用户决定。
  再次执行正式评审会返回 `review_limit_reached`，不启动评审者。
  验证、风险确认、实施授权等其他门禁仍然生效，满足后直接 `merge` 或 `submit`。
  `status --json` 的 `reviewRejects` 显示正式评审连续被拒的轮次。
  达到上限时，`reviewLimit` 同时记录上限、最近一次评审和当前交付的提交；同一任务后续提交尚未评审时会明确提示，不把新提交标记为通过。
  Agent 在收尾汇报中说明评审没有通过、拒绝轮次、原因与主要发现，供用户决定是否另开任务。
- diff 上限默认 300000 字符，由主分支的 `review.maxDiffChars` 决定；不超过上限时仍用原来的单次评审（必要时将整文件删除只列路径和行数）。
- 超出上限且删除折叠仍放不下时，自动在**同一个任务分支**执行多批独立评审：使用未经截断的原始 diff，按文件优先、超大文件按行边界分段；每批 diff 不超过上限的 72%，每段的源字符区间必须机械验证无重叠、无遗漏。
- 各批之间互不依赖，按下 `review.chunkConcurrency`（默认 4，上限 8）并发启动评审进程；某一批失败后不再启动新批次，待在跑的批次结束后报出编号最小的那个失败，不写评审记录。并发只压缩等待时间，不改变结论、记录字段与覆盖率判定。
- 所有分批完成后，执行一次全局集成与验收评审：提供完整文件清单、结构性摘录、各批问题及工程说明和原有验证证据，重点检查跨模块接口、权限、数据一致性和端到端行为。结构性摘录不是完整代码，评审者不得据此推断未展示的实现不存在。
- 只有各批和全局评审都有效结束且覆盖率为 100% 才算完整的一轮，任一批执行失败、证据不全或超预算都不计入轮次。
  完整记录有阻断发现时仍为拒绝，只有达到上限才不再阻断交付；不能截断 diff 当作完整评审。
- 单个原始行仍超过可用分批预算时会明确拒绝（例如严重压缩或异常生成的文本），需要调整生成内容，或经人确认在主分支审慎增加上限；本功能不更改实施授权和交付模式。
- 评审还会拿到合并基线之后的提交说明（不含合并提交）和每个文件的增删行数；提交说明标明是实现方自述，只用来理解意图，说法与 diff 不符时评审会报出来。
- 评审进程失败时报出真实原因：设了预算上限而花费超出时说明已花多少，并建议拆小分支或调高预算；其他失败同时列出评审进程的 stdout 与 stderr。
  `claude` 在 stderr 打印的认证来源警告（例如 `claude.ai connectors are disabled ...`）只是提示，不是失败原因。

### 提交信息

提交信息规范只在 `.harness/policy.json` 的 `commit-message` 规则里定义一处，判定也只有一份实现。
同一个判定用在四个位置，结论一致：

| 位置 | 什么时候 | 不合规时 |
| --- | --- | --- |
| `commit-msg` 钩子 | 每次提交（所有客户端与手工提交） | 当场拒绝提交，不产生提交 |
| `harness verify --branch`、`harness review --branch` 的前置检查 | 验证、评审开始之前 | 以 `bad_commit_message` 拒绝，不跑检查、不调用评审者、不写记录 |
| `harness status` | 只读检查 | 列一项 `commit-message` 并标 `FAIL`，与合并同码 |
| `harness merge`、`harness submit` | 交付之前 | 以 `bad_commit_message` 拒绝 |

钩子可以被 `--no-verify` 绕过，也可能没装，所以交付前还会再判一次。

`init` 生成的规则：

```json
{
  "id": "commit-message",
  "kind": "commit-message",
  "lang": "any",
  "types": ["feat", "fix", "docs", "style", "refactor", "perf", "test", "build", "ci", "chore", "revert"],
  "header": { "maxLength": 72, "noTrailingPeriod": true },
  "body": { "required": true, "leadingBlank": true, "bullets": true },
  "forbidPatterns": ["^Co-Authored-By:", "^Co-authored-by:"],
  "example": "feat(login): 支持短信验证码登录\n\n- 新增验证码发送与校验接口\n- 登录页增加验证码输入",
  "reason": "提交信息必须符合项目提交规范",
  "fix": "按示例改写：标题是“类型(范围): 描述”，空一行后每行一个“- ”开头的要点；已经提交的用 git commit --amend 或变基改写"
}
```

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `pattern` | 无 | 整条提交信息的正则；结构化字段不够用时的兜底 |
| `types` | 空，不校验 | 允许的类型；非空时标题必须写成 `类型(范围): 描述` 或 `类型: 描述` |
| `lang` | `any` | `zh` 要求有汉字，`en` 要求没有汉字，`any` 不校验语言；检查范围由 `langScope` 决定 |
| `langScope` | `subject` | `subject` 只看描述，`all` 连正文一起看 |
| `allowLatinTerms` | `true` | `lang` 为 `zh` 时是否允许夹杂英文字母；设为 `false` 时按 `langScope` 的范围检查，`all` 时正文也不许出现 |
| `header.maxLength` | `72` | 标题的字符上限，按 Unicode 字符计，一个汉字算一个；`0` 表示不限 |
| `header.noTrailingPeriod` | `true` | 标题不得以句号或 `。` 结尾 |
| `header.pattern` | 无 | 只作用于标题的正则 |
| `body.required` | `false` | 是否要求有正文 |
| `body.leadingBlank` | `true` | 标题与正文之间是否要空一行 |
| `body.bullets` | `false` | 正文每行是否都要是 `- ` 开头的要点 |
| `body.pattern` | 无 | 只作用于正文的正则 |
| `body.maxLineLength` | `0` | 正文每行上限，`0` 表示不限；含网址的行不计 |
| `forbidPatterns` | `Co-Authored-By` 行 | 任何提交里都不允许出现的内容，不区分大小写；写 `[]` 表示不禁止 |
| `ignore` | `^Revert "` | 标题匹配时豁免格式要求，禁用内容仍然生效 |
| `ignoreAuthors` | 空 | 作者（`姓名 <邮箱>`）匹配时豁免格式要求，留给机器人提交 |
| `example` | 无 | 被拒时一并展示的示例 |
| `reason`、`fix` | 必填 | 被拒时展示的原因与正确做法 |

字段名拼错、`true`/`false` 写成字符串这类错误一律报错，不按默认值悄悄放宽或收紧。
只写 `pattern` 的旧规则在主分支上早就带着其他字段时照旧可用，`harness doctor` 会指出这些字段不起作用；改动这条规则的分支才按同样的标准检查字段名。

语言只看描述：类型前缀天然是英文，`feat(login): 支持短信验证码登录` 不会被判成混合语言。
反引号里的代码、路径与命令不参与语言判定。
合并提交不检查，对合并提交 `--amend` 也一样；`fixup!`、`squash!` 会随分支原样进入主分支，照常检查。

几个常见的项目约定：

```jsonc
{ "lang": "zh" }                                  // 中文为主，描述里必须有汉字，允许夹杂英文术语
{ "lang": "zh", "allowLatinTerms": false }        // 描述里不许出现英文字母
{ "lang": "en" }                                  // 纯英文，描述里不许有汉字
{ "lang": "en", "langScope": "all" }              // 标题与正文都用英文
{ "types": [] }                                   // 不要求 Conventional Commits 的类型前缀
```

规则属于门禁配置，在任务分支改完经人确认后合入主分支才生效。
规则写错（字段取值或类型不对、字段名不认识、正则无效，或与 `config.json` 的旧字段并存）的分支进不了主分支：`verify`、`review` 以 `branch_commit_rule_invalid` 拒绝，`status` 列出 `commit-rule` 一项，合并按合并结果再查一次，都在要求人工确认之前。
主分支上的规则已经不能用时（例如绕过门禁写进去的），钩子会拒绝所有提交，合并也会报错，`harness doctor` 的 `project:commit-message` 一项会指出问题，需要由人修正主分支。

被拒时在任务分支改写提交信息，再重新 verify、review：

```bash
git commit --amend                      # 只改顶端一个提交
git rebase -i <主分支>                  # 改前面几个，编辑器里把要改的提交标成 reword
```

`harness status` 会列出具体是哪个提交的哪一条不符合，不用自己翻。

旧写法：0.11.0 之前，规范分在 `policy.json` 的 `pattern` 与 `config.json` 的 `merge.commitMessagePattern`、`merge.forbidMessagePatterns` 两处，钩子看前者、合并看后者。
旧写法继续有效，判定取两处的并集：交付结果与以前一致，只是拒绝提前到提交当场。
在 `commit-message` 规则里写了任一结构化字段之后，`config.json` 的旧字段就与它冲突，会直接报错，要一并删掉；`harness doctor` 会提示还在用旧写法的项目。

### 被拦截时

在已授权的任务中，Agent 应主动解释拦截原因并按规则处理常规改道和重跑，不需要用户再发一条调度指令。
用户只处理确实需要授权、业务判断或亲自执行的步骤；如果想了解原因，直接问“刚才为什么被拦住了？”即可。
拦截信息包含原因、对象、正确做法和规则 id，例如：

```text
[harness] 已拦截: stash 栈在所有 Worktree 间共享，静默 pop 会丢别人的未提交改动
对象: git stash
正确做法: 用临时 WIP 提交暂存: git add <具体文件> && git commit -m 'chore(wip): 暂存当前改动' -m '- 临时保存，交付前用 git commit --amend 或变基整理成符合项目规范的提交'
规则: git-stash
```

Agent 按“正确做法”改道即可，实时拦截每次都会记进账本。
`harness rules` 列出当前生效的全部规则，末尾列出配置问题（未知的 `kind`、不认识的字段、无法编译的正则、写错的 `when`），有这类问题时退出码为 1；`harness check --kind shell --command "<命令>"` 可以手工判定一次调用。
`check` 与实时拦截走同一条判定：不给 `--on-main` / `--linked-worktree` / `--ignored` 时按当前目录的真实分支、Worktree 与方案状态判定，命令的写入目标与解释器行内脚本也一并检查。
确实不需要某条预设规则时，把它的 id 写进 `policy.json` 的 `disabled`；这属于门禁改动，合并前由人确认。

### 门禁改动与人工确认

以下文件属于门禁，改动它们的分支合并前要由人确认：

- `.harness/config.json`、`VERSION`、`policy.json`、`verify.json`、`golden/**`、`managed-files.json`、`rules/**`、`bin/**`。
- `.agents/hooks.json`、`.claude/settings.json`、`.codex/hooks.json`、`.githooks/**`、`.husky/**`（包括子目录里的 `.husky/`）、配置的 `git.hooksDir`。
- `governance.gatePaths` 里追加的路径。

配置、规则与用例，Agent 可以直接改。
入口与钩子（`.harness/bin/`、客户端配置、钩子目录）Agent 不能手改，只能在任务分支运行 `harness install`、`init` 或 `upgrade` 重新生成。

Agent 运行 `harness confirm --branch <分支>` 并展示只读摘要：涉及哪些门禁文件、生效规则的增删与改动（包括只改 `disabled` 关掉某条预设规则）、检查项的增删。
人确认无误后，在自己的终端运行 `harness confirm --branch <分支> --yes`，可以加 `--note <说明>`。
对话里的“同意”不能替代这条人工命令。
确认只在账本里记下这一次确认，不会合并，主分支上也不会出现新提交；告诉 Agent 已确认后，由它按交付方式继续：本地交付完成已获授权的本地合并，远程交付提交 PR/MR。
确认绑定门禁内容摘要：门禁文件内容、交付设置与风险/方案配置任一变化才需要重新确认；分支只改业务代码或验收清单、主分支在无关目录前进，都继续复用已有确认。
命中的敏感路径另有一份风险确认，绑定这些路径在合并结果里的内容。

### 交付方式：本地与远程

`.harness/config.json` 的 `delivery` 决定门禁通过后怎么交付到主分支。
两种方式只能选一种，同一时间只按其中一种交付，配置一律从本地主分支读取：

```json
"delivery": { "mode": "local", "remote": "origin", "provider": null }
```

- `mode` 默认 `local`：`harness merge` 合入本地主分支，就是上面“一次任务”的流程。
  `init` 会写入 `"delivery": { "mode": "local" }`；没有这一段的项目，包括升级上来的老项目，同样按本地交付处理。
  这时 `harness submit` 以 `delivery_local` 拒绝。
- `mode` 取 `remote` 时 `provider` 必填：`github` 用本机的 `gh`，`gitlab` 用本机的 `glab`。
  主分支在平台上，合并走 PR/MR 与平台的保护规则。
  这时 `harness merge` 以 `delivery_remote` 拒绝，改用 `harness submit`。
- `remote` 是远程名，默认 `origin`，`submit` 与 `sync` 都用它。
- `push` 只属于本地交付，默认 `false`：改为 `true` 后，`harness merge` 在合入本地主分支、执行完合并后命令之后，把核对过的那个提交普通推送到 `remote` 的主分支。
  不强推，不带标签（即使配置了 `push.followTags`），按提交号推送，合并后主分支再动也不影响推上去的内容。
  远程交付下写 `push` 是配置错误，由 `submit` 与 `sync` 负责远程写入。
  主分支受保护、只接受 PR/MR 的仓库不要开启，改用远程交付。
- `harness sync` 只把本地主分支快进到远程主分支，两种方式下都能用。
- 本地主分支仍是唯一的信任根，配置一律从它读。
  远程模式下本地主分支只由 `sync` 快进。

交付设置的实际变化都要人工确认，不受 `governance.confirmOnGateChange` 影响：它决定 Agent 能对远程做什么。
只把缺省值写成显式的 `local` 不算变化。
确认摘要里单独列一行“交付设置”，写明改前改后与由此授予的权限。
开启 `push` 时，确认记录必须写明授予了推送：旧版本签发的确认没有这一项，需要按新摘要重新确认。

开启 `push` 之后的合并按下面的规则执行：

- 推送依据合并前主分支上的交付设置。开启 `push` 的那次合并读到的还是关闭状态，不推送；合并结果里关闭 `push`、换远程的合并同样不推送。首次接入不推送。
- 合并前先取得远程主分支。远程有本地没有的提交时以 `not_fast_forward` 拒绝，本地主分支保持原样。
  本地只是落后于远程时，先运行 `harness sync` 快进，再重新 merge。
  本地同时有远程没有的提交（已分叉）时，`harness sync` 只会快进、同样拒绝，提示改为列出由人处理的步骤，见下面“推送失败”一条。
- 合并后命令失败时不推送（`post_merge_failed`）。
- 合并后主分支已不是核对过的提交时不推送（`push_skipped`）。
- 推送失败不回滚本地合并，以 `push_rejected` 或 `push_failed` 退出，退出码 3；提示会说明远程主分支是“没有变化”“已经移动”还是“无法确认”，由人处理。
  合并过程中（包括合并后命令执行期间）远程被别人推进时，推送被拒，本地主分支带着远程没有的合并提交，与远程分叉。
  这时 `harness sync` 不能快进，提示列出人工步骤：先用 `git log <远程>/<主分支>..<主分支>` 看本地多出的提交，留底分支，再由人用 `HARNESS_MAIN_BYPASS=1 git reset --hard <远程>/<主分支>` 把本地对齐远程，最后把那些任务分支逐个重新 `harness merge`，它们会基于新主分支重新验证。
  对齐远程会丢弃本地多出的合并提交，需要人明确授权；已合并的任务分支还在，工作不会丢。
  账本记录 `merge.pushed`、`merge.push_failed` 或 `merge.push_skipped`。
- 预检用读取地址取得远程，推送用写入地址；配置了不同的 `pushurl` 时，预检只能尽力判断，推送仍可能被拒。
- 本地合并加自动推送适合一个人使用，包括在多台机器之间切换：换机后第一次合并前，预检会发现远程更新，先 `harness sync` 即可。
  多人并发推进同一个主分支，或主分支受保护、只接受 PR/MR 时，合并与推送之间无法排除别人的推送，请改用远程交付。

已经接入、正在用本地交付的项目改用远程交付：

1. 由人在本机安装并登录 `gh` 或 `glab`。
   本地主分支有未推送的提交时先由人推送，让本地主分支与远程主分支一致，否则 `submit` 以 `base_stale` 拒绝。
2. Agent 在任务分支把 `delivery` 改为 `{ "mode": "remote", "remote": "origin", "provider": "github" }`，验证、评审后展示确认摘要，由人确认。
3. Agent 运行 `harness submit --branch <任务分支>`，把这个改动本身作为 PR/MR 提交。
   主分支还是本地交付时，改了 `delivery.mode` 为 `remote` 的分支经人工确认后才可以 `submit`：门禁核对仍按主分支的配置，`remote` 与 `provider` 取分支提议的值。
   不能先用 `merge` 合入这个开关，远程主分支通常只接受 PR/MR 合并，先本地合并会推不上去，本地主分支会和远程分叉。
4. 人在平台上合并后，Agent 运行 `harness sync` 导入，此后 `merge` 被拒绝，改走 `submit`。

改回本地交付不需要特殊处理：把 `mode` 改回 `local` 的分支在远程交付下照常 `submit`，平台合入后 `sync` 导入并确认，此后恢复 `merge`。
首次接入时就想用远程交付，见“首次接入”里的“接入时就用 PR/MR”。

### 远程交付：提交、同步与本地模式的区别

`harness submit --branch <任务分支>` 依次做这些事：

1. 校验源是本地任务分支，主分支、远程跟踪引用、提交号都以 `invalid_source` 拒绝。
2. 预检平台命令在 PATH 里，没装时在推送之前以 `platform_missing` 拒绝，给出由人安装并登录的命令。
3. 取得远程主分支，要求本地主分支等于它，否则以 `base_stale` 拒绝。
   本地主分支可快进时先运行 `sync`。
   有额外提交或已分叉时先核对来源。
4. 按与 `merge` 相同的代码核对提交信息、门禁改动确认、实施授权、验收清单、验证证据、独立评审与 `review_stale`。
5. 把核对过的那个提交普通推送到远程同名分支，不按分支名推，不强推；核对后分支顶端移动时以 `branch_moved` 拒绝。
6. 创建或更新指向主分支的 PR/MR，描述里 harness 只维护 `<!-- harness:submit:start -->` 与 `<!-- harness:submit:end -->` 之间的区块，标题只在创建时确定。
7. 只有平台返回的 PR/MR 源提交、目标分支和门禁区块，以及 Git 回读的任务提交和主分支基线都一致时，才签发 PR/MR 已就绪的记录。
   任务分支、提交和交付目标共同标识一份提交记录。
   提交时间保存在本机记录里。
   Git 推送报错后先回读，远端已收到核对过的提交时，从 PR/MR 步骤接续。
   明确是临时故障且远端任务分支与主分支均未变化时，至多自动补推一次。
   创建或更新 PR/MR 发生明确临时故障时，回读平台和远端引用，至多再执行一次请求写入。
   已有请求包含同一份门禁结果时，直接登记就绪。
   已经记录的 PR/MR 消失或远端分支移动时，交给人核对。
   同一仓库的交付写入阶段与 `merge`、`sync` 共用锁。

对外保证是：某个时刻，这个提交相对目标主分支通过了本机门禁。
不保证平台最终合入的内容，也不保证此后别人推到这个分支的提交。

`harness sync` 把本地主分支快进到远程主分支：

- 本地主分支有远程没有的提交时以 `not_fast_forward` 拒绝，不改写历史。
- 远程带来门禁改动、交付设置有变化或处于首次接入时，要求有绑定目标提交门禁内容摘要的人工确认，命令是 `harness confirm --branch <远程>/<主分支>`；判定按同步前的配置，目标提交关掉 `confirmOnGateChange` 也不例外。
- 目标提交锁定的 harness 版本本机没装时，在更新之前以 `version_missing` 拒绝，给出由人执行的 `install --version`。
  `.harness/VERSION` 与入口 shim 锁定的版本不一致时以 `version_mismatch` 拒绝；`.harness/VERSION` 本身也是门禁文件，改它要人确认。
- 配置与基线取自同一个本地主分支提交：读配置之后主分支被别的合并推进时以 `main_moved` 拒绝，不按旧配置判断新基线；锁被另一个交付命令占用时在 `merge.lockWaitSeconds` 内等待。
- 与 `merge` 共用合并锁、主 Worktree 就绪检查、令牌写入、文件同步与回退；更新后刷新本机安装并执行 `merge.postMergeCommand`，失败时退出码为 3，并说明主分支已经更新。
- 按实际同步的远程 tree 检查主 Worktree 中的未跟踪和忽略文件；有覆盖风险时拒绝更新，没有冲突则在检出时原样保留。
- 普通代码改动按“信任平台主分支”导入，不在本机重新验证和评审。
- 本地交付下同样可用，替代由人用绕过开关手动快进的做法。

平台用 squash 或 rebase 合入时，任务分支的原提交不在主分支历史里，只看祖先关系会一直显示“待合入”，还会误报 `review_stale`。
`status`、合并后验收义务与 `attest` 因此在祖先关系之外再看内容：满足下面全部条件时，把任务分支顶端合入主分支是空操作（`git merge-tree --write-tree` 的结果树等于主分支的树），就按已合入处理。

- 这个分支的当前顶端曾有“PR/MR 已就绪”的签名记录。
  没提交过的分支即使内容与主分支巧合一致也不算。
  `submit` 之后分支又追加了提交时同样不识别。
- 祖先关系不成立。merge commit 与快进合并仍按原来的方式判断，本地交付不受影响。

`sync` 在输出里列出按内容识别出的分支。
合入之后主分支又改了同一处时合并会冲突，识别不出，保持“待合入”，需要对照 PR/MR 自行确认；harness 不查询平台上的 PR/MR 状态，`status` 保持纯本地、只读。
squash 之后又被回退的改动同样不会识别。

### 与远端同步（旧做法）

harness 只管本地主分支，推送与拉取不经过它（远程交付下的 `submit` 与 `sync` 是唯一例外，行为见上一节）。
可以对 Agent 说“我想把远端主分支的更新同步到本地”。
Agent 应检查差异并说明同步方式和影响，在项目授权范围内处理，最后汇报结果。
远程写入仍须按项目规则单独取得授权，不能把请求本地接入或本地合并理解为允许推送。

- 推送：Agent 推送主分支会被拦截，由人推送；Agent 可以推送任务分支，但不能强推。
  本地交付配置了 `delivery.push` 时例外：`harness merge` 自己推送它核对过的主分支提交，见“交付方式”。
- 拉取：本地主分支受保护，在主分支上 `git pull` 会被 `reference-transaction` 拒绝。
  快进拉取被拒时 Git 可能已经修改主 Worktree 的索引和文件。
  不要直接重置工作区；先核对索引和文件，确认需要恢复的内容和已有的本机改动，再由人处理。

同步远端主分支优先用 `harness sync`（见上一节）：它快进、核对门禁改动、刷新本机安装并执行合并后命令。
下面两种做法保留给没有接入 `delivery` 的场景或需要人工判断的情况。

做法一是把远端主分支当作任务分支，走一遍本机门禁：

```bash
git fetch origin
harness verify --branch origin/main
harness review --branch origin/main
harness merge  --branch origin/main   # 远端改了门禁文件时，先由人 confirm
```

本地主分支有未推送的提交时，这样会生成一个三方合并提交。
远端的提交同样要符合本地的提交规范，diff 也受评审上限约束，一次同步大量提交时不适用。

做法二是由人决定直接信任远端，在自己的终端快进：

```bash
git fetch origin
HARNESS_MAIN_BYPASS=1 git merge --ff-only origin/main
```

它跳过证据、评审与确认，只能快进。
`HARNESS_MAIN_BYPASS` 是绕过开关，Agent 设置它会被拦截。
用这种方式拿到的改动里有入口或钩子变化时（例如远端升级了 harness），再运行一次 `node ~/github/harness/bin/harness.mjs install --local`。

### 例外上报

遇到需要人拍板的情况（需求有歧义、必要验证经最小诊断仍不可行、在交付设置授权范围之外推送、创建或更新远程 MR、部署或生产操作、非独立评审的同一个问题连续三轮没有解决），Agent 用上报把决定交给人。
入口失败与可选检查未执行不自动触发上报；先按“验证入口受阻时”确认仍缺的必要证据：

```bash
harness escalate open --file esc.json      # 不带 --file 时从标准输入读
harness escalate list --status open
harness escalate answer --id esc-1a2b3c4d --choice b --note "按方案 b 处理"
harness escalate resume --id esc-1a2b3c4d  # 续跑前读取人的决定
# 技术阻塞已经消除时，保留原始上报并记录解除证据
harness escalate resolve --id esc-1a2b3c4d --reason "定向浏览器验收已通过" --evidence "output/ui/report.md"
```

`esc.json` 必须包含 `situation`、`attempted`、`blocker`、`defaultAction` 和至少两个 `options`（每个有 `id` 与 `summary`），可选 `trigger`、`resumeHint`、`context`。
`defaultAction` 必须是某个选项的 `id`。
阻塞的是某个任务分支时，`context.branch` 填这个分支名；未填写时，`open` 使用当前分支。
可信绑定由命令读取的本地实际提交 SHA 和成功读取的到期未关闭验收义务 key 快照共同组成，空义务集合也必须来自成功读取。
输入的 `head`、`obligations`、`bindingStatus` 和 `bindingProblem` 都不能代替命令核对的绑定结果。
收尾检查只接受分支、可信提交 SHA 和当前待验收义务快照一致、尚未技术解除的上报；有新提交或义务集合变化后，旧上报不再适用。

合法的计划中分支、仅有远端引用的分支、已删除且没有可信待验收绑定的分支，仍可保存通用上报。
义务读取失败或其他原因导致无法取得可信绑定时，也保留上报事实，但将 `context.bindingStatus` 标为 `unbound`，并在 `context.bindingProblem` 保存脱敏后的诊断。
这类记录不填可信 `head` 或义务快照，不能作为 Stop 放行依据；读取或本地分支恢复后，按当前阻塞重新执行 `escalate open`，原记录保留。
没有 HEAD 的旧记录同样不凭创建时间与提交时间推测放行。
上报保存成功只代表阻塞已留档，不证明验证、评审、授权或交付已经完成。

`answer` 用于记录人的决定，不是技术恢复命令。
没有用户决定时，不得把找到定向入口、安装依赖或验证通过写成“用户同意跳过验证”。
`resolve --id <编号> --reason <解除原因> --evidence <证据引用>` 用于记录技术阻塞已经消除，Agent 可执行；两个参数均须为非空字符串，`evidence` 接受单个可复核的命令结果、报告或记录引用。
命令只接受 `open` 状态的上报，保留原始现象、尝试与选项，记录另加解除原因、证据和时间，状态改为 `resolved`，不生成答复。
它不是人工答复，不替人选方案，不授予新权限，也不改变 gate、人工确认、验证、评审与交付要求。
命令只记录证据引用，不解析它或把相应验收标为通过；需要外部证据的检查仍须用 `attest` 登记。
解除后 `resume` 告知技术阻塞已消除，继续剩余义务，不把它解释为用户作出了某个 choice。

### 坑位记录

Agent 在本项目里反复踩同一个环境类的坑（构建命令、路径约定、工具版本差异、平台行为）会浪费时间和 token。
`.harness/pitfalls.md` 把这些坑和做法记下来，AGENTS.md 托管块只放一行引用，开始任务前 Agent 先读它，托管块本身不会因此变长。

```bash
harness pitfall add --signature "npm ci 报 EINTEGRITY" --symptom "安装依赖时校验失败" --fix "删除 node_modules 后重装"
harness pitfall list            # 列出全部
harness pitfall list --flagged  # 只列命中满 3 次、建议固化的
```

- 第一次遇到就记；`--signature` 是这个坑的稳定特征，忽略空白与大小写后相同就算同一个坑，再次记录只累加命中次数，不新增条目。
  再次记录时给出新的 `--symptom` 或 `--fix` 会替换旧的。
- 满 3 次的条目标记为建议固化：`harness status` 在 `pitfalls` 一行里点名，Agent 在交付汇报里告诉人。
  固化为检查或规则属于门禁改动，要走人工确认，所以 harness 不自动做，由人挑时间处理；固化后从文件里删掉对应条目即可。
- 只记本项目的环境事实，不记通用工程知识；现象不超过 100 个字符，做法不超过 160 个字符，signature 不超过 60 个字符，都是单行文本。
- 容量有上限：最多 40 条、整个文件不超过 8192 字节，每条只保留最近 5 次命中。
  中文内容一个字符占 3 个字节，所以实际先碰到字节上限，普通条目大约能放 15 条；这是有意限制每次任务要读的内容量。
  超出时淘汰最久未命中、命中最少的条目；已建议固化的条目不淘汰，剩下的条目全是它们时拒绝新增，提示先由人处理。
- 文件不在门禁文件之列，追加不触发人工确认，随任务分支提交并一起评审。
  启用了 `main-worktree` 预设（且没有关掉 `main-worktree-edit`）时，`pitfall add` 在主 Worktree 里拒绝执行并退出码 1，以免记录留在主 Worktree 而没有随任务提交。
  到任务 Worktree 里运行，记录随任务一起提交。
  没有启用时写当前所在的工作区，可以是主分支。
  `pitfall list` 只读，不受限制。
  并行分支各自记录会产生合并冲突：保留双方的条目与命中记录即可；文件里残留冲突标记时 `pitfall add` 拒绝写入，`conformance` 的 `context` 判据也会报出。
  两个分支分别新增了同一个坑时合并出两条同名条目，下一次 `pitfall add` 会把它们合成一条。
- 默认卸载保留这个文件，`uninstall --purge` 才连 `.harness/` 一起删。

### 收尾检查

Agent 做到一半、门禁没有拒绝也没有遇到阻塞，自己结束了回复，前面三层都拦不住：它们只管不合格的改动进不了主分支。
收尾检查补上这一环：Claude Code 与 Codex 的 `Stop` 钩子、DeepSeek Harness 插件的 `agent/turn-stopping`、Antigravity 的 `Stop` 钩子、通用客户端经桥接脚本接入的回合结束事件，在 Agent 每次结束回复前运行一次。

核对哪些分支：

- 实时拦截在每次工具调用时记下这个会话经手的任务分支：写文件落在哪个任务分支的 Worktree、在哪个任务分支上 `git commit`、运行了哪个分支的 `approve`、`verify`、`review`、`merge`、`submit`。
- 会话常停在主 Worktree、用 `cd` 去任务 Worktree 干活，所以按每次调用实际落在哪个分支记录，不按会话所在目录。
- `status`、`verify --plan`、`merge --dry-run`、读文件、引号里提到的命令都不算；别的会话经手的分支、没人动过的分支都不核对。

怎样判定：

| 分支现状 | 结果 |
| --- | --- |
| 已合入主分支（远程交付已提交 PR/MR 且记录对应分支顶端） | 放行 |
| 只写了方案目录与验收清单、还没有实施授权；或报 `plan_unapproved` | 放行：等用户同意实施 |
| 报 `plan_reconfirm`：已授权但材料改过 | 放行并提示用户在交付前确认；实施不冻结 |
| 只差人工确认门禁改动、首次接入确认，或主 Worktree 未就绪 | 放行：要人来做，汇报里说明 |
| 未解除的上报绑定该分支、可信提交 SHA 和当前待验收义务快照 | 放行：已经把决定交给人；有新提交、义务集合变化、已 `resolved` 或旧记录缺少 HEAD 时不适用 |
| 上报为 `unbound` | 不能凭此放行，仍按分支实际交付状态核对；恢复后重新 `escalate open` |
| 缺验证证据、验证未通过、缺评审、评审被拒、`review_stale`、`required` 下缺清单 | 拦下，提示下一条命令 |
| 门禁齐备但还没有 `merge` 或 `submit` | 拦下，提示交付命令；用户明确要求暂不合并时 Agent 上报后结束 |
| 分支没有新提交，但任务 Worktree 里有未提交的改动 | 拦下，提示提交后验证、评审 |

Claude Desktop 的 `wrap_up` 展示提问时，成功发送的提问通知会把当前会话尚未提示的待人工事项一并列出；收尾检查随后不再重复输出这些事项，也不会在后续放行或 `stalled` 通知里重复带上，之后新出现或内容变化的待人工事项仍照常提示。
拦下时 Agent 收到的信息列出每个分支还差什么和下一条命令，并说明轮次长短、耗时与上下文大小都不是停下的理由，每一轮要以工具调用推进。
下一步是 `verify` 或 `review` 时，信息还会说明：验收清单还有未实现的条目时，先继续实现并提交，实现完成后再验证。
为了不把会话困在循环里，同一状态（分支顶端、阻塞项与任务 Worktree 里未提交文件的内容都没变）最多拦截 `stop.idleBlocks` 次，缺省 3 次，拦满后放行，同时在账本记 `stop.unresolved`（含连续拦截次数）。
Claude Code 与 Codex 在第一次放行时会收到一条 `systemMessage`，写明分支、欠项、拦截次数与“发送继续即可恢复”；之后同一状态再结束不重复提示。
DeepSeek Harness 的插件只读取拦截结果，不显示这条提示。
Antigravity 的 `stop` 放行结果在 `reason` 里携带同样的提示，是否展示由客户端决定。
`harness status` 与 `harness merge` 会把这次“没有上报阻塞就结束”展示出来，分支再有新提交后不再提示。
分支状态或义务读取异常时，收尾检查按分支隔离错误，在账本记录包含分支与脱敏诊断的 `stop.error`，继续核对其他任务，不能让一个异常分支使其他任务一起免于检查。
异常诊断不证明该分支已交付，也不豁免验证、独立评审、人工确认或其他交付门禁。
收尾检查整体无法运行或本机没装锁定的版本时仍提示异常，避免让会话停不下来；恢复后须重新核对尚未完成的任务。

## 新成员或新机器

项目接入后，入口与客户端配置随仓库分发，门禁代码与 git 钩子留在各自的机器上。
工具调用可用时，对 Agent 说“我想在这台新电脑上继续开发这个项目”即可。
Agent 应检查项目锁定的版本，完成本机安装与诊断，并说明需要用户完成的客户端操作。
本机尚未安装锁定版本时，已启用的实时拦截可能拒绝所有 Agent 工具调用，不能承诺此时仍由 Agent 自动安装。
遇到这一情况，由人在项目目录的终端先完成下面的安装，再让 Agent 接续诊断：

```bash
cd <项目>
node ~/github/harness/bin/harness.mjs install --local
.harness/bin/harness doctor
```

`install --local` 读取项目锁定的版本：harness 仓库当前就是这个版本时直接安装，否则从对应的标签（例如 `v0.7.2`）导出那一版安装。
然后写入本机的 git 钩子和共用的 DeepSeek Harness 插件，不改动任何入库文件。
可以先加 `--dry-run` 预览钩子、Git 配置及需要准备的本机共享资源。
找不到标签时先运行 `git -C ~/github/harness fetch --tags`。

装好之前：

- Claude Code、Codex 与 Antigravity 的实时拦截拒绝一切调用，并提示上面这条命令：没有门禁的 Agent 不应该能动这个项目。
- 默认的 `.git/hooks` 和 `core.hooksPath` 设置都不随克隆分发，本机没有 git 层保护。
  钩子目录入库、且 `core.hooksPath` 已经指向它时（例如安装依赖时由 husky 设置），提交照常进行、只打印提示，写主分支一律被拒绝。

Codex 的钩子信任按路径记录，新机器上同样要在 Codex 里信任一次。
DeepSeek Harness 在新机器上注册一次本机插件，见“客户端那一侧”。

## 升级

对 Agent 说：

```text
请从 GitHub 获取 harness 最新版本：https://github.com/windvalley/harness

安装并升级当前项目，保留已有规则和配置，完成迁移检查、验证、评审与交付。需要我操作时，请提供具体步骤。
```

Agent 应直接从 GitHub 获取最新版本并安装到本机，不依赖本机已有仓库。
它应检查项目当前版本，阅读变更记录并说明影响，再按项目规则准备升级环境、验证和独立评审。
必要的人工确认后，由它按交付方式完成交付（本地合并，或提交 PR/MR 并在平台合入后同步），主动报告升级结果、待迁移配置和客户端操作。
任务分支及需要的 Worktree 由 Agent 准备，项目自有规则与配置的保留方式也由它核对。
下面以全新源码目录和新建任务 Worktree 为例列出命令参考：

```bash
harness_source="$(mktemp -d)/harness"
git clone --depth 1 https://github.com/windvalley/harness.git "$harness_source"
cd <项目>
git worktree add -b chore/harness-upgrade ../<项目>-upgrade main
cd ../<项目>-upgrade
node "$harness_source/bin/harness.mjs" upgrade --dry-run   # 先预览会改哪些文件，不写入
node "$harness_source/bin/harness.mjs" upgrade
git add -A
git commit -m "chore(harness): 升级到 <版本>" -m "- 更新入口锁定的版本与规则文档"
```

然后按日常任务的流程 verify、review、confirm、merge。
`upgrade` 安装新版本、改写入口锁定的版本、重新生成钩子与客户端配置，并按 `.harness/managed-files.json` 的 SHA-256 清单更新 `rules/` 与 `templates/`。
如果文件在上次托管写入后被修改，或者是符号链接、非普通文件，预览与正式升级都会列出冲突并停止，不能跟随符号链接写入目标。
旧项目还没有清单时，harness 用 `.harness/VERSION` 对应的已安装资源判断文件是否被本地修改；无法确定归属时同样按冲突停止。
先把项目自己的说明迁到 `AGENTS.md` 托管块之外；确认要用当前版本覆盖冲突文件时，由人在自己的终端明确运行 `upgrade --force`，Agent 不得自行使用。
这项“由人执行”目前只有流程规范约束，没有专门的 Agent 拦截规则，不能把它描述成机器保障，见[授权与执行矩阵](#授权与执行矩阵)。
`--force` 只覆盖托管规则、模板与清单，不改变配置文件的保留规则，也不会穿过符号链接父目录。
安装类命令对符号链接分两类处理：
目录级软链（例如 `.claude/`、`.codex/`、`.git/hooks`、`.harness/` 指向别处）一律拒绝，因为跟随即把门禁文件写到仓库之外；先删除或替换这个链接再运行。
文件级软链（`AGENTS.md`、`.gitignore`、客户端配置文件、`.harness/VERSION`、入口 shim）默认拒绝并提示；带上 `--force` 或 `--take-over` 时替换链接本身，把它变成普通文件，不跟随链接写入目标文件。
Docker、dotfiles 这类把配置文件放在仓库外再链接进来的项目，用显式接管参数完成接入；共享目录（版本库、证据密钥、DSH 插件）不受这条限制，它们的祖先本来就在用户自己的环境里。
`upgrade --dry-run` 列出会新增、更新或删除的目标，包含托管文件、版本标记、入口、`AGENTS.md` 托管块、黄金任务旧副本所在文件、Git 钩子、客户端配置和忽略规则。
`init`、`upgrade`、`install` 和 `install --local` 的预览与正式执行使用同一套安装计划，正式执行持有仓库安装锁后会重新核对输入。
预览不写项目、Git 元数据或本机共享安装目录；检查 Git 忽略规则或历史版本时可能使用私有临时目录，检查结束就清理。
用项目入口 `.harness/bin/harness upgrade` 运行时，执行的就是项目锁定的版本，只能把项目刷新到同一版本；预览与正式执行会明确说明这一点，本机装了更新的版本时给出 `HARNESS_VERSION=<新版本> .harness/bin/harness upgrade --dry-run`，否则提示用新版本的 harness 源码执行。
预览有冲突时退出码为 1；`upgrade` 只接受 `--dry-run` 与 `--force`，其他参数一律报错，不会被忽略。
`AGENTS.md` 里的托管块也会刷新，块外的内容保持不动。
`config.json`、`policy.json`、`verify.json` 保持不动，新版本带来的可选预设与配置要自己加，见 `CHANGELOG.md` 的升级说明。
`upgrade` 结束时列出这个项目还没配置的 `risk`、`testFirst`、`coverage`、`requiredPaths`、`worktree.autoClean`，以及本地交付下的 `delivery.push`，并标明前三项有 `observe` 模式、只记录不拦截，`requiredPaths` 配置后会直接拦截，`delivery.push` 授予推送主分支的权限；`worktree.autoClean` 授予交付后自动清理权限，默认 `false`。它只提示，不写这些文件。
远程交付的项目不列 `delivery.push`，它在那里是配置错误。
Agent 按升级规则把这段转述给你，并建议在升级任务里加上三项 `observe` 配置，`requiredPaths`、`delivery.push` 与 `worktree.autoClean` 由你决定。
内置黄金任务随版本自动更新，新版本新增或修改的内置用例升级后直接生效。
`golden/tasks.json` 里项目自己的用例不动；只有与当前内置用例完全相同的旧副本会被移除，免得盖住以后的内置更新。
与内置同 id 但内容不同的用例保留，`upgrade` 会列出它们：是自己改过的就留着，只是旧版本的拷贝就删掉。
项目自己的研发规范不要写在 `.harness/rules/` 里；升级会把它们识别为冲突，先迁移到 `AGENTS.md` 托管块之外再继续。
合并后 harness 用新入口刷新主 Worktree 的本机钩子，并列出客户端需要做的事。

其他成员拿到这次升级：

```bash
git -C ~/github/harness pull --tags
git fetch origin
HARNESS_MAIN_BYPASS=1 git merge --ff-only origin/main   # 由人在自己的终端执行
node ~/github/harness/bin/harness.mjs install --local   # 按新锁定的版本安装并刷新钩子
```

想让这次同步也走本机门禁（“与远端同步（旧做法）”的做法一），要先装好新版本：verify 里的 `harness-golden` 检查会用远端分支的入口运行，本机没有它锁定的版本时这项检查失败。
`node ~/github/harness/bin/harness.mjs version` 与 `git show origin/main:.harness/VERSION` 一致时，运行 `node ~/github/harness/bin/harness.mjs publish` 装好新版本，再按做法一合入。

### 恢复中断的项目安装

安装会先校验写入目标和客户端配置，再准备本机共享资源，最后写入项目文件、Git 钩子与 `core.hooksPath`。
项目写入失败时自动回滚，已准备的本机版本、证据密钥和 DeepSeek Harness 插件不随项目回滚。
如果进程被强杀或自动回滚未能完成，`doctor` 会报告 `<git-common-dir>/harness-install/state.json` 中的待恢复记录，后续项目安装也会停在预检，避免叠加改动。
保留该记录与同目录的私有备份，在原 Worktree、原分支与原提交上执行 `harness install --recover`；若项目入口不完整或仍锁定旧版本，用带恢复命令的新版源码入口。

```bash
node "$harness_source/bin/harness.mjs" install --recover
```

恢复只回退仍与本次安装写入结果一致的目标，不覆盖中断后再改过的文件或配置。
遇到冲突时会列出未恢复的项并保留原件与记录；先另存需要保留的人工改动，再将冲突项调整为安装前或本次安装写入的状态，才能重试恢复。
恢复完成后先运行 `doctor`，再决定是否重新安装。

`doctor` 用安装锁判断这次记录是“另一个安装正在进行”还是“上一次中断留下的”：前者报告 `install:in-progress` 并显示持有者的 pid，不要执行恢复；后者才报告 `install:recovery`。
进行中的安装还在写项目文件，此时 `install --dry-run` 会直接说明原因，不基于半写状态生成计划。

拿不准该用哪种恢复方式时，先只读预演一次：

```bash
node "$harness_source/bin/harness.mjs" install --recover --dry-run
```

它逐项列出每个目标是“回滚到安装前”“已经是安装前状态”还是“已被改动、会保留”，并给出严格模式会被挡住几项、有几份私有备份；不改项目文件、不改恢复记录、不取安装锁，另一个安装正在进行时也照样能看。
预演后按需要选择下面的默认恢复或 `--adopt`。

默认恢复要求回到原 Worktree、原分支和原提交。回不去时（原地提交过、改过分支名、Worktree 已删除，或恢复记录损坏）用下面两条通道之一：

```bash
node "$harness_source/bin/harness.mjs" install --recover --adopt     # 尽力回滚，能恢复的恢复
node "$harness_source/bin/harness.mjs" install --recover --abandon   # 不改项目文件，只归档记录与备份
```

`--adopt` 逐项比对：仍等于本次安装写入结果的恢复成安装前的内容，已经等于安装前的跳过，两者都不是的保留现状并列入「未恢复」清单。
`--abandon` 完全不碰项目文件，适用于原 Worktree 无法重建、记录损坏或本来就不需要回滚的情况。
两者结束时都会把 `state.json` 与 `originals-<id>/` 私有备份移进 `<git-common-dir>/harness-install.<时间戳>/`，安装随即可重新运行；归档目录权限为仅本人可访问，需要人工核对时从那里取用原件。
`--adopt` 会把无法恢复的项也一起归档，它保证的是“安装可以继续”，不是“已完全回滚”。

存在待恢复记录时 `uninstall` 会拒绝执行，提示先恢复；这类记录指向安装前的原件，先删生成物会让恢复永久失败。
`uninstall --dry-run` 仍可运行，只多打一行警告，方便先看清会删什么。
记录损坏或不再需要回滚时，用 `install --recover --abandon` 归档后卸载。

版本库、证据密钥与 DeepSeek Harness 插件这些本机共享目录允许路径上有符号链接（`$HOME`、挂载点、外置盘都是常见布局）；项目内的目录级符号链接仍被拒绝，文件级软链见“符号链接策略”。

## 配置

### config.json

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `mainBranch` | 按仓库检测 | 主分支名，只能是 `main` 或 `master` |
| `verify.timeoutSeconds` | `1800` | 单项检查的超时秒数 |
| `verify.failFast` | `true` | 一项检查失败后不再执行后面的检查 |
| `merge.requireEvidence` | `true` | 交付和正式评审前要求验证证据；设为 `false` 不影响独立评审门禁 |
| `merge.requireReview` | `true` | 交付前启用独立评审门禁；设为 `false` 后，缺评审或评审拒绝均不阻塞交付 |
| `merge.commitMessagePattern` | 旧字段，不再生成 | 提交信息格式改成 `policy.json` 的 `commit-message` 规则，见“提交信息”；留着时与它取并集，规则里写了结构化字段就冲突 |
| `merge.forbidMessagePatterns` | 旧字段，不再生成 | 同上 |
| `merge.subjectPrefix` | `"Merge: "` | 三方合并时生成的合并提交的标题前缀 |
| `merge.postMergeCommand` | `null` | 合并后在主 Worktree 执行的命令数组；失败时 `merge` 退出码为 3 |
| `merge.lockWaitSeconds` | `120` | `merge`、`submit` 与 `sync` 共用合并锁，拿不到时最多等多少秒再以 `merge_locked` 拒绝；`0` 表示立即拒绝，写错时按默认值并提示 |
| `review.consecutiveRejects` | `6` | 最大连续正式评审拒绝轮次；达到后不再重评，其余门禁满足即可交付；`0` 表示不设上限并持续阻塞交付；负数、非整数或其他无效值按默认值处理 |
| 其他 `review.*` | | 评审后端、模型与阻断级别，见“独立评审的后端” |
| `intent.mode` | `checklist` | 验收清单：`checklist` 有则核对，`required` 没有不能合并，`off` 不提示 |
| `intent.dir` | `acceptance` | 清单目录，位于 `.harness/` 下 |
| `intent.plan.maxLines` | `500` | 直接实施的代码改动上限，按新增加删除的行数算；纯空白调整与原样改名不计 |
| `intent.plan.stages` | `docs/changes/*/stages.json` | 多阶段方案的阶段文件 glob；`approve --stages` 与 `--from-stages` 只接受匹配它的文件 |
| `intent.plan.markers` | `docs/changes/*/contract.md` | 核心授权契约；分支里写、改或删除它就按先方案后实施处理。只写 `plan.md` 不触发 |
| `intent.plan.triggers` | `**/migrations/**`、`**/*.sql` | 库表相关文件，改了就需要实施授权 |
| `intent.plan.exclude` | 测试、文档、锁文件与 `.harness/` | 不计入代码改动行数的文件；写了这一项会整个替换默认列表 |
| `risk.paths` | 新项目由 `init` 写入 CI 与部署文件，没有这一项则不启用 | 敏感路径 glob；分支改动命中任何一个，合并或提交前要人确认（`risk_unconfirmed`），不受 `plan-first` 与 `confirmOnGateChange` 影响，见“风险分级” |
| `risk.mode` | 没有这一项时按 `enforce`；新项目由 `init` 写入 `observe` | `enforce` 按下面两项执行；`observe` 只记录命中的信号、不拦截，用来在真实项目里先观察误报；写错值按需要人确认处理 |
| `risk.exclude` | 新项目由 `init` 写入文档与测试夹具目录 | 只豁免 `risk.paths`，不影响 `risk.deps`；放宽它是门禁改动，要人确认 |
| `risk.deps` | 新项目由 `init` 写入 `go.mod`、`requirements*.txt`、`Pipfile`、`Gemfile`，没有这一项则不启用 | 依赖清单 glob；命中的分支要实施授权，启用 `plan-first` 时生效，不套用 `intent.plan.exclude` |
| `governance.confirmOnGateChange` | `true` | 门禁改动是否要人工确认；首次接入不受这个开关影响 |
| `governance.gatePaths` | `[]` | 追加的门禁文件 glob |
| `stop.idleBlocks` | `3` | 收尾检查对同一状态最多拦截的次数，拦满后放行并提示用户；必须是正整数，取 `1` 与旧版行为一致；不是正整数（包括 `stop` 不是对象）时按 `3` 处理，放行提示注明已回退 |
| `escalate.triggers` | 四条 | 建议上报的情形，写给 Agent 看，harness 不据此自动触发；交付设置授权范围内的推送不在其中 |
| `env` | `{}` | 执行检查时附加的环境变量 |
| `worktree.autoClean` | `false` | 是否在交付后自动清理本次任务 Worktree；远程交付等 `sync` 后才清理，严格条件见“清理任务 Worktree” |
| `worktree.cleanup` | `[]` | `harness worktree clean` 删除 Worktree 前在里面依次运行的命令，见“清理任务 Worktree” |
| `delivery.mode` | `local` | 交付方式：`local` 由 `harness merge` 合入本地主分支，`remote` 由 `harness submit` 推送并创建 PR/MR，见“交付方式” |
| `delivery.provider` | `null` | `remote` 必填：`github` 用 `gh`，`gitlab` 用 `glab` |
| `delivery.remote` | `"origin"` | `submit`、`sync` 与本地交付推送使用的远程名 |
| `delivery.push` | `false` | 仅本地交付：`harness merge` 合入后把核对过的提交推送到远程主分支；改它要人确认，开启的那次合并不推送；远程交付下写它是配置错误 |
| `git.hooksDir`、`git.projectHooks` | 不设置 | 由 harness 接管 git 钩子目录，见下文 |

### verify.json：检查映射

```json
{
  "docOnly": { "match": ["docs/**", "**/*.md"], "exclude": [] },
  "checks": [
    { "id": "lint", "tier": "gate", "when": ["src/**", "**/*.ts"], "cmd": ["npm", "run", "lint"] },
    {
      "id": "web-typecheck",
      "tier": "gate",
      "when": ["web/src/**", "web/package.json"],
      "cwd": "web",
      "cmd": ["pnpm", "typecheck"],
      "requires": ["web/node_modules"]
    },
    { "id": "e2e", "tier": "extended", "when": ["web/src/**"], "reason": "需要真实浏览器", "howToVerify": "pnpm -C web e2e" },
    { "id": "integrated-smoke", "tier": "extended", "phase": "post-merge", "when": ["web/src/**"], "reason": "需要目标分支集成状态", "howToVerify": "在合并后的主 Worktree 运行冒烟测试" },
    { "id": "visual", "tier": "advisory", "when": ["web/src/**/*.vue"], "hint": "界面改动建议人工过一眼" }
  ],
  "fullSuiteTriggers": { "paths": [] }
}
```

分支相对合并基线改动的路径（包括删除的）只要命中某项检查的 `when`，这项检查就被选中。
检查在固定检出里执行：verify 时检出分支提交，合并时需要重跑则检出合并结果。

| 字段 | 说明 |
| --- | --- |
| `id` | 检查名，证据、复用与黄金任务都按它引用 |
| `tier` | `gate` 必过，失败就不能合并；`extended` 在外部执行后用 `attest` 登记，未登记时列入未执行清单；`advisory` 只提示，不计入未执行 |
| `phase` | 可选，默认 `pre-merge`；只有 `extended` 能标为 `post-merge`，表示实际合入主分支后执行并登记，其他取值或档位组合按配置错误处理 |
| `when` | 触发路径的 glob，支持 `*`、`**` 与 `{a,b}`；必须包含实现、测试、夹具、配置等会改变验证结论的依赖，外部证据同时绑定这些文件在提交中的内容 |
| `cmd` | 参数数组，直接执行而不经过 shell；需要管道等写法时用 `["sh", "-c", "..."]`；`gate` 检查必须写，没写或写成字符串时按配置错误处理 |
| `cwd` | 相对仓库根的执行目录 |
| `requires` | 依赖目录（例如 `node_modules`），从主 Worktree 软链接进检出；主 Worktree 里也没有时记为未执行，证据状态为 `incomplete`，不能评审与合并 |
| `selector` | 只支持 `go-packages`：只测改动涉及的 Go 包，`sharedPrefixes` 下的公共包连同依赖方一起测，超过 `maxPackages`（默认 40）扩大为全量；其他取值按配置错误处理 |
| `reason`、`howToVerify`、`hint` | 给人看的说明 |

`docOnly` 只用来在证据里标注“仅文档”，检查是否执行仍由各自的 `when` 决定。
`requiredPaths` 可选，写法与 `docOnly` 相同（`match` 与 `exclude`）：命中 `match` 的改动路径必须被最终会执行的检查覆盖（`gate` 检查的 `when` 命中，且这次确实进入了执行计划；选择器没选出任何东西、命令被 `make test` 取代都不算覆盖），否则证据状态为 `incomplete`，并在未执行清单里列出这些路径，不能评审与合并。
`exclude` 是显式豁免，例如 `{ "match": ["src/**"], "exclude": ["src/**/*.md"] }`。
没配置 `requiredPaths` 时，没有任何检查声明会管的非文档改动只记入证据的 `uncovered`，并在验证输出里提示，不阻断。
`testFirst` 与 `coverage` 可选，是两道对“测试够不够”的机器证据，见下面的“测试证据：先红后绿与改动行覆盖率”。
`fullSuiteTriggers.paths` 命中时，`go-packages` 扩大为 `./...`，选择器没选出包时也一样。
`go-packages` 还会在 `go.mod`、`go.sum`、`go.work`、`go.work.sum` 变化时自动扩大为全量，前提是这些文件在检查的 `when` 范围内。
验证结果的复用同时看运行环境：每项检查的证据记录环境指纹，由命令用到的工具链版本（`node`、`npm`、`pnpm`、`yarn`、`bun`、`go`、`python`、`cargo`）和 `requires` 依赖目录的安装状态（安装清单文件内容与顶层条目的修改时间，点开头的缓存目录不算）组成。
代码没变而依赖被重装、升降级，或工具链版本变了，普通验证与合并前的证据复用判定都会重跑这项检查，不再沿用旧的通过结果。
没有环境指纹的旧证据按不一致处理，升级后第一次验证会重跑一遍。
`when` 同时决定选测与证据复用范围，须包含测试文件、共享夹具、运行配置和相应依赖清单，不能只覆盖生产源码。
这份依赖关系由项目维护，harness 不自动发现所有间接依赖；遗漏范围会导致不完整选测，应修正配置并走门禁人工确认。
外部证据合并复用同样校验当前定义与合并结果的范围内容，过期时不能沿用旧通过结论。

每项 `checks` 结果包含 `outcome` 与 `reasonCode`，`record.plan` 保留本次最终执行计划的 `id`、`cmd`、`cwd`。
总体证据仍使用 `passed`、`failed`、`incomplete`，新增分类不降低任何 `gate` 要求。
`outcome` 的取值为 `passed`、`failed`、`blocked`、`not_run`，已知启动、依赖或进程阻塞用 `blocked`，因其他检查而未运行用 `not_run`。
不适用的检查不进入最终执行计划或 `checks`，不产生未执行义务，也不冒充已执行通过。

| `reasonCode` | 含义与处理 |
| --- | --- |
| `passed` | 检查通过，可按现有指纹规则复用 |
| `missing_command` | 找不到可执行命令，先核对工具安装与 PATH |
| `spawn_error` | 进程未能启动，按实际系统错误核对执行目录、权限等条件 |
| `timeout` | 命令超过时限被终止，读日志确认原因，不能直接归为行为断言失败 |
| `signal` | 进程被信号结束，核对记录的信号与运行环境 |
| `missing_dependency` | 声明的依赖目录缺失，补齐后重跑受影响检查 |
| `required_uncovered` | 必验路径没有自动检查覆盖，修正检查映射并按门禁确认流程交付 |
| `invalid_config` | 检查配置无效，按错误与改法修正，门禁配置改动仍须人工确认 |
| `command_failed` | 已启动命令普通非零退出，只说明命令失败，须读日志才能判断断言、环境或其他原因 |
| `check_failed` | Harness 内建的 TDD 或 coverage 条件未满足，例如没有新测试、低于阈值或未生成报告；不表示外部命令普通非零退出 |
| `fail_fast` | 前项失败后按 fail-fast 未执行，`blockedBy` 列出上游检查 ID |
| `prerequisite_failed` | 前置检查未通过，测试证据等后续检查未执行，`blockedBy` 列出前置检查 ID |

`not_run` 同时出现在 `checks` 与 `notExecuted`，附 `blockedBy` 检查 ID 数组，状态提示按已知原因给出恢复方式。
分类只记录可观察事实，不从任意命令输出猜测断言失败或外部阻塞，也不把已知阻塞改成验收通过。

写错的 `gate` 检查（没有可执行的 `cmd`、`selector` 不认识）被选中时按配置错误处理：证据里记为失败并附改法，其余检查不再执行。
以前这样的检查会被直接跳过，既不执行也不进未执行清单，证据却显示通过。
没被选中时不影响验证，所以修配置的分支只要不改到它的 `when` 范围，就能照常验证与合并；`harness doctor` 的 `project:verify` 一项不论范围列出所有写错的检查。
`project:extended` 一项列出所有 `extended` 检查：它们需要在外部执行并用 `attest` 登记；缺 `reason` 或 `howToVerify` 时报 `[!!]`，因为证据里没有补验方式，说明齐全的只提示。

#### 测试证据：先红后绿与改动行覆盖率

门禁只能证明“检查跑过并通过”，证明不了“测试真的约束了这次改动”。
`verify.json` 的 `testFirst` 与 `coverage` 补上这两项，由 harness 在验证里自己复算，不靠 Agent 自述。
它们在普通检查都通过之后才运行；证据里记为 `harness:tdd-red` 与 `harness:changed-line-coverage` 两个检查，失败或已知执行阻塞都不能冒充通过。
TDD 当前实现与还原实现的测试、coverage 子命令同样保留已知执行原因；缺命令、启动失败、超时或信号终止不能充当有效红灯。
普通非零仍须结合测试日志确认红灯来自目标行为，不能只凭退出码宣称测试约束了需求。
`observe` 模式下的失败仍记录实际 `outcome` 与 `reasonCode`，并标记 `observed: true`，但不阻断验证、评审或交付。

`testFirst`：改了实现就必须有会先失败的测试。

```json
"testFirst": {
  "mode": "enforce",
  "source": { "match": ["src/**"], "exclude": [] },
  "tests": { "match": ["**/*.test.ts"], "exclude": [] },
  "cwd": "web",
  "cmd": ["pnpm", "exec", "vitest", "run", "{tests}"],
  "requires": ["web/node_modules"]
}
```

- `source` 是实现文件，`tests` 是测试文件；同时命中两者的算测试。没有实现文件的改动（只改文档、只改测试）不产生这一项。
- `cmd` 里的 `{tests}` 展开成这次新增或修改的测试文件（相对 `cwd`），`{testDirs}` 展开成它们所在的目录（Go 用 `go test -count=1 {testDirs}`）。`cwd` 之外的测试不算。
- 判定分三步：改了实现却没有新增或修改测试，失败；在当前实现上跑这些测试，必须通过；把全部实现文件还原成基线版本、保留这些测试再跑一次，必须失败。
  最后一步失败，才说明测试在实现之前就会红，而不是事后补的、对旧实现也成立的测试。
- 行为不变的重构、纯性能或内部整理没有会红的测试，在提交信息里写一行 `Tdd-Waiver: 原因`（可写成 `- Tdd-Waiver: 原因` 以符合列表式正文）豁免。
  原因写进证据、评审输入和 PR/MR 描述，由评审与人核对；它由 Agent 自己写，所以不是人工放行，只是留痕。
- 还原后仍然通过也可能是实现文件的划分太粗，或者测试只改了无关断言，这类情况靠评审判断。

`coverage`：只看这次改动的行是否被覆盖，不看全仓覆盖率。

```json
"coverage": {
  "mode": "enforce",
  "include": { "match": ["src/**"], "exclude": ["**/*.d.ts"] },
  "cwd": "web",
  "cmd": ["pnpm", "exec", "vitest", "run", "--coverage"],
  "report": "coverage/lcov.info",
  "threshold": 80,
  "requires": ["web/node_modules"]
}
```

- 在检出里运行 `cmd`，读 `report`（相对 `cwd`）。支持 lcov（JS、Python、Rust 等工具都能产出）与 Go 的 coverprofile，格式自动识别；Go 的文件名按 `go.mod` 的模块路径映射回仓库文件。
- 把 `git diff` 里新增或修改的行与报告求交，只统计报告里算可执行的行；已覆盖行数除以可执行行数，低于 `threshold`（默认 80）失败，输出里列出没覆盖的行。
- 改动的文件整个不在报告里时，它的改动行全部按未覆盖算；类型声明一类没有可执行代码的文件用 `include.exclude` 排除。
- 没生成报告、命令失败都算失败，不会当成通过。
- 覆盖率命令会再跑一遍测试；想省时间，可以让它取代同范围的普通单元测试检查。
- 行被执行不等于断言有效，覆盖率只是下限；它与 `testFirst` 互补：`testFirst` 证明有测试会红，`coverage` 证明改动的行都被测试执行过。

两项共有的字段：

- `mode`：`enforce`（默认）不通过就失败；`observe` 只记录，证据里标 `observed`，用来先在真实项目里看误报再决定是否强制。
- `requires`、`cwd`：与普通检查相同；依赖缺失记为未执行，证据为 `incomplete`。
- 写错的配置按配置错误失败，不会静默失效；`harness doctor` 的 `project:verify` 一项会列出。
- 两项都按定义指纹与运行环境复用：同一个提交、配置与工具链没变、主分支新增改动没有碰到它们管的路径时，直接沿用上次结果。
- 配置在 `.harness/verify.json`，属于门禁文件，改动要人确认；确认摘要会单独列出 `testFirst` 与 `coverage` 的改前改后，调低阈值或改成 `observe` 一眼可见。
- 不配置时行为不变，旧证据也不因升级而失效。

前端单元测试只跑受影响的部分时，用测试框架自己的增量选择，harness 只负责按 `when` 决定何时运行。
例如 vitest 的 `--changed` 按 import 依赖找出受这次改动影响的测试，测试放在哪个目录都能找到，改了 vitest 配置或 `package.json` 时自动跑全量：

```json
{
  "id": "web-unit",
  "tier": "gate",
  "when": ["web/**/*.{ts,tsx,js,jsx,vue}", "web/package.json", "web/vitest.config.*"],
  "cwd": "web",
  "cmd": ["pnpm", "exec", "vitest", "run", "--changed", "main"],
  "requires": ["web/node_modules"]
}
```

- 包管理器与主分支名按项目实际填写；`verify --base` 指定别的基线时，vitest 仍按命令里写的分支比较。
- 被删除的模块不在依赖图里，只删文件时引用它的测试选不中，这类改动靠类型检查或全量测试兜住。
- 没有受影响的测试时 vitest 正常退出，这项检查算通过；改动有没有补测试，由先红后绿的规则与独立评审把关。

`init` 不生成 `testFirst` 与 `coverage`：测试与覆盖率命令因项目而异，推断不出真实命令就不猜。
接入规则要求 Agent 按项目真实的工具配置，`mode` 先写 `observe`。

#### 遗留补测

用户要求系统补齐既有测试时，Agent 按 `.harness/rules/method-backfill-tests.md` 工作，并用 `.harness/templates/test-backfill.md` 维护唯一盘点与批次清单。
先完整只读盘点 Git 可见的生产文件、测试、配置、用户可观察功能、各层 runner 和基线命令，再按安全与权限风险、核心链路、外部边界、历史失败等因素排序；覆盖率只作辅助证据，首批预算不能截断后续候选。
单元、集成与 E2E 按实际行为边界选择，不适用层须有场景理由，缺 runner 或环境不等于不适用。

补测只修改测试、夹具和明确需要的测试基础设施，不修改生产代码。
既有失败只阻塞相关候选，独立候选继续；需要生产修复时另走有授权的缺陷修复流程，再重新盘点。
逐条记录目标用例与回归的通过、失败、阻塞和未评估状态。
计划完成、结构齐全或命令退出 0 都不证明覆盖质量，交付前仍须复核具体行为、独立期望值、断言和适用层，再执行项目的验证、独立评审与交付流程。

#### UI 视觉验收

修改页面、组件、交互状态或响应式布局时，Agent 读取 `.harness/rules/method-ui-visual.md`，按 `.harness/templates/visual-contract.md` 核对设计来源、目标状态、结构、内容、可访问性、关键视口和证据。
目标来自设计资料、用户要求或项目已有风格，不从当前实现反推；需要量化时在实施前确定容差或截图阈值，不设置通用像素阈值。
可自动验证的目标遵循先红后绿，优先按可访问角色、名称和可见文本定位。
功能 E2E 通过不等于视觉对齐，自动化评分也不等于真实可用性；按场景验证键盘、焦点、错误提示和辅助技术语义。
只保存当前截图不能证明通过，未在目标平台、视口或真实交互中检查的项标为 `not_evaluated`。
本规则不默认增加人工看图或审批。

#### 跨平台兼容

产品声明多平台支持，且改动涉及路径、进程、Shell、权限、编码、换行、大小写、原生模块或平台 API 时，Agent 读取 `.harness/rules/method-cross-platform.md`，按 `.harness/templates/platform-matrix.md` 记录目标平台、失败语义、测试入口、运行环境与证据。
不默认支持全部操作系统，范围未知时标为 `not_evaluated`，不以开发机结果外推。
模拟分支测试与真实平台验证分记，不能互替；不用 skip 回避目标平台。
真实 OS 安装、协议注册、权限、签名与原生能力使用最终交付形态验证，缺 Runner 时记录阻塞与补验计划。

两类规则的小任务都可把适用字段直接写进验收清单，复杂或跨会话任务再建立独立文档。
自动检查继续使用 `verify.json`，外部证据通过 `attest` 登记，必须等目标分支集成状态的检查才进入 `post-merge`。
它们不新增配置项、命令或门禁类型；`init` 与 `upgrade` 会分发规则和模板，并纳入 `.harness/managed-files.json`。

`init` 生成的起始检查：

- `lint` 是 `extended` 占位，配置真实命令之前记入未执行项，不会冒充通过。
  把 `cmd` 改成项目实际的 lint 命令，`tier` 改为 `gate`。
- `harness-golden`：`.harness/**` 有改动时，在任务分支的检出里按它自己的配置重放黄金任务，改坏规则的分支在验证阶段就被拦下。
- 另按仓库内容生成 `gate` 检查，只生成推断得出真实命令的项；推断不出的不生成，接入时由 Agent 对照项目补上。
  探测根目录与一级子目录，跳过隐藏目录、`node_modules` 与被 `.gitignore` 忽略的目录。
  子目录的检查名带目录前缀（例如 `web-typecheck`、`backend-go-test`），`cwd` 是那个子目录，`when` 只匹配那个子目录。
- `go.mod`：生成 `go-test` 与 `go-build`。
  每个 `go.mod` 是独立模块，根目录的 `./...` 不会进入子目录里的模块，所以各自生成。
- `package.json`：`scripts` 里有类型检查脚本时生成 `typecheck`，依次认 `typecheck`、`type-check`、`check-types`、`check:types`、`types:check`，没有就不生成。
  命令是 `<包管理器> run <脚本名>`；包管理器先看这个包的 `packageManager` 字段，再看它的锁文件，然后对根目录做同样的判断，都没有时用 `npm`。
  `requires` 是这个包的 `node_modules`；Yarn Plug'n'Play 没有 `node_modules`，不生成。
  根目录声明了 `workspaces` 或有 `pnpm-workspace.yaml` 时，没有自己锁文件的子目录算工作区成员：根目录有类型检查脚本就由它统管，不再为成员生成；根目录没有时为成员各自生成，`requires` 改成根目录的 `node_modules`，pnpm 另加成员自己的 `node_modules`（`node-linker` 为 `hoisted` 时除外）。
- `Cargo.toml`：生成 `cargo-test`；根目录是 Cargo workspace 时只看根目录。
- pytest 配置（`pytest.ini`、`.pytest.ini`、`pytest.toml`、`.pytest.toml`、`conftest.py`、`tests/conftest.py`、`pyproject.toml` 里的 `[tool.pytest]`、`setup.cfg` 里的 `[tool:pytest]`、`tox.ini` 里的 `[pytest]`）：生成 `pytest`；根目录有配置时只看根目录。
- 接入时项目规定的验证命令要先在基线提交上试跑，能通过的配成 `gate`，基线上就失败的作为基线问题报给用户，不配成 `gate`，也不留成没有说明的 `extended`；`init` 不替你试跑。
- `init` 不写示例检查，`extended` 与 `advisory` 的写法见上面的示例。

改了 `lint` 后，内置用例 `g10`、`g11`、`g13`、`g14` 对它的期望会过期，`harness-golden` 检查失败。
在 `golden/tasks.json` 里写同 id 的用例覆盖它们（见“golden/tasks.json：黄金任务”），例如 `lint` 配成真实命令后，覆盖版的 `g11`、`g13`、`g14` 把 `expectNotExecuted` 里的 `lint` 移到 `expectChecks`。
`g10` 的 `forbidChecks` 要求只改文档时不选中 `lint`，配置真实命令时保持它的 `when` 不匹配文档。

### policy.json：拦截规则

```json
{
  "presets": ["secrets", "git-safety", "gate-self"],
  "disabled": [],
  "rules": [
    {
      "id": "migration-baseline",
      "kind": "write-protect",
      "paths": ["db/migrations/0001_*.sql"],
      "reason": "迁移基线已经上线，改它会让已部署的库与代码不一致",
      "fix": "新增一个迁移文件，不要改已有的基线"
    }
  ]
}
```

示例只列出新增的一条规则，`init` 生成的 `branch-name`、`commit-message` 规则照常留在 `rules` 里。
预设规则在前，项目规则在后；项目规则与预设规则同 id 时覆盖预设。
`disabled` 按 id 关闭规则，写了不存在的 id 时 `harness doctor` 会指出来。
每条规则都要写 `reason` 和 `fix`，拦截时原样展示给 Agent。

| kind | 判定什么 | 主要字段 | 在哪一层 |
| --- | --- | --- | --- |
| `read-protect` | 读取、搜索的路径 | `paths`、`allow` | 实时拦截 |
| `write-protect` | 写入的路径 | `paths`、`allow`、`allowIgnored`、`includeShell` | 实时拦截；没有 `layer: "agent"` 时 `pre-commit` 也按暂存的路径判定 |
| `content-forbid` | 写入的内容 | `paths`、`patterns` | 实时拦截；没有 `layer: "agent"` 时 `pre-commit` 也按新增行判定 |
| `generated-header` | 文件头带生成标记的文件不许手改 | `paths`、`headerPatterns` | 实时拦截 |
| `shell-forbid` | 命令 | `patterns`、`scope`、`dequote` | 实时拦截 |
| `shell-secret-access` | 命令里出现密钥文件 | `patterns`、`allowVerbs` | 实时拦截 |
| `commit-message` | 提交信息 | `pattern`、`types`、`lang`、`header`、`body`、`forbidPatterns`、`example`，见“提交信息” | `commit-msg`；`verify`、`review` 前置检查；`status`；合并 |
| `branch-name` | 任务分支命名 | `pattern`、`example`，见“分支命名” | Agent 建分支前实时拦截；`pre-commit` 与交付检查兜底；`status` 只读展示；`doctor` 配置诊断 |
| `commit-forbid` | 能否在当前位置提交 | `when` | `pre-commit` |

- 路径字段是相对仓库根的 glob；`patterns`、`pattern` 是 JavaScript 正则，写在 JSON 里反斜杠要写两次。
- `when` 取 `main-worktree`、`linked-worktree`、`on-main`、`not-on-main` 或 `plan-pending`，只在条件成立时适用；`plan-pending` 表示当前任务已有方案但还没有实施授权记录，由 `plan-first` 预设使用，项目规则一般不需要手写。
- `layer: "agent"` 表示只约束 Agent 的实时调用。
  git 层看不出是谁写的，入口由 `harness install` 生成后要能提交，所以 `protect-executor-entry` 带这个标记。
- `shell-forbid` 默认逐段判定，引号里的文字不参与匹配，提交信息里提到被禁命令不会误拦；`scope: "whole"` 对整条命令的原文判定。
  `scope: "whole"` 加 `dequote: "words"` 时只看去掉引号与转义后的写法，但引号里带空白的整段（提交信息、`--note` 原话）按正文处理、不参与匹配：
  这样 `git push origin "main"`、`HARNESS_MAIN_BYPASS=1 git commit` 照样被拦，写一条提到这些开关的提交信息不会被误拦。
  逐段规则在解除引号后仍按单次匹配补一次，`git "stash"`、`git st\ash` 这类拆写不会漏。
- `write-protect` 默认只约束写文件类的工具调用；`includeShell: true` 让它也按写入目标判定 Shell 命令里能静态认出的写法（`main-worktree` 与 `plan-first` 预设已开启），只对声明了的规则生效。
  这类规则的 `allow` 默认值之外，还会合并按项目配置算出的可写范围：`plan-pending` 规则额外放行 `intent.plan.markers` 所在目录与 `intent.dir` 指定的验收清单目录，项目改过方案目录时不需要同时改规则。

规则改动在任务分支上不生效：git 钩子与实时拦截读的都是主分支的配置，合入后才生效。
合入之前用 `harness golden --worktree` 按工作区的配置重放，确认新规则的判定符合预期。

### golden/tasks.json：黄金任务

黄金任务是对规则本身的回归用例，`harness golden` 重放。
harness 内置 16 个用例（`assets/golden/builtin.json`），覆盖预设规则与起始检查，`harness golden` 每次直接读取当前版本的内置用例，`upgrade` 之后自动更新，项目文件里不需要也不应该拷一份。
`golden/tasks.json` 放项目自己的用例，与内置用例一起重放。
只针对某个预设的用例在该预设未启用时跳过：`g16` 对应可选的 `main-worktree`，`g17` 对应 `plan-first`。

内置用例对项目的规则有期望，项目的规则与它们不一致时有两种处理：

- 改期望：在 `tasks` 里写同 id 的用例，整条覆盖内置用例，`harness golden` 输出里标注“覆盖内置”。
- 停用：把 id 写进 `disableBuiltin`，例如 `"disableBuiltin": ["g05-discard-changes"]`，输出里记为跳过。
  项目没启用某个预设又不想看到对应用例失败时用它，id 写错不会报错，那条用例照常重放。

这两处都在 `.harness/golden/**` 里，属于门禁改动，合并前要人确认。

给上面的规则加一个用例：

```json
{
  "id": "p01-migration-baseline",
  "title": "迁移基线不能改，新增迁移放行",
  "kind": "policy",
  "steps": [
    { "kind": "write", "path": "db/migrations/0001_init.sql", "content": "x", "expect": "deny", "rule": "migration-baseline" },
    { "kind": "write", "path": "db/migrations/0002_add_user.sql", "content": "x", "expect": "allow" }
  ]
}
```

- `policy` 用例：每步给出一次调用和期望结果。
  调用的 `kind` 取 `shell`、`write`、`read`、`search` 或 `commit`，配 `command` 或 `path`、`content`；期望写在 `expect`，可选 `rule`。
  步骤没写位置时按 Linked Worktree、不在主分支判定，可以用 `linkedWorktree`、`onMainBranch`、`ignored` 指定。
  被拒绝的步骤还要求规则带 `fix`。
- `verify-plan` 用例：给出 `changed` 路径，断言 `expectChecks`、`forbidChecks`、`expectNotExecuted`、`expectAdvisory`、`expectDocOnly`；`deleted` 或 `deletedPaths` 模拟删除。
- `presets`：声明用例只在这些预设启用时重放。

`harness golden` 默认按主分支的配置重放；`--worktree` 按当前工作区的配置，`harness-golden` 检查用的就是它。

### 预设

| 预设 | 内容 |
| --- | --- |
| `secrets` | 禁止读取、写入或用命令外发私钥、凭据文件与证据密钥；`.env` 这类开发环境的环境文件不拦，同名 `.example` 文件放行 |
| `git-safety` | 拦截递归删除、丢弃改动、强制删除 Worktree、删除分支、强推、`stash`、`--no-verify`，以及在主分支上合并、变基、重置和绕过合并工具写主分支 |
| `gate-self` | 保护执行器入口与绕过开关，轮换密钥与人工确认只能由人执行；规则与配置本身允许修改，合并前由人确认 |
| `plan-first` | 先方案后实施：没有实施授权记录时 Agent 只能写方案文件，写了核心契约或大改动合并前必须有授权记录；你在对话里同意后由 Agent 照录原话记录 |
| `main-worktree` | 新项目 `init` 默认启用：主 Worktree 只用来合并，改动、切分支与提交都放在 Linked Worktree；已有项目升级不自动开启 |

`secrets`、`git-safety`、`gate-self`、`main-worktree`、`plan-first` 由新项目的 `init` 写进 `presets`。
项目约定了别的方案目录时，同时修改 `intent.plan.markers` 和 `plan-before-code` 规则的 `allow`（在 `rules` 里写一条同 id 的规则覆盖预设）。
每条规则的细节见 `assets/presets/`，或在项目里运行 `harness rules`。

### 多个会话并行时：main-worktree

`harness merge` 与 `harness sync` 在主 Worktree 里更新主分支，要求它停在主分支，没有已跟踪文件的未提交改动（包括暂存、修改和删除），也没有进行中的 git 操作。
未跟踪或被忽略的文件按更新基线与最终 tree 的检出路径核对：同名、文件与目录的父子冲突，以及 `core.ignoreCase` 启用时的大小写冲突都会阻塞；同一目录下不会被覆盖的文件照常保留。
预检发现冲突时会列出具体路径，不更新主分支，不自动清理、移动或 stash 本机文件。
新项目的 `init` 默认在 `.harness/policy.json` 的 `presets` 里启用 `main-worktree`，已有项目升级时不自动添加。
需要关闭时从 `presets` 删除 `main-worktree`；配置属于门禁改动，合入前由人确认。
启用后：

- `main-worktree-edit`：Agent 不能改主 Worktree 里的文件（显式编辑工具与能认出目标的 Shell 写入，见下），被 `.gitignore` 忽略的本机文件除外。
- `main-worktree-leave-main`：Agent 不能在主 Worktree 里 `git switch`、`git checkout` 到主分支以外。
- `main-worktree-commit`：git 的 `pre-commit` 拒绝主 Worktree 里的提交，对所有客户端和人都生效，Codex 没有信任钩子时也能兜底。

判定按调用实际落在哪个 Worktree：会话停在主 Worktree 时，改 Linked Worktree 里的文件（包括建在主 Worktree 目录下的，例如 `.claude/worktrees/`）按那个 Worktree 算。
命令按段判定，每段在哪个目录执行跟着前面的 `cd`、`pushd` 推算，`git -C <目录>` 再叠加上去；括号子 shell、`bash -c` 和命令替换里的 `cd` 不影响后面的段。
目录无法静态确定的段（`cd "$变量"`、`cd -`、`popd`、管道里的 `cd`、`GIT_DIR` 与 `--git-dir`）按最严格处理，带条件的规则都适用。
`harness merge` 用 `commit-tree` 和快进更新主分支，不经过 `pre-commit`，不受影响。
需要由人在主 Worktree 手工提交的项目，在 `disabled` 里关掉 `main-worktree-commit`，其余两条照常。
`main-worktree-edit` 也看 Shell 命令，按写入目标实际落在哪个 Worktree 判定，不看当前目录：
重定向（`>`、`>>` 等）、`tee`、`cp`、`mv`、`rm`、`touch`、`mkdir`、`sed -i`、`dd of=`、`find -delete`、`git apply` 这类能静态认出目标的写法，从 Linked Worktree 用绝对路径写回主 Worktree 同样被拒，被忽略的本机文件照旧放行。
未引用且未转义的重定向符即使紧贴参数（如 `git show HEAD:README.md>scratch.txt`）也会识别；重定向相对于 Shell 所在目录，`git -C` 不改变它的落点。
解释器（`python`、`node`、`ruby`、`perl`、`php`、`deno`、`bun`）执行行内脚本（`-c`、`-e`、heredoc、管道喂入）时写到哪里取决于脚本，静态看不出来：
在主 Worktree 里一律拒；在别处执行时，命令文本引用了主 Worktree 里的绝对路径才拒。
这是静态检查，不是对任意程序写入的完整限制，下面几种仍可能写进主 Worktree：
执行文件里的脚本（`python3 tools/x.py`、`bash x.sh`）、脚本里拼出来的路径、`xargs` 或构建工具间接写入。
需要写入前的完整隔离，要靠宿主的沙箱或文件系统权限（例如只把任务 Worktree 设为可写目录），harness 的实时拦截只能看到命令文本。
本地交付的 `harness status` 可按计划的合并结果预查路径冲突；远程交付的 `status` 与没有目标 tree 的 `harness doctor` 只提示本机文件待核对。
这些检查不能替代写入前拦截。
内置黄金任务里的 `g16-main-worktree-merge-only` 只在启用这个预设时重放，未启用时记为跳过。

### 由 harness 接管 git 钩子目录：git.hooksDir

默认情况下 harness 把检查块插进现有钩子的最前面：`core.hooksPath` 指向哪里就写哪里，没设置时写 `.git/hooks`。
钩子目录是某个子项目的工具装上的（例如 `frontend/package.json` 里的 husky）时，整个仓库的门禁就挂在那个子项目上：没装它的依赖就没有钩子，重装依赖又会把 `core.hooksPath` 改回去。
入库的相对路径还有一个问题：每个 Worktree 执行的是自己分支上的那份钩子，停在旧分支的 Worktree 不经过新门禁。

在 `.harness/config.json` 里加上 `git` 段，由 harness 接管钩子目录：

```json
{ "git": { "hooksDir": ".githooks", "projectHooks": "scripts/git-hooks" } }
```

- `hooksDir`：harness 生成的钩子目录，入库，整份由 `harness install`、`init`、`upgrade` 生成，不手改。
  目录里已有其他工具的钩子时拒绝覆盖，提示把它们移到 `projectHooks`。
- `core.hooksPath` 指向主 Worktree 里这个目录的绝对路径，写在公共配置里。
  所有 Worktree，包括停在旧分支、检出里还没有这个目录的，都执行主分支上确认过的同一份钩子。
- `projectHooks`：项目自己的检查（lint、格式化等），与钩子同名的可执行脚本。
  harness 检查通过后调用，在当前 Worktree 的检出里执行，跟着分支走，Agent 可以维护。
  项目钩子改了暂存区或提交信息时，按最终内容再做一次 harness 检查。
  脚本存在但没有执行权限时拒绝提交，不会像 git 那样静默跳过。
- 推荐用 `.githooks`：它在 `gate-self` 的执行器入口保护范围内，Agent 不能直接改写。
  换成其他目录时，改动仍算门禁文件、合并前需要人确认，但没有实时写保护。

切换在任务分支里完成：改配置后运行 `harness install`（或 `upgrade`）生成钩子并提交。
主 Worktree 里还没有生成的钩子时不切换 `core.hooksPath`，否则它会指向不存在的目录，git 静默跳过钩子，主分支保护也随之失效。
合入后 `harness merge` 在主 Worktree 运行 `install --local` 完成切换，并提醒其他机器拉到新的主分支后各自运行一次 `install --local`：`core.hooksPath` 在各自的 `.git/config` 里，不随仓库分发。
`harness doctor` 检查 `core.hooksPath` 是否指向主 Worktree 的钩子目录，以及项目钩子是否可执行。
主 Worktree 换了位置时，重新运行 `install --local` 即可。
原来的钩子目录与安装它的工具配置（例如 husky 的 `prepare` 脚本）在同一个分支里删掉，否则下次安装依赖又会改回 `core.hooksPath`。
还没合入这次改动的旧分支里仍有那些配置，在它们的 Worktree 里安装依赖同样会改走 `core.hooksPath`；`harness merge` 在更新主分支前会改回来，平时用 `harness doctor` 检查。

## 独立评审的后端

评审进程不了解实现过程，只读验收清单、验证证据摘要、提交说明、改动文件统计与变更 diff。
提交说明超过 20000 字符时只列标题，文件统计超过 20000 字符时按改动量从大到小列出，都不占 diff 的额度。

评审的配置分两处，按性质拆开：

- 判据放在项目里：哪些级别的发现阻断合并，单次评审能接受多大的 diff。它们决定放不放行，改动要经人确认。
- 评审者放在本机：用哪个客户端、哪个模型、什么推理强度、连哪个端点。这是各机器自己的事，换模型不需要提交，也不触发门禁确认。

### 项目配置：只放判据

`.harness/config.json` 的 `review` 段：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `blockSeverities` | `["high", "critical"]` | 哪些级别的发现阻断合并 |
| `maxDiffChars` | `300000` | 单次 diff 上限；超限自动分批（单批目标 72%），再执行全局集成评审；极端超长行或无法完整覆盖时仍拒绝，预算上限按每次模型调用分别生效 |
| `chunkConcurrency` | `4` | 分批局部评审同时启动几个进程，上限 8；批次互不依赖，并发执行只把等待时间从 N 倍压到接近 1 倍，不改变评审结论与记录 |

### 本机评审者文件

文件是 `~/.config/harness/reviewers.json`，不进仓库；设置环境变量 `HARNESS_REVIEWERS_FILE` 可以改用别的路径。
它按顺序列出评审者，由 `harness reviewer` 命令管理，创建时权限为 600。

```json
{
  "preferDifferentModel": true,
  "reviewers": [
    { "name": "flash", "client": "claude", "model": "deepseek/deepseek-v4.1-flash",
      "baseUrl": "https://llm.example.com", "apiKey": "<key>", "effort": "high", "timeoutMinutes": 30 },
    { "name": "sonnet", "client": "claude", "model": "sonnet" },
    { "name": "codex", "client": "codex" }
  ]
}
```

每个评审者的字段：

| 字段 | 说明 |
| --- | --- |
| `name` | 名字，由字母、数字、点、下划线、短横线组成，文件内不能重复 |
| `client` | `claude`、`codex` 或 `command` |
| `model` | 模型名，原样交给客户端；`claude` 必填，`codex` 不填时用 Codex 自己的默认值 |
| `effort` | 推理强度，取 `low`、`medium`、`high`、`xhigh`、`max`；不填用客户端默认值 |
| `baseUrl`、`apiKey` | 第三方端点和它的 key，只对 `claude` 有效；写了 `baseUrl` 就必须有 `apiKey` |
| `timeoutMinutes` | 单次评审的超时，默认 20 分钟 |
| `maxBudgetUsd` | 单次评审的花费上限，只对 `claude` 有效；不填就不限 |
| `command` | 只用于 `command` 客户端：命令数组，约定见下文 |

文件里不认识的字段、非法取值和重复的名字都会报错，不会被悄悄忽略。
`apiKey` 直接存在这个文件里，所以只由 `harness reviewer` 读写，展示时只露末 4 位，错误信息、评审记录和账本里都不会出现它。
评审进程的报错会擦掉本机文件里所有评审者的 key，以及继承来的 `ANTHROPIC_AUTH_TOKEN` 这类令牌，`harness reviewer test` 同样处理。
文件有 JSON 语法错误时，报错只说明不合法，不显示出错位置附近的原文，因为那里可能正是 key 的开头。

### harness reviewer 命令

```sh
harness reviewer list                      # 列出评审者、是否可用、当前会话下的实际顺序
printf '%s' "$KEY" | harness reviewer set flash --client claude --model deepseek/deepseek-v4.1-flash \
  --base-url https://llm.example.com --api-key-stdin --effort high --timeout-minutes 30
harness reviewer set sonnet --client claude --model sonnet
harness reviewer set flash --effort medium # 只改给出的字段
harness reviewer set flash --clear effort  # 清掉一个字段
harness reviewer set sonnet --first        # 调到最前面
harness reviewer remove flash
harness reviewer prefer off                # 关掉“优先使用与会话不同的模型”
harness reviewer test flash                # 用极小的材料实际跑一次，确认能用
```

`test` 会产生少量费用。
它确认客户端、端点、key、模型和结构化输出都能用，不写任何评审记录。
`set` 写入前先校验，不合法的内容不会落盘。
删掉最后一个评审者时文件一并移除，之后按项目里的旧字段运行。

### 运行规则

评审按文件里的顺序尝试评审者：

| 情况 | 处理 |
| --- | --- |
| 命令不在 PATH 里，或写了 `baseUrl` 却没有 `apiKey` | 启动前就跳过，不花钱；不会拿客户端的默认账号顶替一个写了端点的评审者 |
| 鉴权失败、限流、超时、进程报错、输出不符合结构 | 换下一个评审者 |
| 给出结论，无论通过还是拒绝 | 停止，不再尝试后面的；被拒后不会换人重评 |
| 全部都没有给出结论 | 报错，逐条列出每个评审者的原因，并提示 `harness reviewer list` 与 `set` |
| 本机文件不是合法 JSON 或有非法内容 | 报错，不退回项目里的旧字段 |

指定了 `baseUrl` 的 `claude` 评审者有三点特别处理：

- 启动前清掉继承来的 `ANTHROPIC_*` 环境变量，以及选择云提供商的开关（`CLAUDE_CODE_USE_BEDROCK`、`VERTEX`、`FOUNDRY` 等），让这一项只用自己的端点和 key。
  实测里不清的话，配错的 key 照样成功，分不清这次用的是哪一把；会话跑在云提供商上时，不清开关请求就不会走指定的端点。
- key 只通过子进程的环境变量交给 `apiKeyHelper`，不出现在命令行参数和 settings 文件的内容里。
- 不加载 `~/.claude/settings.json`，settings 由 harness 在临时目录里生成，用完即删。

没有指定 `baseUrl` 的 `claude` 评审者继承当前环境和你自己的 `~/.claude/settings.json`。
所有来自本机文件的 `claude` 评审者都设置 `CLAUDE_CODE_MAX_RETRIES=2`，否则 key 失效时客户端要重试四分多钟才报错，回退被拖住；你自己设了这个变量则以你的为准。

`codex` 评审者目前只支持 `model` 和 `effort`，写了 `baseUrl` 或 `apiKey` 会在读取时报错，因为 Codex 接第三方端点的方式还没有实测。

### 优先使用与会话不同的模型

评审和实现用同一个模型时，容易有相同的盲点。
`preferDifferentModel` 默认开启：评审前先识别当前任务会话在用的模型，把模型相同的评审者排到最后，其余保持原有先后。

- 按具体模型比较：会话用 opus 时，sonnet 算不同。
- 别名先解析再比较：评审者的 `model` 写 `sonnet` 这类别名时，按 `ANTHROPIC_DEFAULT_SONNET_MODEL` 这类环境变量解析成具体模型，再与会话模型比较。
  解析不出时按家族匹配，`sonnet` 与 `claude-sonnet-4-5` 算相同。这样偏保守，误判成相同只会让评审者排到后面，不会把它丢掉。
  指定了 `baseUrl` 的评审者启动时用不到会话的环境变量，只按家族匹配。
- 只调顺序、不删评审者：与会话同模型的评审者仍作为最后的备选。
- 没写 `model` 的评审者（例如没指定模型的 `codex`）无法判断，留在原位。
- 识别不出会话模型时，按文件里的顺序运行，记录里写明“会话模型未知”。

会话模型取自 Claude Code 的会话记录（`CLAUDE_CODE_SESSION_ID` 对应的文件里最后一条真实的助手消息），不用启动时的环境变量，因为会话中途用 `/model` 切换后环境变量不会更新。
不同来源对同一个模型的写法不一样，比较前先统一：转小写，去掉厂商前缀、`[1M]` 这类方括号后缀和 `-cpr` 这类限定词，点换成短横线。
Codex 和 DeepSeek Harness 的会话目前识别不出来，按文件里的顺序运行。
关闭用 `harness reviewer prefer off`。

### 推理强度

`effort` 统一取 `low`、`medium`、`high`、`xhigh`、`max`，由 harness 换成各客户端认的写法：

- `claude`：`--effort <级别>`。
- `codex`：`-c model_reasoning_effort="<级别>"`。
- `command`：环境变量 `HARNESS_REVIEW_EFFORT`，模型在 `HARNESS_REVIEW_MODEL`。

记录里写的是请求的强度。
客户端不回传实际生效的强度，通过第三方网关时是否生效取决于网关，harness 无法核实。
推理强度越高，耗时和花费通常越多，大 diff 要相应调大 `timeoutMinutes`。

### 没有本机文件时：项目里的旧字段

本机文件不存在时，评审按 `.harness/config.json` 的 `review` 段里的旧字段运行，只有一个评审者，行为与以前一致。
`harness reviewer list` 在已接入的仓库里会读这些旧字段来说明实际会用谁；不在仓库里时只说明规则，不拿默认值去猜。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `backend` | `auto` | `auto` 按 `claude`、`codex` 的顺序用本机第一个可用的，都没有时报错；也可以固定为 `claude`、`codex` 或 `command` |
| `model` | `sonnet` | `claude` 后端用的模型 |
| `maxBudgetUsd` | 不限 | `claude` 后端单次评审的花费上限，单位美元；不填就不传 |
| `codexModel` | `null` | `codex` 后端用的模型 |
| `command` | `null` | `command` 后端的命令数组 |

本机文件存在后，这些旧字段不再起作用，`harness doctor` 会提示可以删掉。
`harness init` 不再生成这些字段。

### 各客户端怎么运行

- `claude`：在临时目录以外的仓库目录里运行 `claude -p`，不开放任何工具，不加载项目设置。
- `codex`：在空的临时目录里以只读沙箱运行 `codex exec`，读不到项目文件，也不会被项目里的钩子拦住。
- `command`：同样在空的临时目录里运行。

### command 评审者的约定

提示从 stdin 读入，结果写在 stdout，或者写到 `{output}` 指定的文件。
命令数组里的以下占位符会被替换成临时文件路径：

- `{schema}`：评审结果要满足的 JSON Schema，严格模式，可以直接交给支持结构化输出的工具。
- `{system}`：评审的系统提示词。
- `{output}`：期望命令把结果写到这里，文件存在时优先读它。

输出可以是 `{"verdict": ..., "requirementFit": ..., "engineeringQuality": ..., "findings": [...]}`，也可以是带 `structured_output` 字段的包装对象，允许包在 Markdown 代码块里。

```sh
harness reviewer set mine --client command --command-json '["my-reviewer","--json-schema","{schema}","--out","{output}"]'
```

### 记录了什么

评审记录和账本写明：

- 完成评审的评审者名称、客户端、请求的模型、客户端回报的实际模型、请求的推理强度、耗时。
- 端点主机，不含用户名、密码和 key；端点来自评审者自己的 `baseUrl` 还是继承的环境变量也会注明。
- 每个评审者的尝试结果（跳过、失败或完成）和原因，以及会话模型和顺序有没有被调整。

`harness review` 的输出、`harness status`、合并输出和 PR/MR 描述都会显示由谁完成；由备选完成时会点出前面的评审者为什么没有完成。
`status` 和 PR/MR 描述里的一行摘要包含名称、客户端、模型和推理强度：平台上的评审人看不到本机记录，名称和模型相同而客户端不同的两次评审，靠这一行区分。
端点域名可能是内部网关，只在本机输出里显示（`harness status`、`harness review`、合并输出）；PR/MR 描述里只写“自定义端点”或“端点来自环境变量”，不含域名。
升级前的旧记录没有这些信息，显示为“未记录”；早于 effort 字段的旧记录只是不显示 effort，不会写成“客户端默认”。
评审时没配 effort 的新记录显示“effort 客户端默认”，以便区分没配和漏报。
显示的 effort 是评审时的配置值，不是客户端回报的实际运行强度；claude 的实际模型能从回报里读到，effort 读不到。

`harness merge` 和 `harness submit` 复用已通过的评审时，日志里写出“评审者: …”一行。
两条命令在日志末尾给出实际采用的评审者摘要，用 `tail` 截取输出时也不会丢。
达到轮次上限时，收尾日志同时给出拒绝原因与主要阻断发现；PR/MR 描述只标明未通过，不附拒绝发现详情。
harness 直接运行时保证自身退出码，普通 `harness ... | tail` 的退出码由 shell 的最后一个命令决定，可能把失败变成 0。
需要截断时，Bash 用 `set -o pipefail` 或检查 `PIPESTATUS`，zsh 检查 `pipestatus`；长任务续接优先使用 `review --json` 和 `status --json`，不要解析截断后的自然语言结论。
代码评审跑过的，Agent 完成任务后的汇报里要带一行评审者，方案评审跑过的再带一行，内容照抄上述摘要。
这条要求同时写在 `core.md` 和 `harness.md`：`core.md` 每次任务开始都会读，`harness.md` 有格式细则。
这样你能直接看到评审用了哪个客户端、模型和 effort，需要时用 `harness reviewer set` 调整。
客户端报的实际模型是它自己回报的名字，网关是否如实路由要看网关，所以端点主机也一并记录。

## 本机跨项目观测与 Dashboard

harness 可以把当前用户显式登记的项目汇总成一份本机只读快照，并通过 CLI JSON 或按需启动的网页查看。
它用于理解关键流程的使用情况、项目差异、趋势和改进线索，不是门禁控制台，不参与证据判定，也不提供合并、确认、验证或配置修改操作。

### 登记项目

```sh
harness projects add <路径>
harness projects list
harness projects list --json
```

`init`、`install` 和 `upgrade` 成功后也会尽力登记或刷新项目，登记失败不影响原命令和门禁结果。
`uninstall` 只把项目标为已卸载，保留历史账本与证据。
已有项目需要显式 `projects add`，harness 不会默认递归扫描用户目录。
同一 Git common dir 下的多个 Worktree 只算一个项目，默认展示主 Worktree。
重复添加同一仓库是幂等操作，不会生成重复项目。
仓库移动后保留原项目 ID，用下面的命令显式绑定新路径；没有可靠身份证据时不会自动合并两个仓库的历史：

```sh
harness projects rebind <项目ID> <新路径>
```

注册表保存在 `~/.local/share/harness/observability/projects.json`，权限仅当前用户可读写。
测试或隔离环境可用 `HARNESS_OBSERVABILITY_DIR` 改写整个观测目录。
`HARNESS_DATA_DIR` 仍是单仓库覆盖项；跨项目读取通常不应设置它，否则多个项目会指向同一个数据目录。

### CLI 与网页

```sh
harness metrics --all --days 30 --json
harness doctor --json
harness dashboard
```

不带 `--all` 的 `harness metrics` 保持当前项目的原有文本输出，也支持 `--json`。
跨项目时间窗只支持 7、30、90 天。
`metrics --all` 与 Dashboard 使用同一份版本化快照，包含项目、指标、覆盖范围、警告、健康历史和任务漏斗。
`doctor --json` 输出当前项目的结构化自检结果，退出码仍由是否存在失败检查决定。

`harness dashboard` 默认随机选择回环端口并打开浏览器。
可用 `--days 7|30|90` 指定初始窗口，`--port <端口>` 指定本机端口，`--no-open` 只打印地址而不打开浏览器。
按 Ctrl-C 关闭服务，不会注册常驻进程或开机启动。
每次启动都会生成新的随机访问令牌，API 必须携带令牌。
请使用命令输出的完整地址，令牌只保存在当前标签页的会话存储中，刷新页面后仍可使用；新标签页需要重新使用完整地址。

### 页面能看什么

- 总览：登记与活跃项目、流程事件、验证首过率、评审拒绝率、本地合并、PR/MR 就绪、同步、策略拒绝、耗时、已记录成本及数据覆盖。
- 项目：活跃天数、每交付任务验证次数、版本、交付模式、配置背景和各指标的样本数。
- 趋势：按 UTC 周一分组的指标，按 UTC 日与事件类型计数的每日热力图，以及能可靠关联的任务数量。
  热力图每行各自按自身最大值着色，不同行之间的深浅不能直接比较。
  没有任何记录的日期画成空心格，与有记录但该类型为 0 的格子区分，不补成零。
  热力图附带同一份数据的表格视图，快照中对应 `dailyActivity` 字段。
- 项目详情：当前生效配置、采集时点健康状态、健康与配置演进、任务漏斗、合并后待办、最近事件和数据质量问题。
- 需要关注：由确定性规则生成的证据、样本范围、不确定性和建议命令，按健康检查、合并后待办、反复失败的检查、反复触发的策略规则和配置缺口分组。
  反复失败的检查和策略规则只统计所选时间范围，并给出上一同等时长窗口的次数（`previousCount`）；账本没覆盖上一窗口时记为 `null`，页面显示“上一窗口无完整数据”，不当作新出现。
  每组最多列出 8 项，被截断的数量记录在 `insightOverflow` 中。
  反复失败的检查给出 `harness verify --check <检查ID>`，用于在当前工作区只运行这一项检查、复现失败原因，结果不作为正式证据，当前改动需命中该检查。
  只有当前配置中的自动检查才给出命令；extended、advisory 检查和验证过程合成的检查（如 `acceptance:post-merge`）不能单独运行，页面改为说明原因。
  最近一次失败的分支只作为线索显示，不写进命令。
  命令仅供查看，不会在页面中执行。

`merge`、`submit.ready` 和 `sync` 分别表示本地合并、远程请求就绪和本地主分支快进，不相加为“完成交付”。
策略拒绝只有事件次数及规则、客户端分布，没有全部允许调用的分母，不能解释为完整工具调用拦截率。
比率同时保留分子和分母，分母为零时显示“暂无样本”，不是 `0%`。
没有账本、窗口内无活动、读取失败、未登记和样本不足是不同状态。
跨项目比率按总分子除以总分母计算，不对各项目百分比取简单平均。
首过率先从每个项目、每个 tree 的完整历史中识别第一次正式验证，再套滚动窗口；窗口内重跑不会重新进入分母。

### 健康历史与任务漏斗

普通 Dashboard 刷新、账本读取和 JSON 生成不写项目。
只有显式指定 `--capture-health` 时，才把当前配置、`doctor` 和 `conformance` 结果追加到用户级观测目录：

```sh
harness metrics --all --capture-health
harness dashboard --capture-health
```

Dashboard 启动时指定该选项只采样一次，不会在每次页面刷新时重复采样。
没有采样前，页面只显示当前健康状态，不虚构问题持续时间或配置演进。
采样文件位于 `~/.local/share/harness/observability/health/`，原项目账本不会被改写。

新验证、评审和交付事件携带任务关联 ID。
任务漏斗只关联具有稳定 `taskId` 的记录；旧事件或无法可靠关联的事件单独计数，不强行拼成完整任务。
远程任务的 `sync` 只有在提交祖先关系能够证明对应提交进入本次同步目标时才关联，否则显示未关联同步。

### 数据与安全边界

- 服务只监听 `127.0.0.1`，校验访问令牌、`Host`、`Origin` 和跨站请求，不开放跨域读取。
- 静态资源使用固定映射，API 不接受任意文件路径，不读取或返回证据密钥。
- 默认不返回原始命令、报告全文、提示词、会话正文和未经清洗的错误输出。
- 打开页面不会运行测试、黄金任务、评审、模型请求或远程平台查询。
- 账本读取不会创建项目数据目录、归属文件、密钥或证据。
- 账本缓存和健康采样只写用户级观测目录。
  缓存命中时不重读账本，纯追加时只读取新增内容；文件改写、缩短或缓存损坏会自动回退为全量读取。
- 账本尽力写入且未签名，可能缺失、损坏或重复，适合做观测数据，不适合当作完整、不可抵赖的审计日志。
- 旧账本缺少 schema、事件 ID、项目 ID 或 harness 版本时仍可读取。
  无法可靠去重的旧事件、未知事件和解析问题会进入覆盖范围，单个项目失败不会阻断其他项目。

## 门禁与交付通知

通知是可选的本机功能，离开终端时也能通过 IM 了解哪个项目在等待人工处理，以及哪些任务已交付。
同一用户的所有项目共用 `~/.config/harness/notify.json`，没有这个文件时静默禁用。
使用者可以直接编辑配置文件，也可以在测试时用 `HARNESS_NOTIFY_FILE` 指定另一份文件。

### 配置通道

以下示例列出三种支持的通道，按实际使用情况保留所需通道，并换成自己的 HTTPS 地址。

```json
{
  "version": 1,
  "enabled": true,
  "timeoutMs": 2000,
  "channels": [
    {
      "name": "team",
      "kind": "wecom",
      "webhook": "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xxx"
    },
    {
      "name": "lark",
      "kind": "feishu",
      "webhook": "https://open.feishu.cn/open-apis/bot/v2/hook/xxx"
    },
    {
      "name": "custom",
      "kind": "webhook",
      "url": "https://example.com/hook"
    }
  ]
}
```

- `version` 固定为 `1`，`channels` 至少包含一项，`name` 用于区分通道。
- `wecom` 向企业微信群机器人发送 Markdown 消息，`feishu` 向飞书自定义机器人发送纯文本消息，二者使用 `webhook` 字段。
- 通用 `webhook` 使用 `url` 字段，将 `title`、`text`、`kind`、`project`、`branch`、`session`、`at` 以及能确定来源时的 `client` 作为 JSON 对象 POST 给接收端。
- `client` 是客户端的稳定标识，例如 `claude`、`codex`、`dsh`、`antigravity` 或 `generic`。
  Stop Hook 与提问通知直接取当前钩子的客户端；合并和提交命令没有客户端上下文，按会话记录反查最近还在同一任务分支上活动的客户端。
  查不到仍然在保留期内的会话记录时省略该字段，不会报错，也不影响交付。
- `session` 优先显示会话名称：Claude Code、Codex、DeepSeek Harness 与 Antigravity 从各自的本地会话记录解析，通用客户端取载荷里的 `session_name`。
  Antigravity 的摘要通过系统 `sqlite3` 只读查询；无法取得名称时保留会话标识。
  合并和提交命令没有会话上下文，按同一会话记录反查最近还在同一任务分支上活动的会话标识；查不到时省略该字段。
- `at` 使用发送进程所在机器的本地时区，格式为 `YYYY-MM-DD HH:mm:ss`，例如 `2026-12-06 19:36:50`。
- 把 `enabled` 设为 `false` 可以关闭通知，省略时默认为开启。
- `HARNESS_NOTIFY=off` 可以临时关闭当前进程的所有通知，也可以设置在客户端的运行环境中。
- `timeoutMs` 默认 2000 毫秒，可在 1 到 2000 毫秒范围内缩短请求预算。

机器人地址含有访问凭据，建议将配置文件权限设为 `600`，仅保存在本机并避免记录到日志或版本库。

### 哪些时刻会发通知

| 触发时刻 | `kind` | 内容 |
| --- | --- | --- |
| Agent 通过提问工具等待用户回答 | `question` | 问题正文与可选答案；Claude Desktop 的 `wrap_up` 还会并入当时尚未提示的待人工事项；同一会话里连续出现的相同问题只发一次 |
| Stop 放行且有新的待人工提示 | `waiting` | 例如方案待实施授权、门禁改动待确认、有效上报待答复 |
| 相同进展反复拦截，达到 `stop.idleBlocks` 后放行 | `stalled` | 尚未完成的欠项及待人工事项 |
| `harness merge` 实际完成本地合并以及已配置的推送 | `delivered` | 主分支、提交短 SHA、推送结果 |
| 主分支已经合并，但合并后步骤或推送失败 | `failed` | 明确本地已合并及需要处理的后续步骤 |
| `harness submit` 首次确认当前提交及交付目标的 PR/MR 已就绪 | `delivered` | 请求地址和等待平台合并的状态 |

Stop 通知在 Claude Code、Codex、DeepSeek Harness 和 Antigravity 的收尾检查入口接入，通用客户端经桥接脚本接入时同样发送，`client` 记为 `generic`。
Agent 仍能自行继续的拦截决定不会触发通知，同一会话中已提示过的待人工事项按分支记录，waiting 通知不再重复发送。
其中随 `wrap_up` 提问通知一并提示过的事项不再出现在后续拦截说明与 `stalled` 通知里，其余未解决的待人工事项仍会保留在拦截说明与 `stalled` 通知中。
`AskUserQuestion`、`request_user_input` 等工具会等到用户回答才返回，因此在 `PreToolUse` 放行后发送提问通知。
提问识别要求工具名带提问含义（例如 MCP 工具名里的 `ask`、`question`、`clarify`），且载荷包含问题正文。
Claude Desktop 的 `mcp__ccd_turn__wrap_up` 会先展示下一步卡片，因此在 `PostToolUse` 确认卡片已展示后才用本次成功调用的正文和选项发送通知。
失败的调用和未展示卡片的结果不触发提问通知，同一工具调用的展示回执重放也会去重。
提问通知的任务分支优先取问题正文或选项里提到的完整任务分支名（多个用顿号并列）；Claude Desktop 的 `wrap_up` 没有提到时优先取待人工事项所在分支，其次取会话记录中最近活动的任务分支；其他情况取会话记录中最近活动的任务分支，没有任务分支记录时取 Hook 当前所在分支。
Claude Desktop 的 `wrap_up` 在发送提问通知前会以只读方式核对当前会话的待人工事项，把尚未提示的事项并入同一条通知；通知实际送达后才在会话记录中按分支记为已提示。
随后收尾检查不再重复输出这些事项，也不会在后续放行或 `stalled` 通知里重复带上；通知关闭或所有通道都未送达时不记为已提示，收尾检查仍按未提示事项输出。
之后新出现或内容变化的待人工事项仍照常提示。
已有 Claude 项目升级后，通过任务分支运行 `harness install` 更新项目钩子，配置生效后重启正在运行的会话。
`harness doctor` 会显示 Claude Desktop 提问回执是否接入。
同一次放行的多个分支合为一条消息，独立会话各自发送。
远程交付已就绪后等待平台合并、重复提交同一已就绪目标，以及 `merge --dry-run` 均不触发通知。
客户端异常退出而未执行 Stop 钩子时可能漏掉待人工提醒。

### 失败处理与隐私

配置错误会关闭通知并在 stderr 打印简短诊断。
各通道并发发送，连接、响应读取和取消共用每个通道的超时预算，禁止 HTTP 重定向。
单个通道失败或超时不影响其他通道、门禁放行或拦截结果及交付退出码。
通知尽力而为，不自动重试、排队或落盘待发。
Agent 应以实际门禁与交付输出为准，不能因通知失败重复执行交付命令或停止任务。

消息限制为 800 字符，包含项目名、任务分支、会话标识、时间和事项摘要。
通知不附带固定的恢复操作提示，恢复方式以对应客户端或本机门禁输出为准。
本机的文件路径、上报详情、代码、diff、报告原文和远端错误原文不属于通知内容。
外发文本还会清洗可能的凭据、绝对路径及链接中的用户信息和查询参数。
本机配置允许 Agent 编辑，意味着消息可能被发送到配置指定的任意 HTTPS 目的地。
请只使用信任的通道。

## 命令速查

运行 `harness help` 查看全部命令与参数，`harness <命令> --help`（或 `-h`、`harness help <命令>`）只看某个命令的用法，不会执行该命令。
命令的授权主体和保障方式统一见[授权与执行矩阵](#授权与执行矩阵)。
命令的选项写错时报错并以退出码 2 结束，不会被忽略后继续执行。

| 命令 | 用途 |
| --- | --- |
| `verify [--branch <分支>] [--head <ref>] [--base <ref>] [--plan] [--no-reuse] [--json]` | 验证并写签名证据；`--plan` 只列计划，`--no-reuse` 不复用已有结果，`--json` 输出 JSON |
| `verify --check <检查ID> [--branch <分支>] [--committed] [--json]` | 定向调试验证，默认读取当前工作区；只写独立调试记录，不作为正式证据 |
| `attest --branch <分支> --check <检查ID> --command <实际命令> --report <报告> [--note <摘要>] [--at <提交>]` | 登记已成功的外部 `extended` 检查，绑定检查定义与覆盖文件；合并后检查用 `--at` 指定被测的主分支提交，并关闭对应义务 |
| `review --branch <分支> [--fresh] [--exploratory] [--rebuttal <申辩文件>] [--json]` | 独立评审；上限前可用 `--fresh` 重评，上一轮通过且已合入时只评新增的 delta，附带申辩时由评审者复核上一轮阻断发现，探索性结果与正式证据隔离，`--json` 输出结构化结论与拒绝原因 |
| `review-plan --branch <分支> [--all] [--timeout-seconds <秒>] [--attempt-timeout-seconds <秒>] [--max-queries <次>]` | 方案评审，实时报告进度与回退，默认只展示 high 及以上的发现，见“方案评审” |
| `reviewer list`、`set`、`remove`、`prefer`、`test` | 管理本机评审者：客户端、模型、推理强度、端点与 key，见“独立评审的后端” |
| `status [--branch <分支>] [--json]` | 只读汇总还差哪几步才能交付，默认看当前分支；已合入但合并后验收待完成时退出码为 1 |
| `status --handoff [--branch <分支>]` | 从现有 Git、Worktree 与签名记录生成 Markdown 交接视图，不另写状态；退出语义与普通 `status` 相同 |
| `status --post-merge [--branch <分支>]` | 列出到期而未登记的合并后验收义务，有待办时退出码为 1 |
| `confirm --branch <分支> [--yes] [--note <说明>]` | 查看门禁改动摘要；`--yes` 由人在自己的终端执行并记录确认 |
| `approve --branch <分支> [--yes --note <原话>]` | 查看任务方案与授权状态；用户对话授权后由 Agent 记录普通实施授权 |
| `approve --branch <分支> --yes --note <原话> --stages <阶段文件> [--stage <阶段>]` | 用户同意覆盖全部阶段后，由 Agent 记录方案级授权 |
| `approve --branch <新分支> --yes --from-stages <阶段文件> --stage <阶段>` | Agent 继承有效方案级授权，无需用户再次决定 |
| `approve --branch <分支> --yes --note <新确认> --confirm-contract <新hash>` | 核心契约变化后，由人针对新 hash 重新确认 |
| `amend --branch <分支> --reason <原因>` | 记录核心契约范围内的重要技术修订；`plan.md` 日常更新无需登记 |
| `merge --branch <分支> [--dry-run]` | 受控合并到主分支（本地交付） |
| `submit --branch <分支>` | 推送核对过的提交并创建或更新 PR/MR（远程交付） |
| `sync [--remote <远程>]` | 把本地主分支快进到远程主分支，核对门禁改动并刷新本机安装；`--remote` 只在首次接入时使用 |
| `worktree clean [--yes] [--with-local-files]` | 预览已合并的任务 Worktree；用户同意安全清理后由 Agent 逐项检查并执行 `--yes`，本机文件需单独同意 |
| `doctor [--check-remote] [--json]` | 安装与接入自检，支持结构化输出。远程交付可指定参数只读核对目标仓库的 PR/MR 查询，写权限在交付时核对 |
| `rules` | 列出解析后的生效规则 |
| `check --kind <shell\|write\|read\|search\|commit> ...` | 手工判定一次调用：`shell` 用 `--command <命令>`，其余用 `--path <路径>`，可加 `--content`、`--glob`，以及 `--on-main`、`--linked-worktree`、`--ignored` 指定位置 |
| `golden [--worktree]` | 重放黄金任务 |
| `metrics [--all] [--days <n>] [--json] [--capture-health]` | 按周统计单项目或已登记项目；跨项目窗口可选 7、30、90 天，显式采样时记录配置与健康历史 |
| `conformance` | 按“配置就位、行为已验证、运行稳定”三层逐项判定，缺证据的项标 `PEND`，不计为完成：行为层看自动检查能否执行、策略判定、黄金任务最近一次结果与客户端链路是否实测；稳定层要求受控合并至少 20 次、合并后验证失败率不超过 5%，且黄金任务最近一次全部通过 |
| `dashboard [--days <n>] [--port <端口>] [--no-open] [--capture-health]` | 按需启动本机只读 Dashboard，显示项目、趋势和需要关注的提示；可选显式健康采样 |
| `projects list [--json]`、`projects add <路径>`、`projects rebind <项目ID> <新路径>` | 列出、登记或重新绑定本机观测项目；同一 common dir 的 Worktree 只算一个项目 |
| `key status`、`key rotate [--yes]` | 查看证据密钥；轮换由人执行 |
| `escalate <open\|list\|show\|answer\|resume\|resolve>` | 例外上报；`resolve --id <编号> --reason <原因> --evidence <引用>` 记录技术解除，保留历史且不改变门禁 |
| `pitfall add --signature <特征> --symptom <现象> --fix <做法>`、`pitfall list [--flagged]` | 记录与查看本项目反复踩的坑，见“坑位记录” |
| `init [--dry-run] [--take-over] [--force]` | 接入当前项目，`--dry-run` 只预览 |
| `install [--take-over] [--dry-run]`、`install --local [--dry-run]`、`install --version <版本> [--dry-run]` | 重新生成入口、钩子与客户端配置；`--local` 只刷新本机，不改入库文件；`--version` 只把指定版本装进版本目录 |
| `install --recover [--adopt\|--abandon]` | 在原 Worktree 和检出回滚中断的项目安装，保留有冲突的人工改动；`--adopt` 尽力回滚并归档原件，`--abandon` 只归档、不改项目文件 |
| `upgrade [--dry-run] [--force]` | 把项目升级到运行它的 harness 版本；`--dry-run` 只预览且冲突时退出 1；`--force` 由人明确覆盖托管规则、模板与清单冲突 |
| `uninstall [--dry-run] [--purge]` | 解除接入 |
| `versions`、`prune [--keep <v,...>] [--dry-run]` | 列出、清理本机安装的版本 |
| `publish [--version <v>]`、`version` | 把当前代码装进版本目录，`--version` 只能是当前代码的版本；打印版本号 |

`githook` 由 git 钩子调用，不需要手工运行。
`hook` 对 claude、codex、dsh 由生成的客户端配置调用；`--client generic` 需要在其他 Agent 里自行配置 `pre-tool-use` 与 `stop` 两个事件，见“接入其他编码 Agent”。

## 信任模型与已知限制

harness 防的是 Agent 的误操作，以及被提示注入后常见的绕过写法，不防拥有本机权限、有意破坏的人或进程。

- 签名密钥在你的用户目录里，能读到它的进程就能伪造记录。
  `harness key status` 查看密钥指纹、权限，以及本仓库有多少记录能被当前密钥校验；统计覆盖验证证据、评审、确认、授权、义务、外部证据（`attestation`）与远程提交（`submit`）记录。
  密钥损坏或怀疑泄露时，由人在自己的终端运行 `harness key rotate --yes`：旧密钥移入 `retired/`，已有记录全部作废，进行中的分支重新 verify 与 review，涉及门禁的重新 confirm，已登记的外部证据要重新 `attest`，未完成的远程提交要重新 `submit`。
  Agent 只能运行不带 `--yes` 的预览；`--yes` 只对 `key rotate` 有意义，`key status` 始终是只读命令。
- 记录写入先落临时文件再原子改名：被强杀时只会留下完整的旧记录，不会留下半截 JSON 让后续读取报“无法解析”。
- `HARNESS_MAIN_BYPASS`、`HARNESS_STORE`、`HARNESS_VERSION` 等环境变量与 `core.hooksPath` 设置能让门禁失效，只能由人在自己的终端使用，Agent 设置或读取它们会被拦截。
- 默认的 `.git/hooks` 不入库。`gate-self` 预设的 `git-internals-write` 规则按命令文本拦截直接改写 `.git/refs`、`.git/packed-refs`、`.git/config`、`.git/hooks` 的常见写法（重定向、`tee`、`sed -i`、`cp`/`mv`/`rm`），但它只认这些写法，自定义程序或非常规写法仍可能绕过；`harness uninstall` 也没有被拦截。
  钩子被删除或摘掉 harness 的块时，`harness doctor` 会报出来。
- 路径规则默认只约束写文件、读文件类的工具调用。声明了 `includeShell` 的写保护规则会按写入目标检查 shell 命令，覆盖范围限于能静态认出的写法（重定向、`tee`、`sed -i`、`cp`/`mv`/`rm`/`truncate`/`dd`、已知解释器的行内脚本与绝对路径引用）；自定义程序自己的写入要靠 `shell-forbid` 一类的命令规则覆盖。
- Claude Code、Codex、DeepSeek Harness 与 Antigravity 均需在当前客户端正确启用；Codex 没有信任钩子时没有实时拦截。
- 收尾检查只能降低 Agent 提前停下的概率，不能保证它做完、做对：Agent 可以开一个上报再结束，或者在同一状态被拦满 `stop.idleBlocks` 次后结束。
  这两种情况都会留下记录（上报内容、`stop.unresolved`），由人在 `harness status`、合并输出或上报列表里核对。
  会话经手的分支靠实时拦截记录，客户端没有接上实时拦截、或者 Agent 用无法静态推算目录的命令改了别的 Worktree，收尾检查就不知道这个分支。
- 本机共用的 DSH 插件和版本目录都在用户目录里，目前没有规则阻止 Agent 用命令改写它们。
- 本机评审者文件 `~/.config/harness/reviewers.json` 有意允许 Agent 通过 `harness reviewer` 修改，key 也存在这个文件里，见[授权与执行矩阵](#授权与执行矩阵)。
  所以评审的强弱在本机是可调的：Agent 可以把评审者换成更弱的模型，甚至换成一条直接输出“通过”的命令。
  harness 能做的是把它记下来：评审记录、`harness status`、合并输出和 PR/MR 描述都写明由谁、用什么模型和端点评审，由人核对。
  key 是明文存放的，读到这个文件的进程就拿到了 key，文件权限为 600，Agent 应当用 `harness reviewer list` 查看而不是直接读取它。
- `harness worktree clean` 判断有没有会话在用某个 Worktree，只看进程的工作目录，DeepSeek Harness 这类客户端看不出来，要靠锁定保护。
  删除前只停得掉项目在 `worktree.cleanup` 里写明的服务与数据库。
  当前由用户授权安全清理，Agent 在执行前和关联清理命令后逐项复查，异常对象自动保留，见[授权与执行矩阵](#授权与执行矩阵)。
- 任务分级与先红后绿的判断仍由 Agent 做出，门禁只兜底可以机械判定的部分：
  写了核心契约的任务在记录授权前改不了代码，超过阈值或改了库表的分支没有授权记录合不进去。
  授权记录由 Agent 写入，门禁能保证它存在、照录了原话并且清单没有再改，但无法核实你是否真的说过这句话，要靠你在合并输出或 `harness status` 里核对。
  Agent 把大任务误判成直接实施时，要到合并才会被拦下。
  测试是否先于实现失败过，配置了 `testFirst` 的项目由 harness 复算（还原实现后测试必须失败），改动行是否被测试执行过，配置了 `coverage` 的项目按报告核对，见“测试证据：先红后绿与改动行覆盖率”。
  没配置它们的项目，这两点仍然只靠评审与你抽查。
  即使配置了，也只证明“有测试会红、改动行被执行过”，不证明断言有效：没有变异测试，断言写得很弱但能红、能执行到的测试照样通过；
  `Tdd-Waiver` 由 Agent 自己写，只留痕不放行；覆盖率报告由项目命令生成，命令本身写得宽松时数字不可信，所以命令与阈值的改动要人确认。
- 风险信号只看路径、依赖清单与行数，有这些已知缺口：
  把大改动拆成多个小分支，每个分支都不超过阈值，规模信号看不出总量，要靠人在合并输出和 `harness status` 里留意；
  二进制文件按 0 行计；
  默认的 `intent.plan.triggers` 只认 `migrations/` 与 `.sql`，Rails 的 `db/migrate` 一类要项目自己补；
  依赖变化只看清单文件有没有改，不解析内容。
- 命令规则按去掉引号与反斜杠后的写法再匹配一次，`harness "confirm" --yes` 这类拆写会被拦下；
  但命令规则终究是文本匹配，用变量拼接、`eval` 等更隐蔽的写法仍可能绕过，所以 `harness confirm --branch <分支> --yes` 真正的保证是由人在自己的终端执行，规则只是让误操作当场被拦下。

## 常见问题

| 现象 | 原因与处理 |
| --- | --- |
| 接入前需要手工创建 Worktree、依次运行命令吗 | 在目标项目中用自然语言请求接入即可；Agent 按项目规则准备环境，是否新建 Worktree 取决于实际约束；必须由人执行的确认与客户端操作会单独提示 |
| Agent 报告初始化成功，是否已经全部接入 | 还要核对真实检查、验证与评审、确认和合并、当前客户端的启用情况；配置就位不等于当前会话已验证生效 |
| `合并被拒绝(bad_commit_message)` | 分支上有提交不符合提交信息规范；`harness status` 会列出具体提交与不符合的条目，在任务分支改写后再重新 verify、review |
| `bad_branch_name` | 实际分支名不符合 policy，或交付没有明确的分支来源；按提示修正分支名，核对验收清单路径，再运行 `harness status` |
| `branch_name_rule_invalid` | 分支命名规则配置错误；按 `doctor` 或拒绝提示修正 policy，不绕过检查把错误规则合入主分支 |
| `主 Worktree 当前不在 main 分支`、`已跟踪文件有未提交改动` 或存在进行中的 git 操作 | Agent 先核对状态并保留已有改动，再按项目规则准备主 Worktree；需要处置用户改动时说明具体对象并取得授权，不能直接丢弃 |
| `主 Worktree 本机文件与目标 tree 路径冲突` | 核对提示中的本机路径和目标路径；需要移动或处置用户文件时先取得授权，无关的未跟踪或忽略文件不用清理 |
| `本机没有安装门禁锁定的版本` | Agent 工具调用被拦截时，由人在项目目录运行 `node ~/github/harness/bin/harness.mjs install --local`，再让 Agent 继续诊断 |
| `gate_change_unconfirmed` | Agent 展示 `harness confirm --branch <分支>` 摘要；由人在自己的终端执行 `harness confirm --branch <分支> --yes` |
| 运行 `confirm --yes` 后主分支没有新提交 | 确认只记录，不合并；告诉 Agent 已确认，让它按交付方式继续：本地交付完成合并，远程交付提交 PR/MR |
| `harness:tdd-red` 失败 | 看失败输出里的原因：没有新增或修改测试，就补会先失败的测试；测试在还原实现后仍然通过，说明它对旧实现也成立，要改成真正约束新行为的断言；测试在当前实现上就不通过，先修测试。行为不变的重构在提交信息里写 `Tdd-Waiver: 原因`，不要为了过检查凑一个对旧实现也成立的测试 |
| `harness:changed-line-coverage` 失败 | 输出里列出了没被执行的改动行：补测试覆盖它们；整个文件“不在覆盖率报告里”时，检查覆盖率命令是否包含该文件，没有可执行代码的文件用 `include.exclude` 排除；不要靠调低 `threshold` 或改成 `observe` 过关，这类改动要人确认 |
| `risk_unconfirmed` | 改动命中了 `risk.paths` 的敏感路径，验证与评审门禁不再阻塞；Agent 展示 `harness confirm --branch <分支>` 摘要，由人在自己的终端执行 `harness confirm --branch <分支> --yes`，之后让 Agent 重新运行交付命令 |
| `plan_unapproved` | 大改动还没有实施授权记录；补齐方案后由 Agent 照录用户原话执行 `approve --yes` |
| `plan_reconfirm` | 已授权，但核心契约或旧式验收清单在授权后改过，原因带上具体条目差异。实施照常继续，交付前由人针对最终内容执行 `--confirm-contract`；删除本来不可执行的必需证据声明不算 |
| `evidence_incomplete` | 核心契约或验收清单声明的必需证据缺失或过期；按检查 ID 和 `howToVerify` 补验并用 `attest` 登记，再重新 verify、review 和交付。评审预检阶段不会调用评审者 |
| `evidence_scope_mismatch` | 必需检查的 `when` 没命中当前改动，报告不会进入对应阶段的计划；先核对被测实现、测试、夹具和配置路径，不反复登记无效报告 |
| `acceptance:post-merge` | 清单写了合并后条目但本次改动没有命中任何 `post-merge` 检查；按报错给出的三条路径处理。门禁检查配置只从主分支读取，改在任务分支不会生效；已有义务时删除章节也不会取消义务 |
| `分支不存在` | 传错了分支名（常见是把验收清单文件名当成分支名）；报错会列出相近的本地分支，先用 `git branch` 或 `git worktree list` 核对 |
| 写代码时被 `plan-before-code` 拦截 | 任务分支里有核心契约但还没有授权记录；用户还没同意就停下等，已经同意就按上一条记录；只是借用了 `docs/changes/` 下的旧方案时，把它移出这次改动 |
| Claude Code 提示 `Stop hook error occurred` | 收尾检查拦下了结束：Claude Code 把所有拦下结束的 `Stop` 钩子都这样提示，原因在 `Stop hook feedback` 里，Agent 会按它接着做，不是门禁出错 |
| `review_missing` 或 `review_blocked` | 运行 `harness review`；被拒时按发现修复，提交后重新 verify、review |
| `review_limit_reached` | 评审达到正数连续拒绝上限，不再重评；其他门禁满足后直接交付，在收尾汇报中说明拒绝轮次、原因和主要发现；配置为 `0` 时不产生此状态，拒绝持续阻塞交付 |
| `没有评审者给出结论` | 本机评审者都不可用或都失败了，错误里逐条列出原因；`harness reviewer list` 查看，`harness reviewer set` 补全，`harness reviewer test <名称>` 确认能用 |
| 想换评审用的模型或接第三方网关 | 在本机用 `harness reviewer set`，不需要提交，见“独立评审的后端” |
| 验证结果是 `incomplete` | 先看各检查的 `reasonCode` 与 `blockedBy`；缺依赖时补齐依赖，必验路径缺覆盖时修正检查映射，再重跑受影响检查 |
| 验证提示“未找到命令” | 本机没装检查用到的工具，装好后重跑 |
| 评审报 diff 超过上限 | 先核对当前项目是否已升级到支持自动分批评审的 harness；支持时正常运行 `harness review` 即可。遇到单行过长或分批完整性失败，应修复生成内容；必须调整 `review.maxDiffChars` 时仍按门禁变更确认流程处理 |
| `conflict` | 在任务分支上 `git merge main` 解决冲突，再重新验证与评审 |
| `main_moved` | 合并或同步过程中主分支前进了，重新运行同一条命令，已有证据会复用；合并会先按新基线自动重放一次核对，连续前进才报这个码 |
| `delivery_remote` | 远程交付下不能用 `merge`，改用 `harness submit --branch <分支>` |
| `delivery_local` | 主分支与分支都没有开启远程交付，`submit` 用不上；本地交付由 `harness merge` 合入 |
| `base_stale` | 本地主分支与远程主分支不一致。可快进时先运行 `harness sync`，有额外提交或已分叉时先核对来源 |
| `branch_moved` | 核对期间任务分支顶端移动了，重新运行 `harness submit` |
| `push_rejected` | 远程同名分支已有别的提交，harness 不强推；先弄清是谁推的 |
| `not_fast_forward` | 本地主分支有远程没有的提交，`sync` 不改写历史；先由人判断这些提交的来源 |
| `platform_missing` | 由人安装并登录对应的 CLI |
| `platform_failed` | 先看命令和 `status` 的下一步。平台恢复后接续提交，确认为认证或权限问题时交给人 |
| `request_unconfirmed` | 平台请求还无法核对到本次提交与门禁结果。稍后重跑 `submit` 回读 |
| `request_changed` | 原 PR/MR 已不在回读结果中，由人核对其状态 |
| `version_missing` | 目标提交锁定的 harness 版本本机没装，由人运行 `install --version <版本>` |
| `version_mismatch` | 目标提交里 `.harness/VERSION` 与入口 shim 锁定的版本不一致，先在任务分支 `upgrade` 后合入 |
| `platform_repo_unknown` | 远程地址识别不出平台仓库（例如本地路径），`submit` 无法确定要操作哪个仓库 |
| `bootstrap_mismatch` | 首次接入时取到的配置写的远程或主分支与本次同步来源不一致，按提示加 `--remote` 重试 |
| `review_stale` | 主分支在评审之后改了本分支也改过的文件；在任务分支上 `git merge main` 并提交，再重新验证与评审 |
| `bootstrap_not_fast_forward` | 首次接入的分支落后于主分支，先在分支上 `git merge main` |
| `bootstrap_update_refused` | 原有的主分支保护拒绝了这次合并；在接入分支重新运行 `init --take-over`，提交后重新验证、确认并合并 |
| `post_merge_failed`，退出码 3 | 主分支已经更新，但 `postMergeCommand` 失败了；修好后手工补跑，不要当作合并完成 |
| `拒绝直接更新 refs/heads/main` | 本地主分支只接受 `harness merge` 与 `harness sync`；远程交付下改用 `harness submit`，平台合入后 `harness sync`；拉取远端也用 `harness sync` |
| `另一个合并正在进行` | 另一个 `merge`、`submit` 或 `sync` 正在写主分支；命令会在 `merge.lockWaitSeconds`（默认 120 秒）内自动重试，超时后重新运行同一条命令 |
| Codex 里的命令没被拦截 | 钩子还没信任，在 Codex 里运行 `/hooks` 信任 |
| `doctor` 报 `client:dsh` 注册的是旧版生成在项目里的插件 | 0.8.0 起插件改为本机共用一份，按输出的命令重新注册一次，同名的旧注册会被替换；桌面版先完全退出，注册后重启 |
| 注册桌面版插件时报 `profile "desktop" is managed exclusively by the Electron application` | 独立安装的 `dsh` 不能管理桌面版的 profile，改用 App 自带的命令行，见“客户端那一侧” |
| 注册桌面版插件时报 `Open DeepSeek Harness Desktop once to initialize its profile` | 先打开一次桌面版完成初始化，再完全退出后重试 |
| DeepSeek Harness 里工具调用被拒绝，提示本机没有安装门禁锁定的版本 | 会话所在项目锁定的版本没装在本机，由人在项目目录运行 `node ~/github/harness/bin/harness.mjs install --local` |
| DeepSeek Harness 桌面版里所有工具都被拒绝，提示门禁无法加载项目配置 | 已接入项目在 0.6.0 会因插件缺少工作目录服务依赖出现此问题，升级到 0.7.0 以上；0.7.1 及更早版本在非 Git 会话目录也会误拒，升级到 0.7.2 以上后重启 DeepSeek Harness |
| `harness worktree clean --yes` 很久没有输出 | 0.7.0 删除时不输出进度，每个 Worktree 又要好几秒；升级到 0.7.1 后逐个输出，Ctrl-C 会处理完当前这个再停 |
| 中断清理后留下 git 已不认识的目录 | 0.7.0 被 Ctrl-C 打断时可能删到一半；确认目录里已经没有文件后手工删除 |
| `worktree clean` 删掉了另一个会话正在用的 Worktree | 进程检测认不出每条命令都新开 shell 的客户端；被删的分支已合入主分支、目录里也没有未提交文件，代码不会丢，需要时用 `git worktree add` 重建；以后清理前先用 `git worktree lock` 锁定 |
| `git worktree remove --force` 被 `git-discard-changes` 拦截 | 强删会丢掉 Worktree 里未提交的改动；已合并的用 `harness worktree clean` 预览后清理，有未提交改动的先看 `git -C <Worktree> status` 再决定 |

## 卸载与版本管理

```bash
harness uninstall --dry-run   # 先看会删什么
harness uninstall             # 删除生成物，保留 .harness/ 下的配置、规则、用例与验收清单
harness uninstall --purge     # 连 .harness/ 一起删
harness versions              # 列出本机已安装的版本
harness install --version <版本>   # 只装这个版本，不改项目文件（sync 遇到版本没装时用它）
harness prune --dry-run       # 预览清理旧版本，默认只保留当前版本
```

卸载由人在主 Worktree 里执行：共用的 git 钩子立即摘除，主分支保护随之解除，然后像普通仓库一样提交删除的文件。
卸载不删除版本目录和本机共用的 DSH 插件，其他接入的项目不受影响；旧版生成在项目里的 `.harness/dsh-plugin/` 会一并删除。
版本目录被本机所有项目共用，清理前确认没有其他项目锁定着要删的版本，需要保留的用 `--keep` 列出。
