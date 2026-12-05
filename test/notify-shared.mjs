import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** 用 Node 预加载器记录真实 CLI 入口发出的请求，整个夹具不使用网络。 */
export function captureNotifications(repo) {
  const log = join(repo.root, "..", "notify-requests.jsonl");
  const preload = join(repo.root, "..", "notify-fetch.mjs");
  writeFileSync(repo.env.HARNESS_NOTIFY_FILE, JSON.stringify({
    version: 1, enabled: true, channels: [{ name: "test", kind: "webhook", url: "https://notify.example.test/hook" }],
  }));
  writeFileSync(preload, `
    import { appendFileSync } from "node:fs";
    globalThis.fetch = async (url, options) => {
      appendFileSync(${JSON.stringify(log)}, JSON.stringify({ url, ...JSON.parse(options.body) }) + "\\n");
      if (process.env.HARNESS_TEST_NOTIFY_FAIL === "1") throw new Error("fake-webhook-secret");
      return new Response(null, { status: 204 });
    };
  `);
  repo.env.NODE_OPTIONS = `${repo.env.NODE_OPTIONS ?? process.env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(preload).href}`.trim();
  return () => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}
