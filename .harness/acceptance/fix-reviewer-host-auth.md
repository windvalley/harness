# 评审者继承宿主托管登录态修复验收

## 应该发生

- 在 Claude Code 桌面端这类设置了 `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST` 的环境里运行 `harness review` 时，`claude` 评审子进程的环境里不再有 `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST` 与 `CLAUDE_CODE_HOST_AUTH_ENV_VAR`。
- 指定了端点的评审者仍然用自己的 `baseUrl` 与 `apiKey`：评测 settings 里的端点不变，key 只经 `HARNESS_REVIEW_API_KEY` 传入。
- 没有指定端点的评审者仍继承当前环境里的 `ANTHROPIC_BASE_URL` 等路由设置，行为不变。
- `node --test test/reviewers.test.mjs` 全部通过，新增用例在修复前失败、修复后通过。
- 用真实评审者 `harness reviewer test glm-5.3-flash` 与 `deepseek-4.1-flash` 在桌面端环境里实测可用。

## 绝对不能发生

- 评审进程残留宿主托管登录开关，导致 `claude` 报 Not logged in 或让宿主登录态盖过评审者自己的端点与 key。
- 为了通过测试清空或改写评审者文件、环境里的其它变量，或把 key 写进命令行参数、settings 文件与日志。
- 没有指定端点的评审者被误清掉继承来的 `ANTHROPIC_BASE_URL`，改变既有行为。
