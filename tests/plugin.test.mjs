/**
 * R8: the seodraft plugin for Claude Code, Codex and Cursor, and the sync
 * script that fills its skills from GET /skills.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deadOrigin, loadPackage, sha256, startServer } from "./api-server.mjs";
import { repoRoot } from "./helpers.mjs";
import { syncSkillsDir } from "../src/skills/package.mjs";
import { agentsBlock } from "../src/skills/init.mjs";

const pluginRoot = path.join(repoRoot, "plugins", "seodraft");
const readJson = (...parts) => JSON.parse(fs.readFileSync(path.join(...parts), "utf8"));
const pkg = readJson(repoRoot, "package.json");
const AGENTS = [".claude-plugin", ".codex-plugin", ".cursor-plugin"];

/** Promises and prices the copy must not make. */
const FORBIDDEN = /\brank(s|ed|ing|ings)?\b|\$|€|\bprice|\bpricing|per month|\/mo\b|\bguarantee/i;

function strings(value) {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}

describe("plugin manifests", () => {
  it("R8: each agent's plugin.json names seodraft at the package version", () => {
    for (const dir of AGENTS) {
      const manifest = readJson(pluginRoot, dir, "plugin.json");
      expect(manifest.name, dir).toBe("seodraft");
      expect(manifest.version, dir).toBe(pkg.version);
      expect(String(manifest.description).length, dir).toBeGreaterThan(0);
    }
  });

  it("R8: every file or directory a manifest points at exists in the plugin", () => {
    const codex = readJson(pluginRoot, ".codex-plugin", "plugin.json");
    const cursor = readJson(pluginRoot, ".cursor-plugin", "plugin.json");
    const claude = readJson(pluginRoot, ".claude-plugin", "plugin.json");
    const refs = [
      claude.icon,
      codex.skills,
      codex.mcpServers,
      codex.interface.logo,
      codex.interface.composerIcon,
      cursor.logo,
      cursor.skills,
      cursor.mcpServers,
    ];
    for (const ref of refs) {
      expect(typeof ref).toBe("string");
      expect(fs.existsSync(path.join(pluginRoot, ref)), ref).toBe(true);
    }
    expect(fs.statSync(path.join(pluginRoot, codex.skills)).isDirectory()).toBe(true);
    const icon = fs.readFileSync(path.join(pluginRoot, "assets", "icon.png"));
    expect(icon.subarray(1, 4).toString()).toBe("PNG");
  });

  it("R8: .mcp.json declares the seodraft HTTP server", () => {
    expect(readJson(pluginRoot, ".mcp.json")).toEqual({
      mcpServers: { seodraft: { type: "http", url: "https://seodraft.app/mcp" } },
    });
  });

  it("R8: the marketplace lists the plugin from its directory", () => {
    const market = readJson(repoRoot, ".claude-plugin", "marketplace.json");
    const entry = market.plugins.find((p) => p.name === "seodraft");
    expect(entry).toBeDefined();
    const source = path.join(repoRoot, entry.source);
    expect(readJson(source, ".claude-plugin", "plugin.json").name).toBe("seodraft");
    expect(source).toBe(pluginRoot);
  });

  it("R8: no manifest text promises rankings or names a price", () => {
    const texts = [
      ...AGENTS.flatMap((dir) => strings(readJson(pluginRoot, dir, "plugin.json"))),
      ...strings(readJson(repoRoot, ".claude-plugin", "marketplace.json")),
    ];
    for (const text of texts) expect(text).not.toMatch(FORBIDDEN);
  });

  it("R8: no plugin text says the person approves everything that goes out; that is the workspace's policy", () => {
    const texts = [
      ...AGENTS.flatMap((dir) => strings(readJson(pluginRoot, dir, "plugin.json"))),
      ...strings(readJson(repoRoot, ".claude-plugin", "marketplace.json")),
      agentsBlock([".agents/skills/"]),
    ];
    for (const text of texts) expect(text).not.toMatch(/\byou approve\b|\bapproves? (everything|all|what goes out)\b/i);
    expect(readJson(pluginRoot, ".codex-plugin", "plugin.json").interface.longDescription).toMatch(/approval policy.*workspace/i);
  });
});

describe("sync-plugin-skills", () => {
  let server;
  beforeAll(async () => {
    server = await startServer();
  });
  afterAll(() => server.close());

  function target() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seodraft-plugin-"));
    fs.writeFileSync(path.join(dir, ".gitkeep"), "");
    fs.mkdirSync(path.join(dir, "seodraft-dropped"));
    fs.writeFileSync(path.join(dir, "seodraft-dropped", "SKILL.md"), "old");
    return dir;
  }

  it("R8: sync empties the plugin's skills and refills them from GET /skills, verified", async () => {
    const dir = target();
    await syncSkillsDir({ origin: server.origin, target: dir });
    const expected = { ".gitkeep": "" };
    for (const skill of loadPackage().skills) for (const f of skill.files) expected[`${skill.name}/${f.path}`] = f.content;
    const actual = {};
    for (const rel of fs.readdirSync(dir, { recursive: true })) {
      const abs = path.join(dir, rel);
      if (fs.statSync(abs).isFile()) actual[rel.split(path.sep).join("/")] = fs.readFileSync(abs, "utf8");
    }
    expect(actual).toEqual(expected);
  });

  it("R8: sync rejects a tampered file and leaves the plugin's skills as they were", async () => {
    const dir = target();
    server.state.file = (name, rel) => (rel === "SKILL.md" ? { body: "tampered", etag: `"${sha256("original")}"` } : null);
    try {
      await expect(syncSkillsDir({ origin: server.origin, target: dir })).rejects.toThrow(/hash/);
    } finally {
      server.state.file = () => null;
    }
    expect(fs.readFileSync(path.join(dir, "seodraft-dropped", "SKILL.md"), "utf8")).toBe("old");
    expect(fs.readdirSync(dir).sort()).toEqual([".gitkeep", "seodraft-dropped"]);
  });

  it("R8: the sync script refuses an http origin off this machine, asking for https", async () => {
    // A port nothing listens on: a script that let the origin through fails with 1, not 2, and writes nothing.
    const origin = `http://0.0.0.0:${new URL(await deadOrigin()).port}`;
    const { status, stdout, stderr } = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "sync-plugin-skills.mjs"), "--origin", origin], {
      env: { PATH: process.env.PATH },
      encoding: "utf8",
    });
    expect(status).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toMatch(/https/);
  });
});
