import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { loadConfig, validateArgs } from "./config.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "es-net-config-"));
const file = path.join(dir, "config.json");
const write = (obj, name = "config.json") => {
  const p = path.join(dir, name);
  fs.writeFileSync(p, typeof obj === "string" ? obj : JSON.stringify(obj));
  return p;
};

try {
  // loadConfig: valid values, types and unknown keys
  const good = { url: "http://192.168.1.1/events", redact: false, "db-retention-days": 7, "history-cap": 500 };
  assert.deepEqual(loadConfig(write(good)), good);
  assert.throws(() => loadConfig(write({ "unknown-key": 1 }, "bad.json")), /Unknown config key: unknown-key/);
  assert.throws(() => loadConfig(write({ "history-cap": "many" }, "bad2.json")), /must be a integer/);
  assert.throws(() => loadConfig(write({ "stall-ms": 10 }, "bad3.json")), /must be >= 1000/);
  assert.throws(() => loadConfig(write({ redact: "yes" }, "bad4.json")), /must be a boolean/);
  assert.throws(() => loadConfig(path.join(dir, "missing.json")), /Config file not found/);
  assert.throws(() => loadConfig(write("{not json", "bad5.json")), /Invalid config file/);
  assert.throws(() => loadConfig(write([1, 2], "bad6.json")), /must contain a JSON object/);

  // validateArgs: schema subset used by the MCP tools
  const schema = {
    type: "object",
    properties: {
      frames: { type: "integer", minimum: 1, maximum: 200 },
      from: { type: ["string", "integer"] },
      format: { type: "string", enum: ["csv", "jsonl"] },
      includeWaveform: { type: "boolean" },
      tags: { type: "array", items: { type: "string" } },
      limit: { type: "integer", default: 100 },
    },
    required: ["frames"],
  };
  assert.deepEqual(validateArgs(schema, { frames: 3, from: "2026-01-01T00:00:00Z", tags: ["a"] }),
    { frames: 3, from: "2026-01-01T00:00:00Z", tags: ["a"], limit: 100 });
  assert.deepEqual(validateArgs(schema, { frames: 2, from: 1796993400000, includeWaveform: true }),
    { frames: 2, from: 1796993400000, includeWaveform: true, limit: 100 });
  assert.deepEqual(validateArgs(schema, { frames: 1 }), { frames: 1, limit: 100 });
  assert.deepEqual(validateArgs({ type: "object", properties: {} }, {}), {});
  assert.deepEqual(validateArgs({ type: "object", properties: {} }, undefined), {});

  assert.throws(() => validateArgs(schema, {}), /Missing required argument: frames/);
  assert.throws(() => validateArgs(schema, { frames: "3" }), /frames must be integer/);
  assert.throws(() => validateArgs(schema, { frames: 0 }), /frames must be >= 1/);
  assert.throws(() => validateArgs(schema, { frames: 900 }), /frames must be <= 200/);
  assert.throws(() => validateArgs(schema, { frames: 1, extra: 1 }), /Unknown argument: extra/);
  assert.throws(() => validateArgs(schema, { frames: 1, format: "xml" }), /format must be one of \[csv, jsonl\]/);
  assert.throws(() => validateArgs(schema, { frames: 1, from: 1.5 }), /from must be string or integer/);
  assert.throws(() => validateArgs(schema, { frames: 1, tags: [1] }), /tags\[0\] must be string/);
  assert.throws(() => validateArgs(schema, { frames: 1, includeWaveform: "yes" }), /includeWaveform must be boolean/);
  assert.throws(() => validateArgs({ properties: {} }, "nope"), /arguments must be an object/);
  assert.throws(() => validateArgs(null, {}), /tool has no input schema/);
  assert.throws(() => validateArgs({ type: "object", properties: {}, additionalProperties: false },
    { frames: 1 }), /Unknown argument: frames/);
  assert.deepEqual(validateArgs({ type: "object", properties: {}, additionalProperties: true }, { x: 1 }), { x: 1 });

  console.log("OK config tests");
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
