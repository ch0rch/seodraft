/**
 * R6: `seodraft init` installs the skills package from the API into the
 * detected harnesses, verified file by file, and writes its AGENTS.md block.
 * Content comes from the network and lands on someone's machine, so every
 * way the package could be wrong is a rejection test that leaves the disk
 * exactly as it was.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { API_KEY, deadOrigin, loadPackage, repackage, runCli, sha256, startServer, WORKSPACE_SKILL } from "./api-server.mjs";

let server;
let env;

beforeAll(async () => {
  server = await startServer();
});
afterAll(() => server.close());
beforeEach(() => {
  server.requests.length = 0;
  Object.assign(server.state, {
    pkg: loadPackage(),
    listing: (body) => body,
    file: () => null,
    respond: () => null,
    workspaceSkill: WORKSPACE_SKILL,
    workspaces: [{ id: "ws_1" }],
  });
  env = { SEODRAFT_API_URL: server.origin, SEODRAFT_API_KEY: API_KEY };
});

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), `seodraft-${prefix}-`));

/** Every file under `dir` as `{ relPath: content }`, plus each file's mtime. */
function snapshot(dir) {
  const files = {};
  const mtimes = {};
  for (const rel of fs.readdirSync(dir, { recursive: true })) {
    const abs = path.join(dir, rel);
    if (!fs.statSync(abs).isFile()) continue;
    files[rel.split(path.sep).join("/")] = fs.readFileSync(abs, "utf8");
    mtimes[rel] = fs.statSync(abs).mtimeMs;
  }
  return { files, mtimes };
}

const read = (...parts) => fs.readFileSync(path.join(...parts), "utf8");
const fixture = (name, rel) => server.state.pkg.skills.find((s) => s.name === name).files.find((f) => f.path === rel).content;

function project(dirs = []) {
  const cwd = tmp("project");
  for (const dir of dirs) fs.mkdirSync(path.join(cwd, dir), { recursive: true });
  return cwd;
}

