import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { linkedTask, setup } from "./stop-shared.mjs";
import { CONFIG, git, sh, write } from "./helpers.mjs";
import { captureNotifications } from "./notify-shared.mjs";

function runDshStop(repo, dir, turns = 1) {
  const plugin = join(repo.root, "..", "dsh-plugin", "index.mjs");
  const host = join(repo.root, "..");
  const script = `
    const plugin = await import(process.argv[1]);
    const cwd = process.argv[2];
    const handlers = {};
    const services = { tools: {}, workingDirectory: { async ensure() { return cwd; } } };
    const ctx = new Proxy({ on(event, handler) { handlers[event] = handler; } }, {
      get(target, key) {
        if (key in target) return target[key];
        if (!plugin.inject.includes(key)) throw new Error("没有声明依赖: " + String(key));
        return services[key];
      },
    });
    plugin.apply(ctx);
    const signal = new AbortController().signal;
    const steered = [];
    const agent = (id, header = {}) => ({ id, session: { header: { id, ...header } }, steer: (message) => steered.push({ id, message }) });
    const main = agent("dsh-main");
    const child = agent("dsh-child", { parentSession: "dsh-main", origin: "subagent", delegationDepth: 1 });
    // 子代理替主会话提交，记在主会话名下。
    await handlers["tools/pre-execute"]({ name: "bash", arguments: { command: "cd " + process.argv[3] + " && git commit -m x" }, agent: child, signal }, async () => ({ kind: "allow" }));
    await handlers["agent/turn-stopping"]({ agent: child, turn: 1, signal });
    for (let turn = 1; turn <= Number(process.argv[4]); turn += 1) {
      await handlers["agent/turn-stopping"]({ agent: main, turn, signal });
    }
    console.log(JSON.stringify(steered));
  `;
  const result = sh(host, process.execPath, ["--input-type=module", "-e", script, pathToFileURL(plugin).href, repo.root, dir, String(turns)], repo.env);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

describe("收尾检查的接入", () => {
  test("install 为 Claude Code 与 Codex 写入 Stop 钩子，保留其他工具的 Stop 钩子，uninstall 只摘掉 harness 的", () => {
    const repo = setup();
    const settings = join(repo.root, ".claude/settings.json");
    const claude = JSON.parse(readFileSync(settings, "utf8"));
    assert.equal(claude.hooks.Stop.length, 1);
    assert.match(claude.hooks.Stop[0].hooks[0].command, /\.harness\/bin\/harness" hook --client claude --event stop$/);
    const codex = JSON.parse(readFileSync(join(repo.root, ".codex/hooks.json"), "utf8"));
    assert.match(codex.hooks.Stop[0].hooks[0].command, /hook --client codex --event stop$/);

    claude.hooks.Stop.unshift({ hooks: [{ type: "command", command: "say done" }] });
    writeFileSync(settings, `${JSON.stringify(claude, null, 2)}\n`);
    assert.equal(repo.rawCli("install", "--take-over").status, 0);
    const reinstalled = JSON.parse(readFileSync(settings, "utf8"));
    assert.deepEqual(reinstalled.hooks.Stop.map((entry) => entry.hooks[0].command.includes("--event stop")), [false, true], "其他工具的 Stop 钩子保留，harness 只有一份");

    assert.equal(repo.cli("uninstall").status, 0);
    const after = JSON.parse(readFileSync(settings, "utf8"));
    assert.deepEqual(after.hooks.Stop.map((entry) => entry.hooks[0].command), ["say done"]);
    assert.equal(after.hooks.PreToolUse, undefined);
  });

  test("doctor 报告 Stop 钩子没有接入，以及 Codex 的 Stop 钩子没有信任", () => {
    const repo = setup();
    const settings = join(repo.root, ".claude/settings.json");
    const claude = JSON.parse(readFileSync(settings, "utf8"));
    delete claude.hooks.Stop;
    writeFileSync(settings, `${JSON.stringify(claude, null, 2)}\n`);
    const codexConfig = join(repo.env.CODEX_HOME, "config.toml");
    writeFileSync(codexConfig, readFileSync(codexConfig, "utf8").replace(/\n\[hooks\.state\."[^"]+:stop:0:0"\]\ntrusted_hash = "[^"]+"\n/, "\n"));
    const result = repo.cli("doctor");
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /client:claude: PreToolUse 已接入；收尾检查（Stop）未接入/);
    assert.match(result.stdout, /client:codex: 拦截钩子已信任，收尾检查（Stop）尚未信任/);
  });

  test("DSH 插件记下会话经手的分支，轮次结束时用 steer 让 Agent 接着做；子代理不做收尾检查", () => {
    const repo = setup();
    const dir = linkedTask(repo);
    write(dir, "src/a.js", "a\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "feat(demo): 示例\n\n- 新增文件\n- 补充说明");
    const requests = captureNotifications(repo);
    const steered = runDshStop(repo, dir);
    assert.deepEqual(requests(), [], "拦回继续实施的回合不发通知");
    assert.equal(steered.length, 1, "只有主会话被要求接着做");
    assert.equal(steered[0].id, "dsh-main");
    const message = steered[0].message;
    assert.equal(message.role, "user");
    assert.deepEqual(message.source, { kind: "plugin:harness-guard" });
    assert.match(message.content[0].text, /task\/a：还差 缺验证证据、缺独立评审/);
    assert.match(message.id, /^[0-9a-f-]{36}$/);
  });

  test("DSH 轮次放行等待实施授权时通知一次，子代理与重复 Stop 不再发送", () => {
    const config = { ...CONFIG, intent: { ...CONFIG.intent, plan: { maxLines: 5 } } };
    const policy = { version: 1, presets: ["secrets", "git-safety", "gate-self", "plan-first"], disabled: [], rules: [] };
    const repo = setup({ project: { ".harness/config.json": config, ".harness/policy.json": policy } });
    const requests = captureNotifications(repo);
    const branch = "feat/login";
    const dir = linkedTask(repo, branch);
    write(dir, "docs/changes/login/plan.md", "# 实施方案\n");
    write(dir, "docs/changes/login/contract.md", "## 目标与主要方案\n\n- 登录成功后进入首页\n");
    write(dir, ".harness/acceptance/feat-login.md", "- 登录成功后进入首页\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "docs(login): 交付方案\n\n- 验收清单\n- 实施方案");
    assert.deepEqual(runDshStop(repo, dir, 2), []);
    assert.equal(requests().length, 1);
    const [notice] = requests();
    assert.equal(notice.session, "dsh-main");
    assert.equal(notice.branch, branch);
    assert.match(notice.text, /方案已交，等你同意实施/);
  });

  test("DSH 兼容仅导出 stopCheck 的旧版本，放行不通知且拦截仍 steer", () => {
    const repo = setup();
    const requests = captureNotifications(repo);
    const legacyVersion = "0.9.4";
    const legacy = join(repo.env.HARNESS_STORE, legacyVersion, "src");
    write(legacy, "adapters/index.mjs", 'export function guard() { return { decision: "allow" }; }\n');
    write(legacy, "adapters/dsh.mjs", 'export const dsh = { name: "dsh" };\n');
    write(legacy, "stop/stop.mjs", `
      export function stopCheck() {
        return { decision: "allow", notice: "旧版待人工提示" };
      }
    `);
    const shim = join(repo.root, ".harness/bin/harness");
    writeFileSync(shim, readFileSync(shim, "utf8").replace(/:-[0-9][^}"]*\}/, `:-${legacyVersion}}`));
    assert.deepEqual(runDshStop(repo, repo.root), []);
    assert.deepEqual(requests(), []);
    write(legacy, "stop/stop.mjs", 'export function stopCheck() { return { decision: "block", reason: "旧版收尾提示" }; }\n');
    const [steered] = runDshStop(repo, repo.root);
    assert.equal(steered.id, "dsh-main");
    assert.equal(steered.message.content[0].text, "旧版收尾提示");
    assert.deepEqual(requests(), []);
  });
});
