// End-to-end check of --attach: a daemon serves MCP over HTTP and the stdio
// bridge forwards initialize / tools/list / tools/call to it.
import assert from "node:assert";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const server = path.join(here, "server.mjs");

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once("error", reject);
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
});

const port = await freePort();
const daemon = spawn(process.execPath,
  [server, "--no-db", "--url", "http://127.0.0.1:9/events", "--mcp-port", String(port)],
  { stdio: ["ignore", "ignore", "pipe"] });
let daemonErr = "";
daemon.stderr.on("data", (d) => { daemonErr += d; });

const waitHealth = async () => {
  for (let i = 0; i < 150; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/health`); if (r.ok) return true; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};
assert.ok(await waitHealth(), `daemon /health not reachable\n${daemonErr}`);

const invalidJson = await fetch(`http://127.0.0.1:${port}/mcp`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: '{',
});
assert.equal(invalidJson.status, 400, 'malformed JSON is 400');
assert.deepEqual(await invalidJson.json(), { error: 'invalid JSON' });

const oversized = await fetch(`http://127.0.0.1:${port}/mcp`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: ' '.repeat(4 * 1024 * 1024 + 1),
});
assert.equal(oversized.status, 413, 'oversized requests are 413');
assert.deepEqual(await oversized.json(), { error: 'request body too large' });

const internal = await fetch(`http://127.0.0.1:${port}/mcp`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: 'null',
});
assert.equal(internal.status, 500, 'unexpected server errors are 500');
assert.deepEqual(await internal.json(), { error: 'internal server error' });

const bridge = spawn(process.execPath, [server, "--attach", `http://127.0.0.1:${port}`],
  { stdio: ["pipe", "pipe", "pipe"] });
const lines = readline.createInterface({ input: bridge.stdout });
const seen = new Map();
lines.on("line", (l) => { try { const m = JSON.parse(l); if (m.id !== undefined) seen.set(m.id, m); } catch { /* ignore */ } });

const send = (m) => bridge.stdin.write(JSON.stringify(m) + "\n");
send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_db_stats", arguments: {} } });

const waitFor = async (id) => {
  for (let i = 0; i < 150; i++) { if (seen.has(id)) return seen.get(id); await new Promise((r) => setTimeout(r, 100)); }
  return null;
};

const init = await waitFor(1);
assert.ok(init?.result?.serverInfo?.name === "es-net-mcp", "initialize through the bridge");
const list = await waitFor(2);
assert.ok(list?.result && Array.isArray(list.result.tools) && list.result.tools.length > 5, "tools/list through the bridge");
const call = await waitFor(3);
assert.ok(call?.result && Array.isArray(call.result.content), "tools/call through the bridge");

bridge.stdin.end();
await new Promise((resolve) => bridge.on("exit", resolve));
daemon.kill();
await new Promise((resolve) => daemon.on("exit", resolve));
console.log("OK attach tests");