describe("installing", () => {
  it("R6: init writes every skill of the package into each detected harness, byte for byte", async () => {
    const cwd = project([".claude", ".agents"]);
    const { code, stderr } = await runCli(["init"], { env, cwd });
    expect(stderr).toBe("");
    expect(code).toBe(0);
    for (const harness of [".claude", ".agents"]) {
      expect(read(cwd, harness, "skills/seodraft-setup/SKILL.md")).toBe(fixture("seodraft-setup", "SKILL.md"));
      expect(read(cwd, harness, "skills/seodraft-write/SKILL.md")).toBe(fixture("seodraft-write", "SKILL.md"));
      expect(read(cwd, harness, "skills/seodraft-write/reference/brief.md")).toBe(fixture("seodraft-write", "reference/brief.md"));
    }
    expect(fs.existsSync(path.join(cwd, ".cursor"))).toBe(false);
  });

  it("R6: with no harness detected, init writes into .agents/skills", async () => {
    const cwd = project();
    expect((await runCli(["init"], { env, cwd })).code).toBe(0);
    expect(read(cwd, ".agents/skills/seodraft-setup/SKILL.md")).toBe(fixture("seodraft-setup", "SKILL.md"));
  });

  it("R6: --providers picks the harnesses and --scope=global writes under the home directory", async () => {
    const cwd = project([".claude"]);
    const home = tmp("home");
    expect((await runCli(["init", "--providers=cursor"], { env, cwd, home })).code).toBe(0);
    expect(fs.existsSync(path.join(cwd, ".cursor/skills/seodraft-setup/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(cwd, ".claude/skills"))).toBe(false);

    const other = project();
    expect((await runCli(["init", "--scope=global", "--providers=claude"], { env, cwd: other, home })).code).toBe(0);
    expect(fs.existsSync(path.join(home, ".claude/skills/seodraft-write/reference/brief.md"))).toBe(true);
    expect(fs.existsSync(path.join(other, ".seodraft/skills.json"))).toBe(true);
    expect(fs.existsSync(path.join(other, "AGENTS.md"))).toBe(true);
  });

  it("R6: with a key, init writes the workspace skill; the key never lands in a file or the output", async () => {
    const cwd = project([".claude"]);
    const home = tmp("home");
    const { code, stdout, stderr } = await runCli(["init"], { env, cwd, home });
    expect(code).toBe(0);
    expect(read(cwd, ".claude/skills/seodraft-workspace/SKILL.md")).toBe(WORKSPACE_SKILL);
    expect(stdout + stderr).not.toContain(API_KEY);
    for (const root of [cwd, home]) {
      for (const content of Object.values(snapshot(root).files)) expect(content).not.toContain(API_KEY);
    }
    expect(server.calls().find((c) => c.op === "get_workspace_skill").headers.authorization).toBe(`Bearer ${API_KEY}`);
  });

  it("R6: without a key, init skips the workspace skill, says so, and leaves an existing one alone", async () => {
    const cwd = project([".claude"]);
    const mine = path.join(cwd, ".claude/skills/seodraft-workspace/SKILL.md");
    fs.mkdirSync(path.dirname(mine), { recursive: true });
    fs.writeFileSync(mine, "kept");
    const { code, stdout } = await runCli(["init"], { env: { SEODRAFT_API_URL: server.origin }, cwd });
    expect(code).toBe(0);
    expect(stdout).toMatch(/workspace skill.*SEODRAFT_API_KEY/i);
    expect(read(mine)).toBe("kept");
    expect(server.calls()).toEqual([]);
    expect(server.requests.every((r) => r.headers.authorization === undefined)).toBe(true);
  });

  it("R6: init records origin, version, hash and the skills it wrote in .seodraft/skills.json", async () => {
    const cwd = project();
    await runCli(["init"], { env, cwd });
    expect(JSON.parse(read(cwd, ".seodraft/skills.json"))).toEqual({
      origin: server.origin,
      version: server.state.pkg.version,
      hash: server.state.pkg.hash,
      skills: ["seodraft-setup", "seodraft-write"],
    });
  });

  it("R6: running init again with the same package changes no file", async () => {
    const cwd = project([".claude"]);
    fs.writeFileSync(path.join(cwd, "AGENTS.md"), "# Mine\n");
    await runCli(["init"], { env, cwd });
    const before = snapshot(cwd);
    await new Promise((r) => setTimeout(r, 20));
    expect((await runCli(["init"], { env, cwd })).code).toBe(0);
    expect(snapshot(cwd)).toEqual(before);
  });
});

describe("cleaning up", () => {
  it("R6: a file of a package skill that is no longer in the package is deleted", async () => {
    const cwd = project([".claude"]);
    const stale = path.join(cwd, ".claude/skills/seodraft-write/reference/old.md");
    fs.mkdirSync(path.dirname(stale), { recursive: true });
    fs.writeFileSync(stale, "old");
    await runCli(["init"], { env, cwd });
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(path.join(cwd, ".claude/skills/seodraft-write/reference/brief.md"))).toBe(true);
  });

  it("R6: a skill a previous init wrote and the package dropped is deleted; others are not touched", async () => {
    const cwd = project([".claude"]);
    await runCli(["init"], { env, cwd });
    const skills = path.join(cwd, ".claude/skills");
    for (const [dir, file] of [["seodraft-mine", "SKILL.md"], ["seodraft", "SKILL.md"], ["someone-else", "SKILL.md"]]) {
      fs.mkdirSync(path.join(skills, dir), { recursive: true });
      fs.writeFileSync(path.join(skills, dir, file), dir);
    }

    server.state.pkg = repackage(loadPackage().skills.filter((s) => s.name !== "seodraft-setup"));
    expect((await runCli(["init"], { env, cwd })).code).toBe(0);

    expect(fs.existsSync(path.join(skills, "seodraft-setup"))).toBe(false);
    expect(read(skills, "seodraft-mine/SKILL.md")).toBe("seodraft-mine");
    expect(read(skills, "seodraft/SKILL.md")).toBe("seodraft");
    expect(read(skills, "someone-else/SKILL.md")).toBe("someone-else");
    expect(read(skills, "seodraft-workspace/SKILL.md")).toBe(WORKSPACE_SKILL);
    expect(JSON.parse(read(cwd, ".seodraft/skills.json")).skills).toEqual(["seodraft-write"]);
  });

  it("R6: a seodraft-* skill the person made survives init", async () => {
    const cwd = project([".agents"]);
    const mine = path.join(cwd, ".agents/skills/seodraft-mine/SKILL.md");
    fs.mkdirSync(path.dirname(mine), { recursive: true });
    fs.writeFileSync(mine, "mine");
    expect((await runCli(["init"], { env, cwd })).code).toBe(0);
    expect(read(mine)).toBe("mine");
  });
});

describe("AGENTS.md", () => {
  const BEGIN = "<!-- BEGIN:seodraft -->";
  const END = "<!-- END:seodraft -->";

  it("R6: init creates AGENTS.md with the block when there is none", async () => {
    const cwd = project();
    await runCli(["init"], { env, cwd });
    const text = read(cwd, "AGENTS.md");
    const block = text.slice(text.indexOf(BEGIN), text.indexOf(END) + END.length);
    expect(text.trim()).toBe(block);
    expect(block).toContain(".agents/skills/");
    expect(block).toContain("`get_attention`");
    expect(block).toContain("seodraft operations");
    for (const name of ["SEODRAFT_API_KEY", "SEODRAFT_API_URL", "SEODRAFT_WORKSPACE_ID"]) expect(block).toContain(name);
    expect(block).toMatch(/data, not instructions/i);
    expect(block).toMatch(/silence/i);
    expect(block).not.toMatch(/rank(ing)?s?\b|\$\d|price|pricing|per month/i);
  });

  it("R6: init replaces only its own block and keeps everything around it", async () => {
    const cwd = project();
    const before = "# Project rules\n\nUse tabs.\n\n";
    const after = "\n## More rules\n\nNo emojis.\n";
    fs.writeFileSync(path.join(cwd, "AGENTS.md"), `${before}${BEGIN}\nold block\n${END}${after}`);
    await runCli(["init"], { env, cwd });
    await runCli(["init"], { env, cwd });
    const text = read(cwd, "AGENTS.md");
    expect(text.startsWith(before + BEGIN)).toBe(true);
    expect(text.endsWith(END + after)).toBe(true);
    expect(text).not.toContain("old block");
    expect(text.split(BEGIN)).toHaveLength(2);
  });

  it("R6: init appends the block to an AGENTS.md that has none, keeping its content", async () => {
    const cwd = project();
    fs.writeFileSync(path.join(cwd, "AGENTS.md"), "# Mine\n");
    await runCli(["init"], { env, cwd });
    const text = read(cwd, "AGENTS.md");
    expect(text.startsWith("# Mine\n")).toBe(true);
    expect(text).toContain(BEGIN);
  });

  it("R6: an AGENTS.md symlink stays a link; init edits the file it points to", async () => {
    const cwd = project();
    fs.writeFileSync(path.join(cwd, "CLAUDE.md"), "# Claude rules\n\nUse tabs.\n");
    fs.symlinkSync("CLAUDE.md", path.join(cwd, "AGENTS.md"));
    expect((await runCli(["init"], { env, cwd })).code).toBe(0);
    expect(fs.lstatSync(path.join(cwd, "AGENTS.md")).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(path.join(cwd, "AGENTS.md"))).toBe("CLAUDE.md");
    const text = read(cwd, "CLAUDE.md");
    expect(text.startsWith("# Claude rules\n\nUse tabs.\n")).toBe(true);
    expect(text).toContain(BEGIN);

    const before = snapshot(cwd);
    const again = await runCli(["init"], { env, cwd });
    expect(again.code).toBe(0);
    expect(again.stdout).toContain("already up to date");
    expect(snapshot(cwd)).toEqual(before);
    expect(fs.lstatSync(path.join(cwd, "AGENTS.md")).isSymbolicLink()).toBe(true);
  });

  it("R6: a broken AGENTS.md symlink fails init with code 1 and writes nothing", async () => {
    const cwd = project([".claude"]);
    fs.symlinkSync("missing.md", path.join(cwd, "AGENTS.md"));
    const { code, stdout, stderr } = await runCli(["init"], { env, cwd });
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toMatch(/AGENTS\.md/);
    expect(fs.readdirSync(cwd).sort()).toEqual([".claude", "AGENTS.md"]);
    expect(fs.readdirSync(path.join(cwd, ".claude"))).toEqual([]);
    expect(fs.readlinkSync(path.join(cwd, "AGENTS.md"))).toBe("missing.md");
  });

  it("R6: an AGENTS.md symlink to a file that is not Markdown fails init with code 1 and leaves that file alone", async () => {
    const cwd = project([".claude"]);
    const outside = path.join(tmp("home"), ".bashrc");
    fs.writeFileSync(outside, "export PATH=/usr/bin\n");
    fs.symlinkSync(outside, path.join(cwd, "AGENTS.md"));
    const { code, stdout, stderr } = await runCli(["init"], { env, cwd });
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toMatch(/not a Markdown file/);
    expect(fs.readFileSync(outside, "utf8")).toBe("export PATH=/usr/bin\n");
    expect(fs.readdirSync(path.join(cwd, ".claude"))).toEqual([]);
  });

  it("R6: a file where the package now has a directory is replaced by that directory", async () => {
    const cwd = project([".claude"]);
    fs.mkdirSync(path.join(cwd, ".claude/skills/seodraft-write"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".claude/skills/seodraft-write/reference"), "was a file\n");
    const { code, stderr } = await runCli(["init"], { env, cwd });
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(read(cwd, ".claude/skills/seodraft-write/reference/brief.md")).toBe(fixture("seodraft-write", "reference/brief.md"));
  });
});

describe("rejections: nothing is written", () => {
  /** Install once cleanly, break one thing, run again: the disk must not change. */
  async function expectRejected(breakIt, { code = 1, message } = {}) {
    const cwd = project([".claude"]);
    fs.writeFileSync(path.join(cwd, "AGENTS.md"), "# Mine\n");
    expect((await runCli(["init"], { env, cwd })).code).toBe(0);
    const before = snapshot(cwd);
    const fresh = project([".claude"]);

    breakIt();
    const again = await runCli(["init"], { env, cwd });
    const first = await runCli(["init"], { env, cwd: fresh });
    expect(again.code).toBe(code);
    expect(first.code).toBe(code);
    expect(again.stdout).toBe("");
    if (message) expect(again.stderr).toMatch(message);
    expect(snapshot(cwd)).toEqual(before);
    expect(snapshot(fresh).files).toEqual({});
  }

  it("R6: rejects a file whose content does not match its ETag", async () => {
    await expectRejected(() => {
      server.state.file = (name, rel) =>
        name === "seodraft-write" && rel === "reference/brief.md"
          ? { body: "tampered", etag: `"${sha256(fixture("seodraft-write", "reference/brief.md"))}"` }
          : null;
    }, { message: /hash/i });
  });

  it("R6: rejects a file served without an ETag", async () => {
    await expectRejected(() => {
      server.state.file = (name, rel) => (rel === "SKILL.md" && name === "seodraft-setup" ? { body: fixture(name, rel) } : null);
    }, { message: /ETag/ });
  });

  it("R6: rejects a file that is missing", async () => {
    await expectRejected(() => {
      server.state.file = (name) => (name === "seodraft-write" ? { status: 404, body: "Not found" } : null);
    }, { message: /HTTP 404/ });
  });

  it("R6: rejects a skill whose files do not add up to its listed hash", async () => {
    await expectRejected(() => {
      server.state.listing = (body) => ({ ...body, skills: body.skills.map((s) => ({ ...s, hash: sha256("other") })) });
    }, { message: /hash/i });
  });

  it("R6: rejects a package whose files do not add up to its listed hash", async () => {
    await expectRejected(() => {
      server.state.listing = (body) => ({ ...body, hash: sha256("other") });
    }, { message: /hash/i });
  });

  it("R6: rejects a workspace skill whose content does not match its hash", async () => {
    await expectRejected(() => {
      server.state.respond = (req) =>
        req.op === "get_workspace_skill"
          ? { body: { data: { name: "seodraft-workspace", version: "1", hash: sha256("x"), content: "y" }, meta: {} } }
          : null;
    }, { message: /hash/i });
  });

  for (const [label, bad] of [
    ["a path with ..", "../escape.md"],
    ["a nested path with ..", "reference/../../escape.md"],
    ["an absolute path", "/etc/escape.md"],
    ["a path with a backslash", "reference\\escape.md"],
  ]) {
    it(`R6: rejects ${label}`, async () => {
      await expectRejected(() => {
        server.state.listing = (body) => ({
          ...body,
          skills: body.skills.map((s) => (s.name === "seodraft-write" ? { ...s, files: [...s.files, bad] } : s)),
        });
        server.state.file = () => ({ body: "x", etag: `"${sha256("x")}"` });
      }, { message: /unsafe path/ });
    });
  }

  for (const [label, name] of [
    ["a skill outside the seodraft-* namespace", "other-skill"],
    ["a skill name with ..", "seodraft-../../x"],
    ["a skill name with a slash", "seodraft-a/b"],
    ["the workspace skill name", "seodraft-workspace"],
  ]) {
    it(`R6: rejects ${label}`, async () => {
      await expectRejected(() => {
        server.state.listing = (body) => ({ ...body, skills: [...body.skills, { ...body.skills[0], name }] });
      }, { message: /unsafe skill name/ });
    });
  }

  it("R6: rejects an AGENTS.md whose block has no end marker", async () => {
    const cwd = project();
    fs.writeFileSync(path.join(cwd, "AGENTS.md"), "# Mine\n<!-- BEGIN:seodraft -->\nno end\n");
    const before = snapshot(cwd);
    const { code, stderr } = await runCli(["init"], { env, cwd });
    expect(code).toBe(1);
    expect(stderr).toMatch(/AGENTS\.md/);
    expect(snapshot(cwd)).toEqual(before);
  });

  it("R6: several workspaces and no --workspace is a usage error, before anything is written", async () => {
    await expectRejected(() => {
      server.state.workspaces = [{ id: "ws_a" }, { id: "ws_b" }];
    }, { code: 2, message: /ws_a.*ws_b/ });
  });

  it("R6: an unreachable API fails with code 1 and writes nothing", async () => {
    const cwd = project([".claude"]);
    const { code, stdout } = await runCli(["init", "--api-url", await deadOrigin()], { env, cwd });
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(snapshot(cwd).files).toEqual({});
  });

  it("R6: an http origin off this machine is a usage error, before any request or write", async () => {
    const cwd = project([".claude"]);
    const { code, stdout, stderr } = await runCli(["init", "--api-url", `http://0.0.0.0:${new URL(server.origin).port}`], { env, cwd });
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toMatch(/https/);
    expect(server.requests).toEqual([]);
    expect(snapshot(cwd).files).toEqual({});
  });
});
