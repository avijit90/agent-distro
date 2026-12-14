# agent-distro

One-stop marketplace and installer for coding-agent skills and plugins across CLIs (Claude Code, Codex, OpenCode, Gemini CLI, Antigravity CLI, Pi).

See [docs/design.md](docs/design.md) for the whole plan and [docs/catalog.md](docs/catalog.md) for what is built so far.

## Status

**The catalog and four-client installer are implemented in open PRs.** Claude Code, Codex, OpenCode and Pi support user and project scope. Isolated upstream lifecycle checks cover installation, version changes, status and removal; those checks do not imply model-driven execution of every component. Project manifests and locks reproduce exact commits in another folder.

| Milestone | State |
|---|---|
| M0 Research | done |
| M1 Catalog | implemented: `sources.yaml` + `sources.lock`, the normalizer, the `kinds/` registry |
| M2 Claude Code / Codex | implemented; isolated native lifecycle verified |
| M3 OpenCode / Pi and project pins | implemented; isolated native lifecycle and copied-folder replay verified |
| M4 Gemini / agy | runtime testing deferred; adapters not implemented |
| M5 Hooks | native preflight evidence only; distribution adapters not implemented |
| M6 TUI | implemented on a stacked PR; real PTY navigation and native actions verified |
| M7 Forks / extras and M8 Release CI | pending |

What M1 does today:

- Resolves each ref in [`sources.yaml`](sources.yaml) (a tag, branch or commit) to a commit in [`sources.lock`](sources.lock). Resolving the same refs again reproduces the lock byte for byte.
- Reads a locked commit straight from git objects, never from a checkout. Symlinks are followed only inside the repository; links that leave it, absolute links and loops are refused.
- Normalizes Claude Code marketplaces and plugins (`plugin.json`, custom skill paths, `.claude-plugin/marketplace.json`) and the portable `agent-toolbox` layout (`components/` + `plugin.yaml`) into the seven core types (skills, plugins, MCP servers, rules, agents, hooks, output styles) plus extras.
- Keeps what a plugin needs at run time that is not a component (for example a `workflows/` folder) and records every `${CLAUDE_PLUGIN_ROOT}`-style reference so a build can rewrite it per target.
- Has no commands type. Commands, and any other harness-specific type, are extras with a registry file under [`kinds/`](kinds) that gives a placement for each of the six targets.

