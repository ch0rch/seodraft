#!/usr/bin/env node
/**
 * seodraft CLI.
 *
 *   seodraft install [--providers=a,b] [--scope=project|global]
 *   seodraft update  [--providers=a,b] [--scope=project|global]
 *   seodraft audit    [args...]   -> skill/scripts/audit.mjs
 *   seodraft gate     <file> [--term "..."]
 *   seodraft check    <file> [--term "..."]   (same script as gate)
 *   seodraft keywords volume|suggest [args...]
 *   seodraft init     [--providers=a,b] [--scope=project|global] [--workspace <id>] [--api-url <url>]
 *   seodraft operations
 *   seodraft <operation> [--flags] [--json ...]   -> the seodraft API
 *
 * audit/gate/check/keywords delegate to the same deterministic scripts the
 * skill uses, so CI can run them without any harness installed. A local
 * command always wins over an API operation with the same name.
 */
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runInstall } from "../src/installer/install.mjs";
import { PRODUCT_NAME } from "../src/installer/providers.mjs";
import { runApiCommand } from "../src/api/cli.mjs";
import { runInit } from "../src/skills/init.mjs";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseFlags(args) {
  const flags = {};
  const rest = [];
  for (const arg of args) {
    const match = arg.match(/^--([a-z-]+)=(.*)$/);
    if (match) flags[match[1]] = match[2];
    else rest.push(arg);
  }
  return { flags, rest };
}

function delegate(scriptName, args) {
  const script = path.join(packageRoot, "skill", "scripts", scriptName);
  const result = spawnSync(process.execPath, [script, ...args], { stdio: "inherit" });
  process.exit(result.status ?? 1);
}

const [command, ...args] = process.argv.slice(2);
const { flags, rest } = parseFlags(args);

switch (command) {
  case "install":
  case "update": {
    // update is a re-copy over the existing install — same operation.
    const code = await runInstall({ providersFlag: flags.providers ?? null, scope: flags.scope ?? "project" });
    process.exit(code);
    break;
  }
  case "audit":
    delegate("audit.mjs", args);
    break;
  case "gate":
  case "check":
    delegate("gate.mjs", args);
    break;
  case "keywords":
    delegate("dataforseo.mjs", args);
    break;
  case "state":
    delegate("state.mjs", args);
    break;
  case "init":
    process.exitCode = await runInit(args);
    break;
  case undefined:
  case "help":
  case "--help":
  case "-h":
    process.stderr.write(
      [
        `usage: ${PRODUCT_NAME} <command>`,
        "",
        "  install     [--providers=claude,codex,cursor,gemini,opencode] [--scope=project|global]",
        "  update      re-copy the skill over an existing install",
        "  audit       [--file <path>]           deterministic content audit (CI-friendly)",
        '  gate        <file> [--term "<term>"]  pre-publish gate, exit 1 on failure',
        "  check       <file> [--term \"<term>\"]  same as gate",
        '  keywords    volume "t1" "t2" | suggest "seed"',
        "  state       validate",
        "",
        "  init        install the seodraft skills from the API and write AGENTS.md",
        "  operations  list the API operations",
        "  <operation> call one, e.g. get_attention; --help shows its flags",
        "",
        "API commands read SEODRAFT_API_KEY, SEODRAFT_API_URL and SEODRAFT_WORKSPACE_ID.",
        `Local skill: install, then inside your agent: /${PRODUCT_NAME} init`,
      ].join("\n") + "\n",
    );
    process.exit(0);
    break;
  default:
    // exitCode, not exit(): a large JSON answer on a pipe must drain first.
    process.exitCode = await runApiCommand(command, args);
}
