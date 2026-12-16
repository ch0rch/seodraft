/**
 * HTTP client for the seodraft API (`/v1`) and the skills package
 * (`/skills`). Global `fetch` only: this module ships in the npm package and
 * the package has no runtime dependencies.
 *
 * The API key is a parameter of the one function that sends it, and only
 * ever becomes an `Authorization` header. No error built here quotes a
 * header, so no error can carry it.
 */

export const DEFAULT_ORIGIN = "https://seodraft.app";

/** A mistake in how the CLI was called. Exit code 2, plain text on stderr. */
export class UsageError extends Error {}

/**
 * A failed call, carrying the API's error body
 * (`{ error: { code, message, recovery, details }, meta: { requestId } }`)
 * or one built in that shape for a failure that never got an API answer.
 * Exit code 1, the body as JSON on stderr.
 */
export class ApiError extends Error {
  constructor(body) {
    super(body.error.message);
    this.body = body;
  }
}

function transportError(message, recovery) {
  return new ApiError({ error: { code: "network_error", message, recovery, details: {} }, meta: { requestId: null } });
}

/** Hosts an `http:` origin may name: this machine, where the key never crosses a network. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * `--api-url`, then SEODRAFT_API_URL, then production; no trailing slash.
 * `http:` only for this machine: anywhere else the key would travel in plain text.
 */
export function resolveOrigin(flag, env) {
  const origin = flag || env.SEODRAFT_API_URL || DEFAULT_ORIGIN;
  let url;
  try {
    url = new URL(origin);
  } catch {
    throw new UsageError(`not a URL: ${origin}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new UsageError(`not an http(s) URL: ${origin}`);
  if (url.protocol === "http:" && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new UsageError(`${origin} would send the API key in plain text; use https (http is only for localhost, 127.0.0.1 or [::1])`);
  }
  return url.origin;
}

/** fetch, with every failure to get a response turned into a network_error. */
export async function send(url, init = {}) {
  try {
    return await fetch(url, init);
  } catch (error) {
    const reason = error?.cause?.code ?? error?.cause?.message ?? error?.message ?? "fetch failed";
    throw transportError(
      `Could not reach ${new URL(url).origin}: ${reason}.`,
      "Check the network and SEODRAFT_API_URL (or --api-url), then retry.",
    );
  }
}

/**
 * Read an API answer: `data` on success, an ApiError otherwise. A body that
 * is not the API's JSON (a proxy's HTML page, say) is reported as a
 * network_error, since the API itself never answered.
 */
export async function readApiResponse(response) {
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (response.ok && body && typeof body === "object" && "data" in body) return body.data;
  if (body && typeof body === "object" && body.error && typeof body.error === "object") throw new ApiError(body);
  throw transportError(
    `Unexpected answer from ${new URL(response.url).origin}: HTTP ${response.status}, not an API response.`,
    "Check that SEODRAFT_API_URL (or --api-url) points at the seodraft API.",
  );
}

/** GET /v1/operations: the manifest every operation command is built from. Sent without the key. */
export async function fetchOperations(origin) {
  const data = await readApiResponse(await send(`${origin}/v1/operations`, { headers: { accept: "application/json" } }));
  if (!data || !Array.isArray(data.operations)) {
    throw transportError(`${origin}/v1/operations did not return an operations list.`, "Check SEODRAFT_API_URL.");
  }
  return data.operations;
}

/** Path parameter names of an operation path, in order: `/a/{x}/b/{y}` gives `["x", "y"]`. */
export function pathParamsOf(op) {
  return [...op.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
}

const QUERY_METHODS = new Set(["GET", "DELETE"]);

function queryOf(input) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) {
      if (item === null || typeof item === "object") {
        throw new UsageError(`--${key}: a ${typeof item === "object" && item !== null ? "nested value" : "null"} cannot be sent in the query of a GET or DELETE`);
      }
      query.append(key, String(item));
    }
  }
  const text = query.toString();
  return text ? `?${text}` : "";
}

/**
 * Call one operation. `params` fills the path; `input` goes in the query
 * (GET, DELETE) or a JSON body (POST, PUT, PATCH). Returns `data`.
 * Redirects are not followed: the API never answers with one, and following
 * it would resend the key and body to a URL resolveOrigin never checked
 * (plain http included). A 3xx surfaces as a network_error instead.
 */
export async function callOperation({ origin, op, params = {}, input = {}, key, idempotencyKey }) {
  const pathname = op.path.replace(/\{([^}]+)\}/g, (_m, name) => encodeURIComponent(params[name]));
  const method = op.method.toUpperCase();
  const headers = { accept: "application/json" };
  if (key) headers.authorization = `Bearer ${key}`;
  if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
  let url = `${origin}/v1${pathname}`;
  let body;
  if (QUERY_METHODS.has(method)) {
    url += queryOf(input);
  } else {
    headers["content-type"] = "application/json";
    body = JSON.stringify(input);
  }
  return readApiResponse(await send(url, { method, headers, body, redirect: "manual" }));
}

/**
 * The workspace a call acts on: `--workspace`, then SEODRAFT_WORKSPACE_ID,
 * then the caller's only workspace from list_workspaces. More than one, or
 * none, is a usage error naming what there is.
 */
export async function resolveWorkspace({ origin, operations, key, flag, env }) {
  if (flag) return flag;
  if (env.SEODRAFT_WORKSPACE_ID) return env.SEODRAFT_WORKSPACE_ID;
  const list = operations.find((op) => op.name === "list_workspaces");
  if (!list) throw new UsageError("no workspace given: pass --workspace <id> or set SEODRAFT_WORKSPACE_ID");
  const data = await callOperation({ origin, op: list, key });
  const ids = (data?.workspaces ?? []).map((w) => w.id);
  if (ids.length === 1) return ids[0];
  if (ids.length === 0) throw new UsageError("this key has no workspace: pass --workspace <id> or set SEODRAFT_WORKSPACE_ID");
  throw new UsageError(
    `this key can act on ${ids.length} workspaces (${ids.join(", ")}): pass --workspace <id> or set SEODRAFT_WORKSPACE_ID`,
  );
}
