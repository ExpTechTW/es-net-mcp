import fs from "node:fs";

// Keys accepted in a JSON config file, with the same meaning as their --flag.
const CONFIG_RULES = {
  url: { type: "string", minLength: 1 },
  ip: { type: "string", minLength: 1 },
  host: { type: "string", minLength: 1 },
  db: { type: "string", minLength: 1 },
  "db-retention-days": { type: "integer", minimum: 0, maximum: 36500 },
  "db-identity": { type: "boolean" },
  redact: { type: "boolean" },
  "history-cap": { type: "integer", minimum: 1, maximum: 1000000 },
  "stall-ms": { type: "integer", minimum: 1000, maximum: 2147483647 },
  "analysis-workers": { type: "integer", minimum: 1, maximum: 8 },
  "analysis-timeout-ms": { type: "integer", minimum: 1000, maximum: 600000 },
};

function typeName(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

function typeMatches(type, value) {
  switch (type) {
    case "string": return typeof value === "string";
    case "integer": return Number.isSafeInteger(value);
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "boolean": return typeof value === "boolean";
    case "array": return Array.isArray(value);
    case "object": return value !== null && typeof value === "object" && !Array.isArray(value);
    default: return true;
  }
}

/**
 * Reads a JSON config file. The value of each key is checked here so a typo
 * fails at startup instead of silently falling back to the default.
 * @param {string} file
 * @returns {Object} parsed config
 */
export function loadConfig(file) {
  if (!fs.existsSync(file)) throw new Error(`Config file not found: ${file}`);
  let config;
  try {
    config = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`Invalid config file ${file}: ${e && e.message || e}`);
  }
  if (!typeMatches("object", config)) throw new Error(`Config file ${file} must contain a JSON object`);
  for (const [key, value] of Object.entries(config)) {
    const rule = CONFIG_RULES[key];
    if (!rule) throw new Error(`Unknown config key: ${key}`);
    if (!typeMatches(rule.type, value)) throw new Error(`Config key ${key} must be a ${rule.type}, got ${typeName(value)}`);
    if (rule.minimum !== undefined && value < rule.minimum) throw new Error(`Config key ${key} must be >= ${rule.minimum}`);
    if (rule.maximum !== undefined && value > rule.maximum) throw new Error(`Config key ${key} must be <= ${rule.maximum}`);
    if (rule.minLength !== undefined && value.length < rule.minLength) throw new Error(`Config key ${key} must not be empty`);
  }
  return config;
}

/**
 * Validates tool arguments against a JSON Schema subset: type (single or list),
 * minimum/maximum, enum, items, required and rejection of properties not
 * declared in the schema. Defaults are applied from the schema.
 * @param {Object} schema - { type: "object", properties, required }
 * @param {Object} args
 * @returns {Object} validated copy with defaults
 */
export function validateArgs(schema, args) {
  if (!schema || !schema.type && !schema.properties) throw new Error("tool has no input schema");
  const input = args == null ? {} : args;
  if (!typeMatches("object", input)) throw new Error(`arguments must be an object, got ${typeName(input)}`);
  const properties = schema.properties || {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  const allowUnknown = schema.additionalProperties === true;
  const out = {};

  for (const key of Object.keys(input)) {
    if (key in properties) continue;
    if (!allowUnknown) throw new Error(`Unknown argument: ${key}`);
    out[key] = input[key];
  }
  for (const key of required) {
    if (input[key] === undefined) throw new Error(`Missing required argument: ${key}`);
  }

  for (const [key, rule] of Object.entries(properties)) {
    let value = input[key];
    if (value === undefined) {
      if (rule.default !== undefined) out[key] = rule.default;
      continue;
    }
    const types = Array.isArray(rule.type) ? rule.type : rule.type ? [rule.type] : [];
    if (types.length && !types.some((t) => typeMatches(t, value))) {
      throw new Error(`${key} must be ${types.join(" or ")}`);
    }
    if (rule.enum && !rule.enum.includes(value)) {
      throw new Error(`${key} must be one of [${rule.enum.join(", ")}]`);
    }
    if (typeof value === "number") {
      if (rule.minimum !== undefined && value < rule.minimum) throw new Error(`${key} must be >= ${rule.minimum}`);
      if (rule.maximum !== undefined && value > rule.maximum) throw new Error(`${key} must be <= ${rule.maximum}`);
      if (rule.exclusiveMinimum !== undefined && value <= rule.exclusiveMinimum) throw new Error(`${key} must be > ${rule.exclusiveMinimum}`);
      if (rule.exclusiveMaximum !== undefined && value >= rule.exclusiveMaximum) throw new Error(`${key} must be < ${rule.exclusiveMaximum}`);
    }
    if (Array.isArray(value) && rule.items && rule.items.type) {
      const itemTypes = Array.isArray(rule.items.type) ? rule.items.type : [rule.items.type];
      value.forEach((item, i) => {
        if (!itemTypes.some((t) => typeMatches(t, item))) throw new Error(`${key}[${i}] must be ${itemTypes.join(" or ")}`);
      });
    }
    out[key] = value;
  }
  return out;
}
