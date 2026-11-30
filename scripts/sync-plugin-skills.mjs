#!/usr/bin/env node
/**
 * Fill plugins/seodraft/skills/ from the API's skills package, with the same
 * download and verification as `seodraft init`. Codex copies a plugin
 * directory and skips symlinks, so the skills have to be real files here.
 *
 *   node scripts/sync-plugin-skills.mjs [--origin <url>]
 *
 * The origin defaults to SEODRAFT_API_URL, then https://seodraft.app.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ApiError, resolveOrigin, UsageError } from "../src/api/client.mjs";
import { PackageError, syncSkillsDir } from "../src/skills/package.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const target = path.join(repoRoot, "plugins", "seodraft", "skills");

function originFlag(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--origin") return args[i + 1] ?? "";
    if (args[i].startsWith("--origin=")) return args[i].slice("--origin=".length);
    throw new UsageError(`unknown argument "${args[i]}"; usage: sync-plugin-skills.mjs [--origin <url>]`);
  }
  return undefined;
}

try {
  const origin = resolveOrigin(originFlag(process.argv.slice(2)), process.env);
  const pkg = await syncSkillsDir({ origin, target });
  process.stdout.write(`synced ${pkg.skills.length} skills (${pkg.version}, ${pkg.hash}) from ${origin} into ${path.relative(repoRoot, target)}/\n`);
} catch (error) {
  if (error instanceof ApiError) process.stderr.write(`${JSON.stringify(error.body)}\n`);
  else if (error instanceof UsageError || error instanceof PackageError) process.stderr.write(`sync-plugin-skills: ${error.message}\n`);
  else throw error;
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
