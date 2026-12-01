# 策略引擎 Shell 门禁修复验收

## 应该发生

- `plan-first` 启用、任务已写方案但还没有授权记录时，写代码被拦：`cat > src/app.js`、`sed -i`、`echo >>`、`rm`、`cp` 与 `node -e "fs.writeFileSync(...)"` 都判 deny，规则为 `plan-before-code`。
- 同一次任务里，写 `docs/changes/**`、（按 `intent.plan.markers` 与 `intent.dir` 算出的）验收清单目录、读取与查询命令、`npm test`/`go test`/`npx tsc --noEmit` 这类不写仓库文件的命令仍然放行。
- 项目把 `intent.plan.markers` 改成别的目录后，该目录随之放行，不需要同时改规则文件。
- `git "stash"`、`git st\ash`、`git "push" origin main`、`git push origin "main"`、`git push origin ma\in` 都判 deny；`git commit -m "docs: 记录 HARNESS_MAIN_BYPASS 的用途"` 判 allow。
- `git push --all`、`git push --mirror`、`git push origin --all`、`git push origin +main`、`git push origin HEAD:main` 判 deny；`git push -u origin feature/main-config`、`git push origin main-feature` 判 allow。
- 命令写 `.git/refs`、`.git/packed-refs`、`.git/config`、`.git/hooks` 判 deny（规则 `git-internals-write`）；读 `.git/config` 与 `git log` 放行。
- `harness check --kind shell --command "echo x > src/app.js"` 在当前目录处于 plan-pending 时与真实钩子给出同样的判定。
- `harness rules` 列出未知 kind、不认识的字段、无法编译的正则、写错的 when 时退出码为 1，并逐条列出问题；配置正常时退出码 0。
- `harness doctor` 的 `project:policy` 一项在规则配置有问题时报失败。
- 内置黄金任务 g07、g08 覆盖以上新增判定，重放全部通过。

## 绝对不能发生

- 拦截只因为无法静态确定目录就误伤读取、测试与构建命令。
- 提交信息或 `--note` 原话里提到 `HARNESS_MAIN_BYPASS` 等开关时被当成使用该开关。
- 项目改过方案目录后，写方案反而被写保护规则拦住。
- 规则配置有问题时让实时拦截整体失败，使所有工具调用都被拒。