Sources catalogued now: every `mattpocock/skills` release tag from v1.2.3 to v1.3.2, and the three marketplace plugins of [`agent-toolbox`](https://github.com/avijit90/agent-toolbox) at a pinned commit.

See [docs/installer.md](docs/installer.md) for installation, scope, recovery and supported components, and [docs/project-pins.md](docs/project-pins.md) for portable folder pins. Gemini CLI and agy are not tested locally.

## Use

Needs Node 24.

```sh
npm ci
npm run build
node dist/cli.js lock                 # resolve sources.yaml refs into sources.lock
node dist/cli.js lock --check         # fail if the lock would change
node dist/cli.js catalog              # normalize the locked sources and print a summary
node dist/cli.js catalog --write      # also write extras/ and seed missing kinds/ files
node dist/cli.js validate             # schema-check sources, lock, kinds and extras
node dist/cli.js list --json
node dist/cli.js show mattpocock-skills --source mattpocock-skills --ref v1.3.1 --json
node dist/cli.js install mattpocock-skills --source mattpocock-skills --ref v1.3.1 --target codex --scope user
node dist/cli.js status mattpocock-skills --target codex --scope user --json
node dist/cli.js uninstall mattpocock-skills --target codex --scope user
```

CLI commands take `--json` for agents. Catalog commands use `--dir <path>` to select a folder holding `sources.yaml`; project sync uses the selected project’s lock independently of that catalog. `npm run distro -- <command>` runs the TypeScript source directly.

Run `node dist/cli.js tui` to browse packages, refs and installed scopes interactively. Uninstall checks that the selected ref matches the installed content; choose its installed ref before removal. Changing the ref, target, scope or project clears the previous operation result.

For a shared project setup, declare packages in `installs.yaml`, then:

```sh
node dist/cli.js project-lock --dir <catalog> --project <folder>
# Commit installs.yaml and installs.lock in that project.
node dist/cli.js sync --project <folder> --dry-run
node dist/cli.js sync --project <folder>
```

Sync validates the complete selection before applying it and reports failures per package. It does not prune removed entries or roll back earlier successful entries. Native project trust must already be granted where required.

```sh
npm run typecheck && npm test         # offline
DISTRO_LIVE=1 npm test                # also checks the recorded snapshots against GitHub
```

### Managing source pins and forks

`distro source add <id> --repo <location> --kind <claude-marketplace|claude-plugin|toolbox> --ref <ref>` adds and locks a source. For a fork, also provide `--upstream <location> --upstream-ref <ref>`. The upstream appears in `distro show --json`. `distro source outdated <id> --json` compares the **locked fork commit** to the current upstream ref and reports commits ahead and behind, plus whether the histories share an ancestor; it does not modify either repository. Fetching both histories requires access to those repositories.

`distro source bump <id> --ref <ref>` updates only the source's default pin; other sources and other refs remain locked. An already locked release tag that moved requires `--allow-moved-tags`. Inspect upstream changes before accepting them. Existing installed packages and project locks are not automatically updated. For explicit fork versions, add `--upstream-version 1.3.2 --fork-revision 1` alongside upstream metadata. The generated version is `1.3.2+<source-id>.1`; a changed fork commit requires a higher `--fork-revision` on bump. A versioned fork has one pinned ref. Simple prompt-only commands map to OpenCode commands and Pi prompt templates; Claude-specific command features and Codex command translation remain unsupported.

Source updates use `.distro-source-operation.lock` and a recovery journal to protect the manifest and lock as a pair. If a process crashes, first confirm no source operation is still running, inspect and remove the stale operation lock, then run `distro source recover`. Recovery refuses to overwrite files edited since the interrupted update.

### Portable deny/pass hooks

A toolbox hook can opt into `distro-deny-pass-v1` by setting `contract: distro-deny-pass-v1`, `event: before-tool-call`, `runtime: node`, and a component-relative `.js`, `.cjs`, or `.mjs` `entrypoint` in `hook.yaml`. The entrypoint must stay inside its component. Distro packages that component with a Pi extension or Claude Code/Codex plugin hooks; project installs retain each host’s trust requirements.

For each supported tool call, the wrapper runs `node` on the entrypoint with a JSON object on stdin: `{ "tool": "<tool name>", "input": <tool input> }`. The script must exit successfully and output one JSON object, either `{ "decision": "pass" }` to leave the host decision unchanged or `{ "decision": "deny", "reason": "..." }` to block. A failed process, timeout (3 seconds), oversized or malformed output also blocks the call. A deny reason is optional. Scripts run with the host process's user privileges; install hooks only from trusted sources.

For OpenCode 2.4.1, the hook must additionally set `opencode: permission-v2`. Its callback observes permission evaluations, not every tool call or full tool input. Its stdin is `{ "tool": "<permission action>", "input": { "resources": ["..."], "metadata": {} } }`; `metadata` is the OpenCode permission metadata, or an empty object when absent. Hook authors must design for this input and limited coverage. A pass leaves the existing `allow` or `ask` decision and its message unchanged; deny or a script failure changes the decision to deny. Configured denials do not run permission hooks. The wrapper cannot block events OpenCode does not deliver, and failure to load the plugin cannot be treated as enforcement. OpenCode status verifies owned files and configuration, not that the plugin is loaded or invoked. This adapter requires the [OpenCode 2.x permission API](https://opencode.ai/docs/build/plugins/server/#permissions). Distro checks the installed executable version for support, installation, project preflight and status, and reports the hook unsupported unless it is exactly 2.4.1. Other releases, including prereleases, are unverified; uninstall remains available. Local native deny/control/removal evidence on 2.4.1 was collected on an earlier wrapper; version gating and malformed-event changes have fixture coverage, not a fresh model-driven rerun. Generated release metadata records the required version and API. A malformed mutable permission event is denied. If the host supplies no mutable event, the wrapper throws because it has no decision to change; the host determines what happens next.

This is not the `lgtm` contract: it needs resolved deny rules and allow/deny/defer behavior, so distro continues to report it unsupported. Codex requires separate trust approval for non-managed hook definitions; distro never grants it and reports `hookTrustRequired`. Existing native hook configuration is not overwritten. Contract tests do not prove model-driven enforcement, host loading, or behavior when a host does not load a hook. Distro status checks package ownership and files, not whether a host executes its hooks.
