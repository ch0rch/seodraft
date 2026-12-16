/**
 * R6: one CLI command per API operation, read from GET /v1/operations on
 * every invocation, against a local server with a fixed manifest.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { API_KEY, deadOrigin, MANIFEST, runCli, startServer } from "./api-server.mjs";
import { fixtureRoot } from "./helpers.mjs";

let server;
let env;

beforeAll(async () => {
  server = await startServer();
});
afterAll(() => server.close());
beforeEach(() => {
  server.requests.length = 0;
  server.state.workspaces = [{ id: "ws_1", name: "Site", siteUrl: "https://example.com", role: "owner", plan: "paid" }];
  server.state.respond = () => null;
  env = { SEODRAFT_API_URL: server.origin, SEODRAFT_API_KEY: API_KEY };
});

const lastCall = () => server.calls().at(-1);

describe("operations and help", () => {
  it("R6: `operations` lists every operation in the manifest with its scope and description", async () => {
    const { code, stdout } = await runCli(["operations"], { env });
    expect(code).toBe(0);
    for (const op of MANIFEST.data.operations) {
      const line = stdout.split("\n").find((l) => l.startsWith(`${op.name} `));
      expect(line, op.name).toBeDefined();
      expect(line).toContain(op.scope ?? "global");
      expect(line).toContain(op.description);
    }
  });

  it("R6: `<operation> --help` shows flags derived from the input schema and the path", async () => {
    const attention = await runCli(["get_attention", "--help"], { env });
    expect(attention.code).toBe(0);
    expect(attention.stdout).toMatch(/--types .*slot_due\|brief_ready\|check_failed.*repeatable/);
    expect(attention.stdout).toMatch(/--limit <integer>/);
    expect(attention.stdout).toMatch(/--include-done\b/);
    expect(attention.stdout).toMatch(/--since <string>/);
    expect(attention.stdout).toMatch(/--workspace <id>/);

    const memory = await runCli(["save-memory", "--help"], { env });
    expect(memory.stdout).toMatch(/--text <string>.*required/);
    expect(memory.stdout).toMatch(/source .*--json/);
    expect(memory.stdout).not.toMatch(/--source\b/);

    const exported = await runCli(["export_post", "--help"], { env });
    expect(exported.stdout).toMatch(/--post-id <string>.*required/);

    const paid = await runCli(["run_audit", "--help"], { env });
    expect(paid.stdout).toMatch(/paid/i);
    expect(paid.stdout).toMatch(/--idempotency-key/);
  });

  it("R6: an input that is a oneOf of object shapes gets flags for the fields of every shape", async () => {
    const config = { type: "object", properties: { repo: { type: "string" } } };
    const token = { anyOf: [{ type: "string", minLength: 1 }, { type: "null" }] };
    const setDestination = {
      name: "set_destination",
      title: "Set the publishing destination",
      description: "Saves where articles are delivered.",
      scope: "admin",
      auth: "required",
      effects: { readOnly: false, destructive: true, idempotent: true, openWorld: false, paid: false },
      input: {
        oneOf: [
          { type: "object", properties: { kind: { type: "string", const: "github" }, config, token }, required: ["kind", "config"] },
          { type: "object", properties: { kind: { type: "string", const: "sanity" }, config, token }, required: ["kind"] },
        ],
      },
      output: { type: "object", properties: {} },
      method: "PUT",
      path: "/workspaces/{workspaceId}/destination",
    };
    server.state.manifest = { ...MANIFEST, data: { operations: [...MANIFEST.data.operations, setDestination] } };
    try {
      const help = await runCli(["set_destination", "--help"], { env });
      expect(help.code).toBe(0);
      expect(help.stdout).toMatch(/--kind <github\|sanity> +required/);
      expect(help.stdout).toMatch(/--token <string>/);
      expect(help.stdout).toMatch(/one of 2 shapes/);
      expect(help.stdout).toMatch(/config <object>\s+pass in --json/);

      const { code, stderr } = await runCli(["set_destination", "--kind", "sanity", "--token", "t", "--json", '{"config":{"repo":"a/b"}}'], { env });
      expect(stderr).toBe("");
      expect(code).toBe(0);
      expect(lastCall().method).toBe("PUT");
      expect(lastCall().body).toEqual({ kind: "sanity", token: "t", config: { repo: "a/b" } });
    } finally {
      server.state.manifest = MANIFEST;
    }
  });
});

describe("requests", () => {
  it("R6: a GET sends its input in the query, a list as a repeated key, with the key as a Bearer header", async () => {
    const { code, stdout, stderr } = await runCli(
      ["get-attention", "--types", "slot_due", "--types=brief_ready", "--limit", "5", "--include-done", "--since", "2030-01-01"],
      { env },
    );
    expect(stderr).toBe("");
    expect(code).toBe(0);
    const call = lastCall();
    expect(call.method).toBe("GET");
    expect(call.pathname).toBe("/v1/workspaces/ws_1/attention");
    expect(call.query.getAll("types")).toEqual(["slot_due", "brief_ready"]);
    expect(call.query.get("limit")).toBe("5");
    expect(call.query.get("includeDone")).toBe("true");
    expect(call.query.get("since")).toBe("2030-01-01");
    expect(call.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(JSON.parse(stdout)).toEqual({ op: "get_attention", params: { workspaceId: "ws_1" } });
  });

  it("R6: `--flag=false` sends false", async () => {
    await runCli(["get_attention", "--includeDone=false"], { env });
    expect(lastCall().query.get("includeDone")).toBe("false");
  });

  it("R6: a POST sends a JSON body; --json carries the nested object and a flag overrides the same key", async () => {
    const json = JSON.stringify({ kind: "note", text: "from json", source: { url: "https://a.example", quote: "q" } });
    const { code } = await runCli(["save_memory", "--json", json, "--text", "from flag", "--tags", "a", "--tags", "b"], { env });
    expect(code).toBe(0);
    const call = lastCall();
    expect(call.method).toBe("POST");
    expect(call.headers["content-type"]).toMatch(/^application\/json/);
    expect(call.body).toEqual({
      kind: "note",
      text: "from flag",
      tags: ["a", "b"],
      source: { url: "https://a.example", quote: "q" },
    });
  });

  it("R6: --json reads a file with @path and stdin with -", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seodraft-json-"));
    fs.writeFileSync(path.join(dir, "in.json"), JSON.stringify({ kind: "decision", text: "file" }));
    await runCli(["save_memory", "--json", "@in.json"], { env, cwd: dir });
    expect(lastCall().body).toEqual({ kind: "decision", text: "file" });

    await runCli(["save_memory", "--json", "-"], { env, input: JSON.stringify({ kind: "note", text: "stdin" }) });
    expect(lastCall().body).toEqual({ kind: "note", text: "stdin" });
  });

  it("R6: a number flag goes as a number in a body", async () => {
    await runCli(["run_audit", "--url", "https://example.com", "--max-pages", "20"], { env });
    expect(lastCall().body).toEqual({ url: "https://example.com", maxPages: 20 });
  });

  it("R6: path parameters are flags, in either spelling, and are encoded", async () => {
    await runCli(["export_post", "--post-id", "a/b c?", "--format", "md"], { env });
    expect(lastCall().url).toBe("/v1/workspaces/ws_1/posts/a%2Fb%20c%3F/export?format=md");
    await runCli(["export_post", "--postId", "p1"], { env });
    expect(lastCall().params).toEqual({ workspaceId: "ws_1", postId: "p1" });
  });

  it("R6: a DELETE sends no body and uses its path parameters", async () => {
    const { code } = await runCli(["delete_webhook", "--webhook-id", "wh_9"], { env });
    expect(code).toBe(0);
    const call = lastCall();
    expect(call.method).toBe("DELETE");
    expect(call.pathname).toBe("/v1/workspaces/ws_1/webhooks/wh_9");
    expect(call.raw).toBe("");
  });

  it("R6: --idempotency-key travels as the Idempotency-Key header", async () => {
    await runCli(["run_audit", "--url", "https://example.com", "--idempotency-key", "idem-1"], { env });
    expect(lastCall().headers["idempotency-key"]).toBe("idem-1");
  });

  it("R6: a global operation with optional auth runs without a key or a workspace", async () => {
    const { code, stdout } = await runCli(["check_text", "--text", "hello"], { env: { SEODRAFT_API_URL: server.origin } });
    expect(code).toBe(0);
    expect(JSON.parse(stdout).op).toBe("check_text");
    expect(lastCall().headers.authorization).toBeUndefined();
    expect(server.calls().map((c) => c.op)).toEqual(["check_text"]);
  });

  it("R6: --api-url wins over SEODRAFT_API_URL", async () => {
    const dead = await deadOrigin();
    const { code } = await runCli(["check_text", "--text", "x", "--api-url", server.origin], {
      env: { SEODRAFT_API_URL: dead },
    });
    expect(code).toBe(0);
    expect(lastCall().op).toBe("check_text");
  });

  it("R6: a redirect is not followed, so the key and body never reach the URL it names", async () => {
    const elsewhere = await startServer();
    try {
      server.state.respond = (req) => (req.op === "save_memory" ? { status: 307, body: "", headers: { location: `${elsewhere.origin}/v1/workspaces/ws_1/memory` } } : null);
      const { code, stdout, stderr } = await runCli(["save_memory", "--text", "t"], { env });
      expect(code).toBe(1);
      expect(stdout).toBe("");
      expect(JSON.parse(stderr).error.code).toBe("network_error");
      expect(elsewhere.requests).toEqual([]);
    } finally {
      await elsewhere.close();
    }
  });

  it("R6: an http origin off this machine is a usage error that asks for https, before any request", async () => {
    // 0.0.0.0 reaches the local test server, so a CLI that let it through would show up in its log
    // (and fail here, before the example.com case could go out to the network).
    const port = new URL(server.origin).port;
    const cases = [
      [["get_attention"], { ...env, SEODRAFT_API_URL: `http://0.0.0.0:${port}` }],
      [["operations", "--api-url", `http://0.0.0.0:${port}`], env],
      [["get_attention", "--api-url", "http://example.com"], env],
    ];
    for (const [args, caseEnv] of cases) {
      server.requests.length = 0;
      const { code, stdout, stderr } = await runCli(args, { env: caseEnv });
      expect(code, args.join(" ")).toBe(2);
      expect(stdout).toBe("");
      expect(stderr).toMatch(/https/);
      expect(stderr).not.toContain(API_KEY);
      expect(server.requests, args.join(" ")).toEqual([]);
    }
  });

  it("R6: GET /v1/operations is requested without the key", async () => {
    await runCli(["get_attention"], { env });
    const manifestRequest = server.requests.find((r) => r.pathname === "/v1/operations");
    expect(manifestRequest.headers.authorization).toBeUndefined();
  });
});

describe("workspace resolution", () => {
  it("R6: --workspace wins over SEODRAFT_WORKSPACE_ID, which wins over list_workspaces", async () => {
    await runCli(["get_attention", "--workspace", "ws_flag"], { env: { ...env, SEODRAFT_WORKSPACE_ID: "ws_env" } });
    expect(lastCall().params.workspaceId).toBe("ws_flag");
    await runCli(["get_attention"], { env: { ...env, SEODRAFT_WORKSPACE_ID: "ws_env" } });
    expect(lastCall().params.workspaceId).toBe("ws_env");
    expect(server.calls().map((c) => c.op)).toEqual(["get_attention", "get_attention"]);
  });

  it("R6: with no workspace given and exactly one listed, uses it", async () => {
    await runCli(["get_attention"], { env });
    expect(server.calls().map((c) => c.op)).toEqual(["list_workspaces", "get_attention"]);
    expect(lastCall().params.workspaceId).toBe("ws_1");
  });

  it("R6: with several workspaces and none given, fails with code 2 naming their ids", async () => {
    server.state.workspaces = [{ id: "ws_a" }, { id: "ws_b" }];
    const { code, stdout, stderr } = await runCli(["get_attention"], { env });
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("ws_a");
    expect(stderr).toContain("ws_b");
    expect(server.calls().map((c) => c.op)).toEqual(["list_workspaces"]);
  });
});

describe("output and exit codes", () => {
  it("R6: a server error goes to stderr as its JSON body, with code 1 and nothing on stdout", async () => {
    const body = {
      error: { code: "invalid_input", message: "limit is too big", recovery: "Send 50 or less.", details: { path: "limit" } },
      meta: { requestId: "req_x" },
    };
    server.state.respond = () => ({ status: 400, body });
    const { code, stdout, stderr } = await runCli(["get_attention", "--limit", "500"], { env });
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(JSON.parse(stderr)).toEqual(body);
  });

  it("R6: a network failure is a structured network_error with code 1", async () => {
    const { code, stdout, stderr } = await runCli(["get_attention"], {
      env: { ...env, SEODRAFT_API_URL: await deadOrigin() },
    });
    expect(code).toBe(1);
    expect(stdout).toBe("");
    const parsed = JSON.parse(stderr);
    expect(parsed.error.code).toBe("network_error");
    expect(typeof parsed.error.message).toBe("string");
    expect(typeof parsed.error.recovery).toBe("string");
    expect(parsed.meta).toEqual({ requestId: null });
  });

  it("R6: usage errors exit 2 without calling the operation", async () => {
    const cases = [
      [["no_such_operation"], env],
      [["get_attention", "--no-such-flag", "x"], env],
      [["get_attention", "stray"], env],
      [["save_memory", "--json", "{not json"], env],
      [["save_memory", "--json", "[1]"], env],
      [["get_attention", "--json", '{"since":{"nested":true}}'], env],
      [["export_post"], env],
      [["get_attention"], { SEODRAFT_API_URL: server.origin }],
    ];
    for (const [args, caseEnv] of cases) {
      server.requests.length = 0;
      const { code, stdout, stderr } = await runCli(args, { env: caseEnv });
      expect(code, args.join(" ")).toBe(2);
      expect(stdout, args.join(" ")).toBe("");
      expect(stderr.length, args.join(" ")).toBeGreaterThan(0);
      expect(server.calls().filter((c) => c.op !== "list_workspaces"), args.join(" ")).toEqual([]);
    }
  });

  it("R6: a missing key says which variable to set", async () => {
    const { code, stderr } = await runCli(["get_attention"], { env: { SEODRAFT_API_URL: server.origin } });
    expect(code).toBe(2);
    expect(stderr).toContain("SEODRAFT_API_KEY");
  });

  it("R6: the key never reaches stdout, stderr or a file, success or failure", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "seodraft-home-"));
    const outputs = [];
    outputs.push(await runCli(["get_attention"], { env, home }));
    server.state.respond = () => ({ status: 403, body: { error: { code: "forbidden", message: "no", recovery: "", details: {} }, meta: {} } });
    outputs.push(await runCli(["save_memory", "--kind", "note", "--text", "t"], { env, home }));
    outputs.push(await runCli(["get_attention"], { env: { ...env, SEODRAFT_API_URL: await deadOrigin() }, home }));
    outputs.push(await runCli(["get_attention", "--bogus"], { env, home }));
    for (const { stdout, stderr } of outputs) {
      expect(stdout).not.toContain(API_KEY);
      expect(stderr).not.toContain(API_KEY);
    }
    const written = fs.readdirSync(home, { recursive: true });
    for (const rel of written) {
      const abs = path.join(home, rel);
      if (fs.statSync(abs).isFile()) expect(fs.readFileSync(abs, "utf8")).not.toContain(API_KEY);
    }
  });

  it("R6: a local command wins over an operation with the same name", async () => {
    const site = fs.mkdtempSync(path.join(os.tmpdir(), "seodraft-site-"));
    fs.cpSync(fixtureRoot, site, { recursive: true });
    const { code } = await runCli(["audit"], { env, cwd: site });
    expect(code).toBe(0);
    expect(server.requests).toEqual([]);
  });
});

describe("check", () => {
  it("R6: `check <file>` runs the gate locally, with no network, and gives its exit code and output", async () => {
    const env = { SEODRAFT_API_URL: await deadOrigin() };
    for (const file of ["src/content/blog/deterministic-seo-gates.mdx", "src/content/blog/missing-description-post.mdx"]) {
      const args = [file, "--term", "deterministic seo gates"];
      const check = await runCli(["check", ...args], { env, cwd: fixtureRoot });
      const gate = await runCli(["gate", ...args], { env, cwd: fixtureRoot });
      expect(check.code, file).toBe(gate.code);
      expect(check.stdout, file).toBe(gate.stdout);
    }
  });
});
