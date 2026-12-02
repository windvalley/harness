import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { git, sh, writeReview } from "./helpers.mjs";
import { GITHUB, GITLAB, extend, fakePlatform, output, remoteRef, setup, submitRecord, task, withRemote } from "./delivery-shared.mjs";

describe("harness submit", () => {
  test("R3 R4 X9 推送核对过的提交并创建 PR，描述写明门禁结果，不在平台上合并", () => {
    const repo = setup({ delivery: GITHUB });
    const remote = withRemote(repo);
    const platform = fakePlatform(repo);
    const head = task(repo);
    const base = git(repo.root, "rev-parse", "main");
    const result = repo.cli("submit", "--branch", "task/a");
    assert.equal(result.status, 0, output(result));
    assert.equal(remoteRef(remote, "refs/heads/task/a"), head);
    assert.equal(remoteRef(remote, "refs/heads/main"), base, "远程主分支不变");
    const items = platform.items();
    assert.equal(items.length, 1);
    assert.equal(items[0].head, "task/a");
    assert.equal(items[0].base, "main");
    const body = items[0].body;
    assert.match(body, /<!-- harness:submit:start -->/);
    assert.ok(body.includes(head), "描述写明任务提交");
    assert.ok(body.includes(base), "描述写明目标主分支提交");
    assert.match(body, /验证/);
    assert.match(body, /approve/);
    assert.match(body, /- 评审者: 未记录/, "评审记录里没有评审者信息时写未记录");
    assert.match(result.stdout, /https:\/\/github\.example\/acme\/demo\/pull\/1/);
    for (const call of platform.calls()) assert.equal(call.args.includes("merge"), false, JSON.stringify(call));
    assert.match(result.stderr, /\[submit\]/);
    assert.equal(result.stderr.includes("[merge]"), false, "submit 的日志不用 merge 的前缀");
  });
  test("命中敏感路径时 submit 要人确认，确认后 PR 描述写明风险确认", () => {
    const repo = setup({ delivery: GITHUB, config: { risk: { paths: [".github/workflows/**"], deps: [] } } });
    const remote = withRemote(repo);
    const platform = fakePlatform(repo);
    const head = task(repo, "task/ci", { ".github/workflows/ci.yml": "name: ci\n" });
    const refused = repo.cli("submit", "--branch", "task/ci");
    assert.notEqual(refused.status, 0);
    assert.match(output(refused), /risk_unconfirmed/);
    assert.match(output(refused), /提交前/);
    assert.equal(remoteRef(remote, "refs/heads/task/ci"), null, "没确认时不推送");
    assert.equal(repo.cli("confirm", "--branch", "task/ci", "--yes").status, 0);
    const result = repo.cli("submit", "--branch", "task/ci");
    assert.equal(result.status, 0, output(result));
    assert.equal(remoteRef(remote, "refs/heads/task/ci"), head);
    assert.match(platform.items()[0].body, /- 风险确认: 已由人确认（敏感路径 \.github\/workflows\/ci\.yml）/);
  });
  test("PR 描述和推送里不出现评审用的端点域名，只说明是自定义端点", () => {
    const repo = setup({ delivery: GITHUB });
    const remote = withRemote(repo);
    const platform = fakePlatform(repo);
    const head = task(repo);
    const HOST = "gw.internal.test";
    writeReview(repo, head, "approve", {
      reviewer: { name: "flash", client: "claude", requestedModel: "m", actualModels: ["m"], effort: "high", endpointHost: HOST, endpointFrom: "reviewer" },
      attempts: [{ name: "other", outcome: "failed", reason: `getaddrinfo ENOTFOUND ${HOST}` }, { name: "flash", outcome: "done" }],
    });
    const result = repo.cli("submit", "--branch", "task/a");
    assert.equal(result.status, 0, output(result));
    const body = platform.items()[0].body;
    assert.match(body, /- 评审者: flash \/ claude \/ m \/ effort high \/ 自定义端点，由备选完成/);
    assert.equal(body.includes(HOST), false, "描述里不能有端点域名");
    assert.equal(JSON.stringify(platform.calls()).includes(HOST), false, "发给平台的所有调用里都不能有端点域名");
    assert.equal(sh(remote, "git", ["--git-dir", remote, "log", "--all", "--format=%B"]).stdout.includes(HOST), false, "推送上去的提交里不能有端点域名");
    // 本机日志末尾再写一次评审者摘要，写给用户的汇报照抄这一行，域名只出现在本机输出里。
    const lines = result.stderr.split("\n").filter((line) => line.startsWith("[submit]"));
    assert.match(lines.at(-1), /^\[submit\] 汇报时写一行代码评审的评审者: flash \/ claude \/ m \/ effort high \/ 端点 gw\.internal\.test，由备选完成$/);
  });
  test("R5 已有 MR 时只替换 harness 管理的区块，保留团队写的说明，不新建", () => {
    const repo = setup({ delivery: GITLAB });
    withRemote(repo);
    const platform = fakePlatform(repo);
    task(repo);
    assert.equal(repo.cli("submit", "--branch", "task/a").status, 0);
    platform.edit((state) => {
      state.items[0].body = `团队说明：上线前通知运维\n\n${state.items[0].body}\n\n尾注保留`;
    });
    const next = extend(repo, "task/a", { "src/b.js": "b\n" });
    writeReview(repo, next, "approve");
    const again = repo.cli("submit", "--branch", "task/a");
    assert.equal(again.status, 0, output(again));
    const items = platform.items();
    assert.equal(items.length, 1, "不新建 MR");
    assert.match(items[0].body, /^团队说明：上线前通知运维/);
    assert.match(items[0].body, /尾注保留$/);
    assert.ok(items[0].body.includes(next));
    assert.equal(submitRecord(repo, next).requestHead, next);
    assert.equal(items[0].body.split("<!-- harness:submit:start -->").length, 2, "只有一个管理区块");
    const actions = platform.calls().map((call) => `${call.args[0]} ${call.args[1]}`);
    assert.deepEqual(actions.filter((item) => item !== "mr list"), ["mr create", "mr update"]);
  });
  test("R5 管理区块替换保留区块外的文字", async () => {
    const { matchesManagedSection, replaceManagedSection } = await import("../src/delivery/platform.mjs");
    const section = "<!-- harness:submit:start -->\n新\n<!-- harness:submit:end -->";
    assert.equal(replaceManagedSection("", section), section);
    assert.equal(replaceManagedSection("团队说明", section), `团队说明\n\n${section}`);
    assert.equal(
      replaceManagedSection("前\n<!-- harness:submit:start -->\n旧\n<!-- harness:submit:end -->\n后", section),
      `前\n${section}\n后`,
    );
    assert.equal(matchesManagedSection(`前\n\n${section}\n\n后`, section), true);
    const legacy = section.replace("\n<!-- harness:submit:end -->", "\n\n上次提交时间: 2026-11-18T12:34:56.789Z\n<!-- harness:submit:end -->");
    assert.equal(matchesManagedSection(legacy, section), true);
  });
});
