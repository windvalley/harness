import { describe, test } from "node:test";
import { setup } from "./hooks-shared.mjs";
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { checkRecord } from "../src/lib/store.mjs";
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
