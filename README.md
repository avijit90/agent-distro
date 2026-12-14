# agent-distro

One-stop marketplace and installer for coding-agent skills and plugins across CLIs (Claude Code, Codex, OpenCode, Gemini CLI, Antigravity CLI, Pi).

See [docs/design.md](docs/design.md) for the whole plan and [docs/catalog.md](docs/catalog.md) for what is built so far.

## Status

**M1 catalog and M2 native installer are under review.** The installer supports Claude Code and Codex at user and project scope. Live upstream acceptance is pending.

| Milestone | State |
|---|---|
| M0 Research | done |
| M1 Catalog | implemented: `sources.yaml` + `sources.lock`, the normalizer, the `kinds/` registry |
| M2 Native installer | implemented; acceptance pending |
| M3 to M8 | not started |

What M1 does today:

- Resolves each ref in [`sources.yaml`](sources.yaml) (a tag, branch or commit) to a commit in [`sources.lock`](sources.lock). Resolving the same refs again reproduces the lock byte for byte.
- Reads a locked commit straight from git objects, never from a checkout. Symlinks are followed only inside the repository; links that leave it, absolute links and loops are refused.
- Normalizes Claude Code marketplaces and plugins (`plugin.json`, custom skill paths, `.claude-plugin/marketplace.json`) and the portable `agent-toolbox` layout (`components/` + `plugin.yaml`) into the seven core types (skills, plugins, MCP servers, rules, agents, hooks, output styles) plus extras.
- Keeps what a plugin needs at run time that is not a component (for example a `workflows/` folder) and records every `${CLAUDE_PLUGIN_ROOT}`-style reference so a build can rewrite it per target.
- Has no commands type. Commands, and any other harness-specific type, are extras with a registry file under [`kinds/`](kinds) that gives a placement for each of the six targets.

Sources catalogued now: every `mattpocock/skills` release tag from v1.2.3 to v1.3.2, and the three marketplace plugins of [`agent-toolbox`](https://github.com/avijit90/agent-toolbox) at a pinned commit.

See [docs/installer.md](docs/installer.md) for installation, scope, recovery, and supported components. Gemini CLI is not tested locally.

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

Every command takes `--json` for agents, and `--dir <path>` to point at another folder holding `sources.yaml`. `npm run distro -- <command>` runs the TypeScript source directly.

```sh
npm run typecheck && npm test         # offline
DISTRO_LIVE=1 npm test                # also checks the recorded snapshots against GitHub
```
