/**
 * A local stand-in for the seodraft API, for the CLI tests: `node:http` on a
 * random port, a hand-written operations manifest and skills package, and a
 * log of every request it received. Nothing here touches the network.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { repoRoot } from "./helpers.mjs";

export const MANIFEST = JSON.parse(fs.readFileSync(path.join(repoRoot, "tests", "fixtures", "api", "operations.json"), "utf8"));
export const SKILLS_DIR = path.join(repoRoot, "tests", "fixtures", "skills");
export const API_KEY = "sk_test_DO_NOT_LEAK_9f3c1e";

export const sha256 = (content) => createHash("sha256").update(content).digest("hex");
const hashOfLines = (lines) => sha256([...lines].sort().join(""));

function walk(dir, prefix = "") {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory() ? walk(path.join(dir, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`],
    )
    .sort();
}

/** The package as the app serves it: per-file, per-skill and package hashes. */
export function loadPackage(dir = SKILLS_DIR) {
  const skills = fs
    .readdirSync(dir)
    .sort()
    .map((name) => {
      const files = walk(path.join(dir, name)).map((rel) => {
        const content = fs.readFileSync(path.join(dir, name, rel), "utf8");
        return { path: rel, content, hash: sha256(content) };
      });
      return {
        name,
        description: `${name} fixture`,
        version: "2.0.0-test",
        hash: hashOfLines(files.map((f) => `${f.path} ${f.hash}\n`)),
        files,
      };
    });
  return repackage(skills);
}

/** A package made of `skills`, with its package hash. */
export function repackage(skills) {
  const hash = hashOfLines(skills.flatMap((s) => s.files.map((f) => `${s.name}/${f.path} ${f.hash}\n`)));
  return { version: "2.0.0-test", hash, skills };
}

export const WORKSPACE_SKILL = "---\nname: seodraft-workspace\n---\n\n# Workspace skill (fixture)\n";

function send(res, status, body, headers = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(text);
}

function routeOf(manifest, method, pathname) {
  for (const op of manifest.data.operations) {
    if (op.method !== method) continue;
    const names = [];
    const pattern = op.path.replace(/\{([^}]+)\}/g, (_m, name) => {
      names.push(name);
      return "([^/]+)";
    });
    const match = new RegExp(`^/v1${pattern}$`).exec(pathname);
    if (match) return { op, params: Object.fromEntries(names.map((n, i) => [n, decodeURIComponent(match[i + 1])])) };
  }
  return null;
}

/**
 * Start the server. Every option is a seam a test turns to break one thing:
 * `workspaces` is what list_workspaces answers, `pkg` the skills package,
 * `listing(body)` rewrites the GET /skills body, `file(name, rel)` may return
 * `{ status, body, etag }` to override one file, `respond(req)` may answer
 * any /v1 operation call itself.
 */
export async function startServer(options = {}) {
  const state = {
    manifest: MANIFEST,
    workspaces: [{ id: "ws_1", name: "Site", siteUrl: "https://example.com", role: "owner", plan: "paid" }],
    pkg: loadPackage(),
    listing: (body) => body,
    file: () => null,
    respond: () => null,
    workspaceSkill: WORKSPACE_SKILL,
    ...options,
  };
  const requests = [];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url, "http://localhost");
      const raw = Buffer.concat(chunks).toString("utf8");
      const record = { method: req.method, url: req.url, pathname: url.pathname, query: url.searchParams, headers: req.headers, raw };
      record.body = raw ? JSON.parse(raw) : undefined;
      requests.push(record);
      const meta = { requestId: `req_${requests.length}` };

      if (req.method === "GET" && url.pathname === "/v1/operations") return send(res, 200, state.manifest);

      if (req.method === "GET" && url.pathname === "/skills") {
        const body = {
          version: state.pkg.version,
          hash: state.pkg.hash,
          skills: state.pkg.skills.map(({ name, description, version, hash, files }) => ({
            name,
            description,
            version,
            hash,
            files: files.map((f) => f.path),
            url: `http://${req.headers.host}/skills/${name}/SKILL.md`,
          })),
        };
        return send(res, 200, state.listing(body), { etag: `"${state.pkg.hash}"` });
      }

      const skillFile = /^\/skills\/([^/]+)\/(.+)$/.exec(url.pathname);
      if (req.method === "GET" && skillFile) {
        const name = decodeURIComponent(skillFile[1]);
        const rel = skillFile[2].split("/").map(decodeURIComponent).join("/");
        const override = state.file(name, rel);
        if (override) {
          res.writeHead(override.status ?? 200, override.etag ? { etag: override.etag } : {});
          return res.end(override.body ?? "");
        }
        const file = state.pkg.skills.find((s) => s.name === name)?.files.find((f) => f.path === rel);
        if (!file) {
          res.writeHead(404, { "content-type": "text/plain" });
          return res.end("Not found");
        }
        res.writeHead(200, { etag: `"${file.hash}"`, "content-type": "text/markdown; charset=utf-8" });
        return res.end(file.content);
      }

      const route = routeOf(state.manifest, req.method, url.pathname);
      if (!route) return send(res, 404, { error: { code: "not_found", message: "No such route.", recovery: "", details: {} }, meta });
      record.op = route.op.name;
      record.params = route.params;

      if (route.op.auth === "required" && req.headers.authorization !== `Bearer ${API_KEY}`) {
        return send(res, 401, {
          error: { code: "unauthenticated", message: "Send a valid API key.", recovery: "Set SEODRAFT_API_KEY.", details: {} },
          meta,
        });
      }
      const custom = state.respond(record);
      if (custom) return send(res, custom.status ?? 200, custom.body, custom.headers);
      if (route.op.name === "list_workspaces") return send(res, 200, { data: { workspaces: state.workspaces }, meta });
      if (route.op.name === "get_workspace_skill") {
        const content = state.workspaceSkill;
        return send(res, 200, { data: { name: "seodraft-workspace", version: "2.0.0-test", hash: sha256(content), content }, meta });
      }
      return send(res, 200, { data: { op: route.op.name, params: route.params }, meta });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    state,
    requests,
    calls: () => requests.filter((r) => r.op),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** An origin nothing listens on: a port that was free a moment ago. */
export async function deadOrigin() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return `http://127.0.0.1:${port}`;
}

/**
 * Run the real CLI in a child process, asynchronously so the in-process
 * server keeps answering. The environment is built from scratch: the
 * developer's own SEODRAFT_* variables never leak into a test.
 */
export function runCli(args, { env = {}, cwd, input, home } = {}) {
  const homeDir = home ?? fs.mkdtempSync(path.join(os.tmpdir(), "seodraft-home-"));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(repoRoot, "bin", "seodraft.mjs"), ...args], {
      cwd: cwd ?? homeDir,
      env: { PATH: process.env.PATH, HOME: homeDir, USERPROFILE: homeDir, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input ?? "");
  });
}
