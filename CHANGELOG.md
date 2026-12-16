# Changelog

Notable changes per release. Versions follow [semver](https://semver.org): for
this package the public surface is the CLI commands, the `.seodraft/` state
schemas, and the set of gate and audit rule names — renaming a rule or making
an advisory into an error is a breaking change, because someone's CI depends on
the exit code.

## 0.4.0 — 2026-12-16

The seodraft API from the terminal, `seodraft init`, and the plugin for Claude
Code, Codex and Cursor. Additive: the skill payload, the existing `.seodraft/`
schemas and the gate and audit rule names are unchanged from 0.3.0; the one new
state file is `.seodraft/skills.json`, written only by `seodraft init`.

### Added

- **API CLI.** `seodraft <operation>` calls any operation of the seodraft API,
  built from `GET /v1/operations` on every run: flags from the input schema,
  `--json` for nested input, JSON on stdout, the API's error on stderr, exit
  codes 0, 1 and 2. `seodraft operations` lists them and
  `seodraft <operation> --help` shows the flags of one. An input that is one
  of several shapes (`set_destination`) gets the flags of every shape. The key
  is read from `SEODRAFT_API_KEY` and only ever sent as an `Authorization`
  header.
- **`seodraft init`.** Installs the API's skills package into the detected
  harnesses, verified file by file against its hashes before anything is
  written, adds the workspace skill when there is a key, records the package
  in `.seodraft/skills.json`, and keeps a seodraft block in `AGENTS.md`.
- **`seodraft check <file>`**, the same local gate as `gate`.
- **Plugin for Claude Code, Codex and Cursor** in `plugins/seodraft/`, with a
  marketplace at `.claude-plugin/marketplace.json` and
  `scripts/sync-plugin-skills.mjs` to fill its skills from `GET /skills`.

### Changed

- An unknown command now exits 2 (usage error) instead of 1, since it is
  looked up among the API operations first. `install`, `update`, `audit`,
  `gate`, `keywords`, `state`, the local skill and the Pi package otherwise
  behave as before, and there are still no runtime dependencies.

### Guarantees

- `skill/` is byte-identical to 0.3.0, so every gate and audit result is the
  same.
- 160 tests across 13 suites.

## 0.3.0 — 2026-12-12

Internal links to site pages that are not articles. Additive: a config without
`knownPaths` gates exactly as 0.2.0 does.

### Added

- **`knownPaths` in `.seodraft/config.json`** (optional `string[]`): site
  paths such as `/pricing` or `/es/solutions/x`, normalized like any internal
  link (`normalizeInternalHref`: query, fragment, leading and trailing slashes
  and a trailing `.md`/`.mdx`/`.html` dropped). An internal link whose whole
  path is listed resolves: it is never `broken-internal-link` and it counts
  toward `internal-links-min`. An absolute URL entry on the `siteUrl` host is
  reduced to its path; one on another host is ignored.
- **Absolute links to your own site**, only while `knownPaths` is non-empty:
  an `http(s)://` or `//` URL whose host is the `siteUrl` host (`www.` and
  case ignored, any port) counts as internal when its path is a known path or
  names a post. Any other same-host URL stays external, with no finding, so
  no draft that passed 0.2.0 starts failing.
- `state.mjs validate` rejects a `knownPaths` that is not an array of strings.

### Guarantees

- Without `knownPaths`, or with it empty, every gate result is the same as in
  0.2.0; the existing tests are unchanged and a new one pins it.
- 90 tests across 10 suites.

## 0.2.0 — 2026-08-31

Pi support. Nothing changes for the harnesses already supported: the skill
payload the installer copies is byte-identical to 0.1.0.

### Added

- **Native Pi package.** `pi install npm:seodraft` registers the skill from a
  `pi` manifest in `package.json`. Pi loads it in place, so nothing is copied
  into your repo and `pi update` keeps it current. Install without a version:
  a pinned spec is deliberately skipped by `pi update --extensions`.
- **`/seodraft <command>` prompt template** (`prompts/seodraft.md`), so Pi
  keeps the same invocation as every other harness instead of only
  `/skill:seodraft`. It uses `$1` and `${@:2}` and nothing else — released Pi
  builds do not substitute bash-style defaults like `${1:-status}` and leak the
  raw token into the prompt.
- **`pi` installer provider** (`.pi/skills/`), for parity with
  `--providers=claude,codex,cursor,gemini,opencode`. Use the package **or**
  this, not both: Pi reports a name collision and loads whichever it finds
  first. A `.agents/skills/` install from Codex is already visible to Pi.

### Guarantees

- A test asserts every provider receives an identical payload, and that
  `prompts/` — a package-root resource — never leaks into the copied skill.
- The tarball smoke test now fails if any `pi` manifest root is missing from
  the published `files`, which would make Pi load an empty package.
- 81 tests across 10 suites.

## 0.1.0 — 2026-08-25

First release. Everything below is new.

### The engine

- **Agent skill** with six commands — `init`, `keywords`, `plan`, `write`,
  `audit`, `status` — one reference procedure per command.
- **Installer** (`seodraft install|update`) that detects Claude Code, Codex,
  Cursor, Gemini CLI and OpenCode harness folders and copies the skill in,
  at project or global scope.
- **Pre-publish gate**: 15 rules, 12 blocking. `cannibalization` is a hard stop
  and never a redraft — a second post on a term you already cover splits your
  own ranking.
- **Content audit**: 18 rules over existing content, always exit 0, because
  the findings are the output rather than a failure.
- **Framework detection** for Astro, Next.js, Hugo and Jekyll, including
  Markdoc/Keystatic `.mdoc`, driven by the content schema when the framework
  declares one.
- **AEO fields** as first-class: `tldr`, `faqs`, `updatedDate`. The same rules
  are errors in the gate and advisories in the audit — new content has no
  excuse, a legacy archive is an opportunity list.
- **Nine-field frontmatter mapping** with dot-paths into nested frontmatter;
  `null` marks a field unused and disables its rules.
- **Optional keyword metrics** via DataForSEO. Without credentials the script
  exits 0 reporting `{"degraded": true}` and metrics are marked
  `source: "estimate"`; a measurement always beats an estimate and never the
  other way round.
- **Headless use**: `gate`, `audit`, `keywords` and `state` run from CI with no
  harness installed.

### Guarantees

- Zero runtime dependencies. Everything under `skill/scripts/` imports only
  `node:` builtins, enforced mechanically by `scripts/check-no-runtime-deps.mjs`.
- Node >= 18, tested on 18, 22 and 24.
- 75 tests across 9 suites.
- This one version carries **no provenance attestation**, only the registry
  signature: npm will not let you configure a trusted publisher for a package
  that does not exist, so 0.1.0 had to be published by hand. Every release from
  0.1.1 on is published by CI over OIDC and is verifiable against the commit
  that produced it.
