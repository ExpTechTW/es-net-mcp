// stdio <-> HTTP bridge for `--attach` mode.
//
// The recorder and the FDSN service belong in one long-running daemon process.
// An MCP client such as magpie spawns a stdio server on demand, so that entry
// runs this bridge instead: it forwards every JSON-RPC message from stdin to
// the daemon's POST /mcp and writes the daemon's answers (a response plus any
// notifications queued since the previous call) back to stdout. Nothing here
// opens a database, connects to the device or starts another FDSN server.
import readline from "node:readline";

export function bridge({ url, log = () => {} }) {
  const base = String(url).replace(/\/+$/, "");
  let inflight = 0;
  let closed = false;

  const write = (obj) => { process.stdout.write(JSON.stringify(obj) + "\n"); };

  const post = async (msg) => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(msg),
    });
    if (!res.ok) throw new Error(`daemon answered HTTP ${res.status}`);
    const body = await res.json();
    return Array.isArray(body) ? body : [body];
  };

  const handleLine = async (msg) => {
    inflight++;
    try {
      for (const out of await post(msg)) write(out);
    } catch (e) {
      log(`attach: ${e && e.message ? e.message : e}`);
      if (msg.id !== undefined && msg.id !== null) {
        write({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: `es-net daemon unreachable: ${e && e.message ? e.message : e}` } });
      }
    } finally {
      inflight--;
      if (closed && inflight === 0) process.exit(0);
    }
  };

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const text = line.trim();
    if (!text) return;
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    handleLine(msg);
  });
  rl.on("close", () => {
    closed = true;
    if (inflight === 0) process.exit(0);
  });
  process.stdin.on("error", () => {});

  // Probe once so a missing daemon shows up in the client's stderr early.
  return fetch(`${base}/health`)
    .then((r) => r.ok)
    .catch(() => false)
    .then((ok) => log(ok ? `attach: connected to ${base}` : `attach: ${base} not reachable yet`));
}
