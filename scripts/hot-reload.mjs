/**
 * Hot-update the installed `git-graph` extension in the running local CodexHost Runtime
 * via the official `codexhost/extensions/update` RPC (zero Host restart required).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(resolve(ROOT, "manifest.json"), "utf8"));
const zipPath = resolve(ROOT, "dist", `${manifest.id}-${manifest.version}.zip`);

function resolveRuntimeConnection() {
  const dataDir = process.env.CODEXHOST_DATA_DIR || join(homedir(), ".codexhost");
  const candidates = [];
  for (const dir of [join(dataDir, "console", "hosts"), join(dataDir, "console-hosts"), join(dataDir, "hosts"), dataDir]) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (!/^host-\d{1,10}\.json$/u.test(name)) continue;
      try {
        const desc = JSON.parse(readFileSync(join(dir, name), "utf8"));
        if (typeof desc.port === "number" && typeof desc.token === "string" && desc.pid) {
          try {
            process.kill(desc.pid, 0);
            candidates.push(desc);
          } catch {
            // Stale descriptor
          }
        }
      } catch {
        // Ignore unreadable descriptor
      }
    }
  }
  candidates.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  if (candidates.length > 0) {
    const active = candidates[0];
    return { endpoint: `http://127.0.0.1:${active.port}`, token: active.token };
  }
  throw new Error(`No running CodexHost console-host descriptor found in ${dataDir}`);
}

async function rpcCall(conn, method, params = {}) {
  const route =
    method === "codexhost/extensions/install" || method === "codexhost/extensions/update"
      ? "/extensions/rpc"
      : "/rpc";
  const res = await fetch(`${conn.endpoint}${route}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${conn.token}`,
    },
    body: JSON.stringify({ method, params: params ?? {} }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) {
    const msg = body.error?.message || `HTTP ${res.status}`;
    throw new Error(`Runtime RPC failed for ${method}: ${msg}`);
  }
  return body.result;
}

const conn = resolveRuntimeConnection();
const list = await rpcCall(conn, "codexhost/extensions/list", {});
const existing = (list.extensions || []).find((item) => item.id === manifest.id);

const source = existsSync(zipPath)
  ? { type: "zip", base64: readFileSync(zipPath).toString("base64") }
  : { type: "localDir", localDir: ROOT };

const oldLegacy = (list.extensions || []).find((item) => item.id === "git-graph" && manifest.id !== "git-graph");
if (oldLegacy) {
  await rpcCall(conn, "codexhost/extensions/uninstall", {
    id: "git-graph",
    expectedDigest: oldLegacy.digest,
  }).catch(() => {});
}

if (existing) {
  const updated = await rpcCall(conn, "codexhost/extensions/update", {
    id: manifest.id,
    expectedDigest: existing.digest,
    source,
  });
  const inst = updated.installation;
  if (inst && !inst.enabled) {
    await rpcCall(conn, "codexhost/extensions/enable", {
      id: manifest.id,
      expectedDigest: inst.digest,
    });
  }
  console.log(
    JSON.stringify({
      action: "updated",
      id: manifest.id,
      version: inst?.manifest?.version ?? manifest.version,
      activationId: inst?.activationId,
      digest: inst?.digest?.slice(0, 16),
      enabled: true,
    }),
  );
} else {
  const installed = await rpcCall(conn, "codexhost/extensions/install", { source });
  const inst = installed.installation;
  await rpcCall(conn, "codexhost/extensions/enable", {
    id: manifest.id,
    expectedDigest: inst?.digest,
  });
  console.log(
    JSON.stringify({
      action: "installed+enabled",
      id: manifest.id,
      version: inst?.manifest?.version ?? manifest.version,
      activationId: inst?.activationId,
      digest: inst?.digest?.slice(0, 16),
      enabled: true,
    }),
  );
}
