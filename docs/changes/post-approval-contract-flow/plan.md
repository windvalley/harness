# 授权后契约修订不中断实施

- 验收清单：`.harness/acceptance/feature-post-approval-contract-flow.md`

## 问题

- 已授权后 Agent 改动核心契约（常见是修正必需证据声明），授权立即判定失效：`plan-first` 的写保护重新拦截代码写入，`gate-self` 又禁止 Agent 执行 `--confirm-contract`，任务只能等人处理，实施中断。
- 首次记录授权前不校验必需证据声明，非法声明要等 `verify` 才报错；那时契约已提交，改正就要人重新确认。
- 契约与验收清单模板里的示例声明 `browser-ui` 在多数项目里不存在，Agent 照抄即触发上述链条。

## 目标行为

- 授权材料在授权后变化只影响交付：实施继续，`status` 报 `plan_reconfirm`，`merge`/`submit` 在交付前拒绝并要求人确认。
- 首次记录授权时 `approve` 先校验必需证据声明，不可执行时拒绝并给出正确写法，不写记录。
- 只删除本来不可执行的必需证据声明属于机械修订，不使授权失效，`status` 单独说明。
- 收尾检查在材料待确认时提示用户确认，不按“等人起步”放行，也不冻结实施。
- 规则、模板、文档与生成结果同步。

## 实现

| 步骤 | 改动 | 位置 |
| --- | --- | --- |
| 1 | `approvalState` 增加 `stale` 标记与 `checks` 入参；契约差异只涉及不可执行声明时返回机械修订 | `src/plan/plan.mjs`、`src/lib/acceptance.mjs` |
| 2 | 抽出 `evidenceDefinitionProblems`，首次记录授权前拒绝不可执行声明 | `src/verify/required.mjs`、`src/plan/plan.mjs`、`src/cli.mjs` |
| 3 | 写保护按“无记录”判断，材料变化不再冻结实施 | `src/plan/plan.mjs`、`src/stop/stop.mjs` |
| 4 | `status` 区分 `plan_unapproved` 与 `plan_reconfirm`；`merge`/`submit` 分别报两种拒绝码 | `src/status.mjs`、`src/merge/merge.mjs` |
| 5 | 交接视图、评审来源标签、收尾提示按待确认状态输出 | `src/handoff.mjs`、`src/review/review.mjs`、`src/stop/stop.mjs` |
| 6 | 模板示例改为不可解析的占位；规则与文档同步；重新生成文档 | `assets/`、`docs/` |

## 交付前检查

- `node --test test/plan.test.mjs test/stages.test.mjs test/hooks.test.mjs test/stop.test.mjs test/review.test.mjs test/handoff.test.mjs test/merge.test.mjs test/cli-help.test.mjs test/task-closure.test.mjs test/policy.test.mjs test/risk.test.mjs`
- `npm test`
- `npm run docs:check`
- `git diff --check`

## 风险

- 评审来源新增 `stale`，不进入已确认来源集合，`partial` 判定与 `branch` 一致，不放宽评审。
- 机械修订判定要求声明以外的正文完全一致；拿不到检查定义时保守按契约变化处理。
- 已有测试中“契约变化后写入门禁拦截”的断言按新行为改写，并在验收清单说明这是有意变更。
