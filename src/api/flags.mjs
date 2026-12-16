/**
 * Flags of an operation command, derived from its manifest entry: one per
 * path parameter and one per top-level input property whose schema a flag
 * can carry (a scalar, an enum, or a list of those). Everything else enters
 * through `--json`. The CLI converts types so a number reaches the server as
 * a number; it does not validate the contract, the server does.
 */
import fs from "node:fs";
import path from "node:path";
import { pathParamsOf, UsageError } from "./client.mjs";

const SCALAR_TYPES = new Set(["string", "number", "integer", "boolean"]);

export const kebab = (name) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/** A nullable schema (`anyOf: [T, null]`) as its non-null branch. */
function unwrap(schema) {
  const branches = schema?.anyOf ?? schema?.oneOf;
  if (Array.isArray(branches)) {
    const real = branches.filter((b) => b?.type !== "null");
    if (real.length === 1) return { ...real[0], description: schema.description ?? real[0].description };
  }
  if (Array.isArray(schema?.type)) {
    const real = schema.type.filter((t) => t !== "null");
    if (real.length === 1) return { ...schema, type: real[0] };
  }
  return schema ?? {};
}

/** `{ type, values? }` for a schema a flag value can be, or null. */
function scalarOf(raw) {
  const schema = unwrap(raw);
  if (Array.isArray(schema.enum) && schema.enum.every((v) => v === null || typeof v !== "object")) {
    const kinds = new Set(schema.enum.filter((v) => v !== null).map((v) => typeof v));
    return { type: kinds.size === 1 ? [...kinds][0] : "string", values: schema.enum.filter((v) => v !== null) };
  }
  if (schema.const !== undefined && typeof schema.const !== "object") return { type: typeof schema.const, values: [schema.const] };
  if (SCALAR_TYPES.has(schema.type)) return { type: schema.type };
  return null;
}

/** One schema for a property several `oneOf` branches declare: a scalar type they share, enums and consts joined. */
function mergeBranchSchemas(schemas) {
  const description = schemas.map((s) => unwrap(s).description).find(Boolean);
  const scalars = schemas.map(scalarOf);
  if (scalars.every((s) => s && s.type === scalars[0].type)) {
    const values = scalars.every((s) => s.values) ? [...new Set(scalars.flatMap((s) => s.values))] : undefined;
    return { type: scalars[0].type, ...(values && { enum: values }), description };
  }
  const types = new Set(schemas.map((s) => unwrap(s).type));
  return { ...(types.size === 1 && { type: [...types][0] }), description };
}

/**
 * The input as one object schema: `{ properties, required, variants }`. An
 * input that is a `oneOf`/`anyOf` of object shapes (set_destination's github
 * or sanity) has the union of their properties; a property is required only
 * when every shape requires it. `variants` is the number of shapes, or 0.
 */
function inputShape(input) {
  const branches = input?.oneOf ?? input?.anyOf;
  if (input?.properties || !Array.isArray(branches)) {
    return { properties: input?.properties ?? {}, required: new Set(input?.required ?? []), variants: 0 };
  }
  const objects = branches.filter((b) => b?.properties);
  const byKey = new Map();
  for (const branch of objects) {
    for (const [key, schema] of Object.entries(branch.properties)) {
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(schema);
    }
  }
  const properties = Object.fromEntries([...byKey].map(([key, schemas]) => [key, mergeBranchSchemas(schemas)]));
  const required = new Set([...byKey.keys()].filter((key) => objects.every((b) => b.required?.includes(key))));
  return { properties, required, variants: objects.length };
}

/**
 * The command's flags: `{ key, flag, type, values?, list, required, description, path }`
 * for those a flag carries, `jsonOnly` for properties only `--json` can, and
 * `variants`, the number of alternative input shapes (0 for a plain object).
 */
export function flagSpecs(op) {
  const specs = [];
  for (const name of pathParamsOf(op)) {
    if (name === "workspaceId") continue; // --workspace, resolved separately
    specs.push({ key: name, flag: kebab(name), type: "string", list: false, required: true, description: "", path: true });
  }
  const { properties, required, variants } = inputShape(op.input);
  const jsonOnly = [];
  for (const [key, raw] of Object.entries(properties)) {
    const schema = unwrap(raw);
    const scalar = scalarOf(schema);
    const items = schema.type === "array" ? scalarOf(schema.items) : null;
    const spec = { key, flag: kebab(key), required: required.has(key), description: schema.description ?? "", path: false };
    if (scalar) specs.push({ ...spec, ...scalar, list: false });
    else if (items) specs.push({ ...spec, ...items, list: true });
    else jsonOnly.push({ key, type: schema.type ?? "value", required: spec.required, description: spec.description });
  }
  return { specs, jsonOnly, variants };
}

const NUMBER = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;

function convert(value, type) {
  if ((type === "number" || type === "integer") && NUMBER.test(value)) return Number(value);
  if (type === "boolean" && (value === "true" || value === "false")) return value === "true";
  return value;
}

