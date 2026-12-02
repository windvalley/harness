import { describe, test } from "node:test";
import { strict as assert } from "node:assert";
describe("记录类别与密钥轮换的影响面", () => {
  test("attestation 与 submit 记录被计入 key status 的扫描范围", async () => {
    const { RECORD_KINDS } = await import("../src/lib/store.mjs");
    assert.ok(RECORD_KINDS.includes("attestation"), "外部证据也是签名记录，轮换密钥同样失效");
    assert.ok(RECORD_KINDS.includes("submit"), "远程提交记录也是签名记录");
  });
});
