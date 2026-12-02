import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PACKAGE_ROOT, git, makeRepo, sh, write } from "./helpers.mjs";
import { packageVersion } from "../src/install/managed.mjs";
import { GITHUB, fakePlatform, register, remoteRef, setDelivery, setup, task, withRemote } from "./delivery-shared.mjs";
describe("配置与默认行为", () => {
  test("R2 远程交付模式下 harness merge 拒绝，主分支不变", () => {
    const repo = setup({ delivery: GITHUB });
    task(repo);
    const before = git(repo.root, "rev-parse", "main");
    const result = repo.cli("merge", "--branch", "task/a");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /delivery_remote/);
    assert.match(result.stderr, /harness submit --branch task\/a/);
    assert.equal(git(repo.root, "rev-parse", "main"), before);
  });

  test("R9 改了交付方式时即使关闭门禁确认也要人工确认；只写出缺省的 local 不要求确认", () => {
    const repo = setup({ config: { governance: { confirmOnGateChange: false, gatePaths: [] } } });
    setDelivery(repo, "chore/explicit-local", { mode: "local" });
    const explicit = repo.cli("merge", "--branch", "chore/explicit-local");
    assert.equal(explicit.status, 0, explicit.stderr);

    setDelivery(repo, "chore/enable", GITHUB);
    const refused = repo.cli("merge", "--branch", "chore/enable");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /gate_change_unconfirmed/);
    assert.match(refused.stderr, /合并前确认一次/);
    assert.match(refused.stderr, /确认后，Agent 可直接继续执行：harness merge --branch chore\/enable/);
    assert.match(refused.stderr, /交付设置/);
    assert.equal(repo.cli("confirm", "--branch", "chore/enable", "--yes").status, 0);
    const merged = repo.cli("merge", "--branch", "chore/enable");
    assert.equal(merged.status, 0, merged.stderr);
  });

  test("R15 init 生成的配置写明本地交付；已有配置的项目 init 与 upgrade 不添加交付设置", () => {
    const fresh = makeRepo({ install: false, project: { ".harness/config.json": null, ".harness/policy.json": null, ".harness/verify.json": null } });
    register(fresh);
    const init = fresh.rawCli("init");
    assert.equal(init.status, 0, init.stderr);
    const generated = JSON.parse(readFileSync(join(fresh.root, ".harness/config.json"), "utf8"));
    assert.deepEqual(generated.delivery, { mode: "local" });
    assert.match(init.stdout, /交付方式: 本地交付（默认）/, "init 说明当前交付方式是默认的本地交付");
    assert.match(init.stdout, /"mode": "remote", "provider": "github"/, "init 给出改为 PR/MR 的写法");
    assert.match(init.stdout, /harness submit --branch/, "init 说明远程交付改用 submit");
    assert.ok(generated.escalate.triggers.includes("同一个问题连续三轮没有解决"), "上报条件与 core.md 的停下条件一致");
    assert.ok(generated.escalate.triggers.includes("交付设置授权范围之外的推送、远程 MR、部署或生产操作"), "上报条件不再把交付设置内的推送列为要上报的情形");
    assert.equal(generated.escalate.triggers.some((item) => /^涉及推送/.test(item)), false);

    const existing = setup();
    const rerun = existing.rawCli("init");
    assert.equal(rerun.status, 0);
    assert.match(rerun.stdout, /要改用 PR\/MR，在任务分支修改 delivery 并经人确认/, "已接入的项目提示切换方式，不再讲接入时怎样选");
    assert.equal(rerun.stdout.includes("在提交接入改动前"), false, rerun.stdout);
    assert.equal(existing.cli("upgrade").status, 0);
    assert.equal("delivery" in JSON.parse(readFileSync(join(existing.root, ".harness/config.json"), "utf8")), false);
  });

  test("R14 托管块、规则与预设提示说明两种交付方式", () => {
    const fresh = makeRepo({ install: false, project: { ".harness/config.json": null, ".harness/policy.json": null, ".harness/verify.json": null } });
    register(fresh);
    assert.equal(fresh.rawCli("init").status, 0);
    const agents = readFileSync(join(fresh.root, "AGENTS.md"), "utf8");
    const block = agents.slice(agents.indexOf("<!-- harness:start -->"), agents.indexOf("<!-- harness:end -->"));
    assert.match(block, /harness merge --branch/);
    assert.match(block, /harness submit --branch/);
    assert.match(block, /harness sync/);
    const rules = readFileSync(join(fresh.root, ".harness/rules/harness.md"), "utf8");
    assert.match(rules, /## 远程交付/);
    assert.match(rules, /harness submit/);
    assert.match(rules, /两种交付方式只能选一种/, "规则写明两种交付方式互斥");
    assert.match(rules, /没有这一段时按本地交付/, "规则写明默认是本地交付");
    assert.match(rules, /远程交付运行 `harness submit --branch <接入分支>`/, "接入流程覆盖远程交付");
    assert.match(rules, /门禁拒绝时/, "规则写明门禁拒绝后怎样修复与何时停下");
    assert.match(block, /未配置时为 `local`/, "托管块写明默认交付方式");
    assert.match(block, /不逐次请示/, "托管块写明交付设置即远程写入授权，不逐次请示");
    assert.match(block, /推标签、强推、在平台上合并、部署与生产操作仍须单独授权/, "托管块写明授权范围之外仍须单独授权");
    assert.match(rules, /### 交付授权/, "规则给出交付授权的定义");
    assert.match(rules, /不由实施授权推导，也不被实施授权替代/);
    assert.match(rules, /不逐次请示/);
    assert.match(rules, /用户在当前对话里明确要求暂不合并/, "交付授权写明用户要求暂不合并时的边界");
    assert.match(rules, /这条优先于上面各项/, "边界优先于交付设置给出的授权");
    for (const code of ["push_rejected", "not_fast_forward", "push_failed", "push_skipped"]) {
      assert.match(rules, new RegExp(code), `规则列出推送相关的停下码 ${code}`);
    }
    assert.match(readFileSync(join(fresh.root, ".harness/rules/core.md"), "utf8"), /远程提交/);
    const safety = JSON.parse(readFileSync(join(PACKAGE_ROOT, "assets/presets/git-safety.json"), "utf8"));
    for (const id of ["main-write-on-branch", "main-ref-plumbing"]) {
      assert.match(safety.rules.find((rule) => rule.id === id).fix, /harness submit/, id);
    }
  });

  test("R12 install --version 只把指定版本装进版本目录，不改项目文件", () => {
    const repo = setup();
    const store = join(repo.root, "..", "fresh-store");
    const entry = join(PACKAGE_ROOT, "bin", "harness.mjs");
    const before = git(repo.root, "status", "--porcelain");
    const installed = sh(repo.root, process.execPath, [entry, "install", "--version", packageVersion()], { ...repo.env, HARNESS_STORE: store });
    assert.equal(installed.status, 0, installed.stderr);
    assert.ok(existsSync(join(store, packageVersion(), "MANIFEST.json")));
    assert.equal(git(repo.root, "status", "--porcelain"), before);

    const missing = sh(repo.root, process.execPath, [entry, "install", "--version", "9.9.9"], { ...repo.env, HARNESS_STORE: store });
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /v9\.9\.9/);
    assert.equal(existsSync(join(store, "9.9.9")), false);
    assert.equal(git(repo.root, "status", "--porcelain"), before);
  });

  test("R13 doctor 在远程交付模式下检查远程与平台命令，主 Worktree 一项说明同步", () => {
    const repo = setup({ delivery: GITHUB });
    const missingRemote = repo.cli("doctor");
    assert.match(missingRemote.stdout, /\[!!\] delivery: .*远程 origin 不存在/);

    withRemote(repo);
    fakePlatform(repo);
    const ready = repo.cli("doctor");
    assert.match(ready.stdout, /\[ok\] delivery: .*github/);
    assert.match(ready.stdout, /main-worktree: .*同步/);

    const local = setup();
    assert.match(local.cli("doctor").stdout, /\[ok\] delivery: 本地交付/);
  });

  test("doctor 可在实施前只读检查已配置平台的访问，默认不发起查询", () => {
    const repo = setup({ delivery: GITHUB });
    const remote = withRemote(repo);
    const platform = fakePlatform(repo);
    repo.cli("doctor");
    assert.deepEqual(platform.calls(), []);

    const check = repo.cli("doctor", "--check-remote");
    assert.match(check.stdout, /\[ok\] delivery: .*已只读验证.*PR/);
    const [read] = platform.calls();
    assert.equal(read.args[1], "list");
    assert.equal(read.args.at(-1), "code.example.com/acme/demo");
    assert.equal(remoteRef(remote, "refs/heads/task/a"), null);

    repo.env.FAKE_PLATFORM_FAIL = "list";
    repo.env.FAKE_PLATFORM_ERROR = "HTTP 401: Unauthorized";
    const denied = repo.cli("doctor", "--check-remote");
    assert.equal(denied.status, 1);
    assert.match(denied.stdout, /\[!!\] delivery:/);
    assert.match(denied.stdout, /gh auth login/);
    assert.deepEqual(platform.calls().map(({ args }) => args[1]), ["list", "list"]);
  });
});
