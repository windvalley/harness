import { PROJECT_DIR, deliverySettings, gatePaths } from "../lib/config.mjs";
import { matchAny } from "../lib/glob.mjs";
import { git, showBlob } from "../lib/git.mjs";
import { canonical, readRecord, sha256 } from "../lib/store.mjs";

export const CONFIRM_KIND = "confirm";

const SUBJECT_SCHEMA = 1;

/**
 * 确认主体。门禁确认绑定门禁文件内容、交付设置与风险/方案配置的摘要，风险确认绑定命中的敏感路径在合并结果里的内容。
 * 按内容取摘要而不是绑定整棵合并结果 tree：主分支在无关目录前进、分支只改非门禁文件时，已有确认继续有效；
 * 任一被绑定的内容变化都会换一个摘要键，旧确认自然失效。
 */
export function confirmSubjects({ root, project, tree, sensitive = [] }) {
  const entries = treeEntries(root, tree);
  const config = configAt(root, tree);
  const delivery = normalizedDelivery(config);
  const gate = entries
    .filter((entry) => matchAny(entry.path, gatePaths(project)))
    .map(fingerprint)
    .sort(compare);
  const subjectConfig = { risk: config?.risk ?? null, plan: config?.intent?.plan ?? null };
  const gateDigest = sha256(canonical({ schema: SUBJECT_SCHEMA, scope: "gate", gate, delivery, config: subjectConfig }));
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  // 删除的敏感路径也要绑定：否则换个文件再删一次会得到同一个摘要，旧确认被误用。
  const hits = [...new Set(sensitive)]
    .sort()
    .map((path) => (byPath.has(path) ? fingerprint(byPath.get(path)) : [path, "deleted", ""]));
  const riskConfig = project.config?.risk ?? null;
  const riskDigest = sha256(canonical({ schema: SUBJECT_SCHEMA, scope: "risk", config: riskConfig, hits }));
  return {
    gate: { digest: gateDigest, key: `gate-${gateDigest}`, files: gate.map(([path]) => path), delivery, config: subjectConfig },
    risk: { digest: riskDigest, key: `risk-${riskDigest}`, hits: hits.map(([path]) => path), config: riskConfig },
  };
}

export function readDecision(root, key) {
  const found = readRecord(root, CONFIRM_KIND, key);
  if (!found.ok) return { ok: false, reason: found.reason };
  if (found.record.decision !== "approve") return { ok: false, reason: `确认记录的决定是 ${found.record.decision}` };
  return { ok: true, record: found.record };
}

/** 合并结果里全部文件条目；mode 与对象号一起绑定，增删、内容或文件类型变化都会改变摘要。 */
function treeEntries(root, tree) {
  const result = git(root, ["ls-tree", "-r", "-z", tree]);
  if (result.status !== 0) throw new Error(`git ls-tree 失败: ${result.stderr.trim()}`);
  const entries = [];
  for (const item of result.stdout.split("\0")) {
    const tab = item.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, oid] = item.slice(0, tab).split(" ");
    if (!oid) continue;
    entries.push({ mode, type, oid, path: item.slice(tab + 1) });
  }
  return entries;
}

function fingerprint({ path, mode, oid }) {
  return [path, mode, oid];
}

function compare(a, b) {
  return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
}

function configAt(root, tree) {
  const text = showBlob(root, tree, `${PROJECT_DIR}/config.json`);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function normalizedDelivery(config) {
  if (!config) return null;
  try {
    return deliverySettings(config);
  } catch {
    return { invalid: true };
  }
}
