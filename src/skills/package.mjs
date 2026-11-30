/**
 * Download and verify the seodraft skills package (`GET /skills`).
 *
 * Everything here comes from the network and ends up on someone's disk, so
 * the whole package is fetched into memory and checked before a single byte
 * is written: every file against its ETag (the SHA-256 of its content),
 * every skill against its listed hash, the package against its hash, and
 * every name and path against a shape that cannot leave its skill
 * directory. Any failure throws and the caller writes nothing.
 *
 * Hashes follow the app's package format: a file's hash is the SHA-256 hex
 * of its content; a skill's hash is the SHA-256 of its `<path> <hash>\n`
 * lines, sorted by code unit and concatenated; the package hash is the same
 * over every file with `<skill>/<path>`.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { send } from "../api/client.mjs";

/** The package could not be fetched or failed verification. Exit code 1. */
export class PackageError extends Error {}

/** The workspace skill comes from get_workspace_skill, never from the package. */
export const WORKSPACE_SKILL = "seodraft-workspace";

const SKILL_NAME = /^seodraft-[a-z0-9][a-z0-9-]*$/;

export const sha256 = (content) => createHash("sha256").update(content).digest("hex");
const hashOfLines = (lines) => sha256([...lines].sort().join(""));

/** A directory name a package skill may have: `seodraft-*`, nothing that could be a path. */
export function isPackageSkillName(name) {
  return typeof name === "string" && SKILL_NAME.test(name) && name !== WORKSPACE_SKILL;
}

/** A relative path that stays inside its skill directory, or a PackageError. */
export function checkRelativePath(skill, rel) {
  const unsafe =
    typeof rel !== "string" ||
    rel === "" ||
    rel.includes("\\") ||
    rel.includes("\0") ||
    rel.startsWith("/") ||
    /^[A-Za-z]:/.test(rel) ||
    rel.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
  if (unsafe) throw new PackageError(`unsafe path ${JSON.stringify(rel)} in skill ${skill}; nothing was written`);
  return rel;
}

/** The hash an ETag carries: `"abc"` and `W/"abc"` both give `abc`. */
function etagHash(header) {
  if (!header) return null;
  return header.replace(/^W\//, "").replace(/^"(.*)"$/, "$1");
}

async function fetchFile(origin, skill, rel) {
  const encoded = rel.split("/").map(encodeURIComponent).join("/");
  const url = `${origin}/skills/${encodeURIComponent(skill)}/${encoded}`;
  const response = await send(url);
  if (!response.ok) throw new PackageError(`GET /skills/${skill}/${rel} answered HTTP ${response.status}; nothing was written`);
  const content = Buffer.from(await response.arrayBuffer());
  const expected = etagHash(response.headers.get("etag"));
  if (!expected || sha256(content) !== expected) {
    throw new PackageError(`hash mismatch for ${skill}/${rel}: its content does not match its ETag; nothing was written`);
  }
  return { path: rel, content, hash: expected };
}

/**
 * The verified package: `{ version, hash, skills: [{ name, files: [{ path, content }] }] }`,
 * with `content` a Buffer, exactly as served.
 */
export async function downloadSkillsPackage(origin) {
  const response = await send(`${origin}/skills`, { headers: { accept: "application/json" } });
  if (!response.ok) throw new PackageError(`GET /skills answered HTTP ${response.status}; nothing was written`);
  let listing;
  try {
    listing = JSON.parse(await response.text());
  } catch {
    throw new PackageError("GET /skills did not return JSON; nothing was written");
  }
  if (!listing || typeof listing.version !== "string" || typeof listing.hash !== "string" || !Array.isArray(listing.skills)) {
    throw new PackageError("GET /skills did not return a skills package; nothing was written");
  }

  const seen = new Set();
  for (const skill of listing.skills) {
    if (!isPackageSkillName(skill?.name) || seen.has(skill.name)) {
      throw new PackageError(`unsafe skill name ${JSON.stringify(skill?.name)} in the package; nothing was written`);
    }
    seen.add(skill.name);
    if (!Array.isArray(skill.files) || typeof skill.hash !== "string") {
      throw new PackageError(`skill ${skill.name} has no file list or hash; nothing was written`);
    }
    for (const rel of skill.files) checkRelativePath(skill.name, rel);
    if (new Set(skill.files).size !== skill.files.length) {
      throw new PackageError(`skill ${skill.name} lists a file twice; nothing was written`);
    }
  }

  const skills = await Promise.all(
    listing.skills.map(async (skill) => {
      const files = await Promise.all(skill.files.map((rel) => fetchFile(origin, skill.name, rel)));
      if (hashOfLines(files.map((f) => `${f.path} ${f.hash}\n`)) !== skill.hash) {
        throw new PackageError(`hash mismatch for skill ${skill.name}: its files do not match its listed hash; nothing was written`);
      }
      return { name: skill.name, files };
    }),
  );
  const packageHash = hashOfLines(skills.flatMap((s) => s.files.map((f) => `${s.name}/${f.path} ${f.hash}\n`)));
  if (packageHash !== listing.hash) {
    throw new PackageError("hash mismatch for the package: its files do not match its listed hash; nothing was written");
  }
  return {
    version: listing.version,
    hash: listing.hash,
    skills: skills.map(({ name, files }) => ({ name, files: files.map(({ path, content }) => ({ path, content })) })),
  };
}

/**
 * Replace the contents of `target` with the verified package: one directory
 * per skill. Everything but `.gitkeep` is removed first, so a skill the
 * package dropped does not linger. Verification happens before the first
 * removal; a bad package leaves `target` as it was.
 */
export async function syncSkillsDir({ origin, target }) {
  const pkg = await downloadSkillsPackage(origin);
  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(target)) {
    if (entry !== ".gitkeep") fs.rmSync(path.join(target, entry), { recursive: true, force: true });
  }
  for (const skill of pkg.skills) {
    for (const file of skill.files) {
      const abs = path.join(target, skill.name, ...file.path.split("/"));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, file.content);
    }
  }
  return pkg;
}