function readJson(value, cwd) {
  let text;
  if (value === "-") text = fs.readFileSync(0, "utf8");
  else if (value.startsWith("@")) {
    const file = path.resolve(cwd, value.slice(1));
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (error) {
      throw new UsageError(`--json: cannot read ${value.slice(1)}: ${error.code ?? error.message}`);
    }
  } else text = value;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new UsageError(`--json: not valid JSON (${error.message})`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new UsageError("--json: expected a JSON object");
  return parsed;
}

const OPTIONS = {
  "api-url": "apiUrl",
  workspace: "workspace",
  "workspace-id": "workspace",
  workspaceId: "workspace",
  "idempotency-key": "idempotencyKey",
  json: "json",
};

/**
 * Parse an operation command's arguments into
 * `{ help, options: { apiUrl, workspace, idempotencyKey }, params, input }`.
 * `params` holds the path parameters; `input` the rest, flags over `--json`.
 */
export function parseOperationArgs(op, args, { cwd = process.cwd() } = {}) {
  const { specs } = flagSpecs(op);
  const byFlag = new Map();
  for (const spec of specs) {
    byFlag.set(spec.flag, spec);
    byFlag.set(spec.key, spec);
  }
  const options = {};
  const values = {};
  let help = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (!arg.startsWith("--") || arg === "--") throw new UsageError(`unexpected argument "${arg}"; every input is a --flag`);
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    const option = OPTIONS[name];
    const spec = option ? null : byFlag.get(name);
    if (!option && !spec) throw new UsageError(`${op.name} has no flag --${name}; see \`seodraft ${op.name} --help\``);

    let value;
    if (spec?.type === "boolean" && !spec.list) value = inline ?? "true";
    else {
      value = inline ?? args[++i];
      if (value === undefined) throw new UsageError(`--${name} needs a value`);
    }

    if (option) options[option] = value;
    else if (spec.list) (values[spec.key] ??= []).push(convert(value, spec.type));
    else values[spec.key] = convert(value, spec.type);
  }

  const json = options.json === undefined ? {} : readJson(options.json, cwd);
  delete options.json;
  const merged = { ...json, ...values };
  const params = {};
  for (const name of pathParamsOf(op)) {
    if (name === "workspaceId") {
      if (options.workspace === undefined && typeof merged.workspaceId === "string") options.workspace = merged.workspaceId;
      delete merged.workspaceId;
      continue;
    }
    if (merged[name] !== undefined) params[name] = String(merged[name]);
    delete merged[name];
  }
  return { help, options, params, input: merged };
}

function effectsOf(op) {
  const names = { readOnly: "read-only", destructive: "destructive", idempotent: "idempotent", openWorld: "open-world", paid: "paid" };
  return Object.entries(names)
    .filter(([key]) => op.effects?.[key])
    .map(([, label]) => label);
}

function table(rows) {
  const width = Math.max(0, ...rows.map(([left]) => left.length));
  return rows.map(([left, right]) => `  ${right ? left.padEnd(width) + "  " + right : left}`.trimEnd()).join("\n");
}

/** `seodraft <operation> --help`. */
export function helpText(op) {
  const { specs, jsonOnly, variants } = flagSpecs(op);
  const takesWorkspace = pathParamsOf(op).includes("workspaceId");
  const lines = [`seodraft ${op.name} — ${op.title}`, "", op.description, ""];
  const facts = [`scope: ${op.scope ?? "global"}`, `auth: ${op.auth}`, ...effectsOf(op)];
  lines.push(`  ${op.method} /v1${op.path}`, `  ${facts.join(" · ")}`, "");

  const rows = [];
  if (takesWorkspace) rows.push(["--workspace <id>", "default: SEODRAFT_WORKSPACE_ID, else your only workspace"]);
  for (const spec of specs) {
    const shape = spec.type === "boolean" && !spec.list ? `--${spec.flag}[=false]` : `--${spec.flag} <${spec.values ? spec.values.join("|") : spec.type}>`;
    const notes = [spec.required && "required", spec.list && "repeatable", spec.description].filter(Boolean).join("; ");
    rows.push([shape, notes]);
  }
  if (rows.length) lines.push("Flags:", table(rows), "");
  if (variants) lines.push(`The input is one of ${variants} shapes: a field is marked required only when every shape needs it, and the server checks the rest.`, "");
  if (jsonOnly.length) {
    lines.push("Input only --json can carry:");
    lines.push(table(jsonOnly.map((p) => [`${p.key} <${p.type}>`, [p.required && "required", "pass in --json", p.description].filter(Boolean).join("; ")])));
    lines.push("");
  }
  const options = [["--json <object|@file|->", "input as a JSON object; a flag overrides the same key"]];
  if (!op.effects?.readOnly) options.push(["--idempotency-key <value>", "sent as the Idempotency-Key header"]);
  options.push(["--api-url <url>", "default: SEODRAFT_API_URL, else https://seodraft.app"]);
  lines.push("Options:", table(options), "");
  if (op.auth !== "optional") lines.push("Needs SEODRAFT_API_KEY.", "");
  return lines.join("\n");
}

/** `seodraft operations`: name, scope and description, one per line. */
export function operationsText(operations) {
  const nameWidth = Math.max(...operations.map((op) => op.name.length));
  const scopeWidth = Math.max(...operations.map((op) => (op.scope ?? "global").length));
  return operations
    .map((op) => `${op.name.padEnd(nameWidth)}  ${(op.scope ?? "global").padEnd(scopeWidth)}  ${op.description}`)
    .join("\n")
    .concat("\n");
}
