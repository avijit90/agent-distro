# agent-distro design

## Goal

One marketplace and installer for coding-agent extensions. You add a source once, then install any version of it into any supported CLI, at user, project or folder scope.

- **People** use a TUI.
- **Agents** use the same operations through a CLI with `--json`.

## Scope

**Core types:** skills, plugins, MCP servers, rules, agents, hooks, output styles. Each has one definition here and a documented placement for every target. There is no commands type. Output styles are supported on Claude Code only and are unsupported on every other target.

**Extras:** any other harness-specific type, such as commands, status lines, themes, policies or apps. Workflows are not extras: the toolbox is converting them to skills.
- Each extra lives in its own folder, `extras/<kind>/<name>/`, with an `extra.yaml`. That file records the origin harness, purpose, files and required capabilities.
- Each kind is defined once in `kinds/<kind>.yaml`, with a placement per target: `native:<path>`, `map-to:<core type>`, `unsupported`, or `undecided`.
- An `undecided` placement triggers a research step against the target's docs, which proposes options with evidence. The user picks one, and the choice is saved in the registry.

**Day-1 targets:** Claude Code, Codex, OpenCode, Gemini CLI, Antigravity CLI (`agy`), Pi. See [support-matrix.md](support-matrix.md) for what each supports at each scope.

**Sources:**
- your own components ([agent-toolbox](https://github.com/avijit90/agent-toolbox));
- cloned third-party skills, plugins and marketplaces;
- forks of those (with overrides).

## How it works

1. **Catalog:** `sources.yaml` lists each source with its repo, ref and kind. `sources.lock` records the resolved commit. Forks are git forks, with `upstream:` recorded so `outdated` can compare them.
2. **Normalize:** each source is read at its locked commit into the core types plus extras. See [catalog.md](catalog.md).
   - Claude-format plugins are read through their `plugin.json`, including custom skill paths, and through `.claude-plugin/marketplace.json`. They are passed through to Claude Code unchanged.
   - The portable `agent-toolbox` layout (`components/` + `plugin.yaml`) is the source for cross-target builds; its generated Claude adapter is the passthrough package.
   - Folders a plugin needs that are not components are kept, and path variables such as `${CLAUDE_PLUGIN_ROOT}` are recorded for rewriting at build time.
   - Rulesync is used only where it saves work.
3. **Build:** produce one native package per target:

   | Target | Package | Install (pinned) |
   |---|---|---|
   | Claude Code | the plugin, unchanged where possible | `claude plugin marketplace add <repo>#<ref>` + `install --scope` |
   | Codex | the same Claude-format plugin | `codex plugin marketplace add --ref`, `plugin add`; project enable via `.codex/config.toml` |
   | Gemini CLI | a `gemini-extension.json` extension | `gemini extensions install --ref`, `enable --scope` |
   | agy | a `plugin.json` plugin, built per version (agy has no ref pinning) | `agy plugin install <local build>` |
   | Pi | a Pi package | `pi install git:<repo>@<ref> [-l]` |
   | OpenCode | files in `.opencode/` or `~/.config/opencode/`, plus `opencode.json` entries | written by `distro` and recorded in `.distro/installed.json` |

4. **Hooks:** one portable hook script.
   - Config-file hooks are generated for Claude Code, Codex, Gemini and agy.
   - Small JS/TS wrappers are generated for OpenCode and Pi, which only support hooks as code.
5. **Install:** `distro` calls each CLI's own install command. It refuses a combination of component and scope that the matrix marks unsupported.

## Versioning and state

- **Passthrough:** keeps the upstream version and commit.
- **Forks:** `<upstream>+<fork>.<n>`.
- **Packages built here:** `<version>+g<shortsha>`. A source that declares no version gets `0.0.0+g<shortsha>`; the upstream version stays empty.
- **Upgrade or downgrade:** reinstall at another ref (or another local build, for agy).
- **Desired state:** `installs.yaml` (package, version, CLI, scope). `distro sync` applies it.
- **Actual state:** read from each CLI (`plugin list --json` and the equivalents) and from `.distro/installed.json`. `status` shows the differences.

## CLI (`--json` on every command) and TUI

```
distro list [--cli X]                    catalog
distro show <pkg>                        versions, commits, support per CLI, upstream ahead/behind
distro status [--cli X] [--scope S]      installed per CLI and scope, drift
distro install <pkg>[@ver] --cli a,b|all --scope user|project|folder:<path>
distro uninstall | upgrade <pkg> ...
distro sync [--dry-run]
distro source add|bump|outdated
distro extras decide <kind> --target X   resolve an undecided placement
distro tui
```

The TUI is built with Ink on the same core. It has four screens:
- **Catalog**
- **Package:** versions and commits
- **Installed:** a grid of CLIs against scopes
- **Install:** pick the CLIs, scope and version

Stack: TypeScript on Node 24.

## Milestones

- [x] **M0 Research:** spike and support matrix.
- [ ] **M1 Catalog:** `sources.yaml` + lock, the normalizer, the `kinds/` registry. Imports `mattpocock/skills` (every tag v1.2.3 to v1.3.2) and `agent-toolbox` (three plugins, pinned commit). Implemented; ticked when its pull request merges.
- [ ] **M2 Claude Code + Codex:** CLI `list`/`show`/`install`/`uninstall`/`status`. Done when a package installs and downgrades at user and project scope.
- [ ] **M3 OpenCode + Pi:** files route, Pi package, agents and rules.
- [ ] **M4 Gemini + agy:** extension and plugin builders; real installs.
- [ ] **M5 Hooks:** a blocking hook verified to block on all six targets.
- [ ] **M6 TUI.**
- [ ] **M7 Forks and extras:** `source bump`/`outdated`, override flow, `extras decide`.
- [ ] **M8 Release CI:** a release branch and per-package tags in this repo, and published marketplaces built on every push.
