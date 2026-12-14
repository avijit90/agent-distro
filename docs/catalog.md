# The catalog (M1)

The catalog is the layer everything else reads. It turns each source repository, at an exact commit, into normalized packages.

```
sources.yaml ──distro lock──▶ sources.lock ──distro catalog──▶ packages (core types + extras)
                                                                     │
                                         kinds/<kind>.yaml ◀─────────┘   extras/<kind>/<name>/extra.yaml
```

## Files

### `sources.yaml`

```yaml
version: 1
sources:
  - id: mattpocock-skills
    repo: mattpocock/skills            # owner/repo, github:owner/repo, a git URL or a local path
    kind: claude-marketplace           # claude-marketplace | claude-plugin | toolbox
    refs: [v1.3.2, v1.3.1, v1.3.0, v1.2.3]
  - id: agent-toolbox
    repo: avijit90/agent-toolbox
    kind: toolbox
    ref: 9e2a81dffabde655f5b69aca3c649e9bfe8e2306
    plugins: [standard-docs, authoring-kit, workspace-kit]
```

Set exactly one of `ref` and `refs`. Optional: `path` (repository subfolder), `plugins` (limit a marketplace or toolbox to these names), `upstream: {repo, ref}` (for forks, used from M7), `description`.

### `sources.lock`

Written by `distro lock`, never by hand. Each entry records the source, the ref as written, whether it was a `tag`, `branch` or `commit`, and the 40-character `commit`. An annotated tag also records its `tagObject`, so a release that is deleted and recreated at the same commit still shows up as a change. Abbreviated commit ids are refused. A name that is both a tag and a branch must be written `refs/tags/<name>` or `refs/heads/<name>`.

`distro catalog` reads only the locked commit. Moving a tag upstream changes nothing in the catalog. `distro lock --check` fails if the lock would change; writing an existing moved release tag requires explicit `--allow-moved-tags` after inspection. Full commit ids are checked for existence, and numeric tags remain valid.

### `kinds/<kind>.yaml` and `extras/<kind>/<name>/extra.yaml`

An **extra** is a component with no core type: commands, themes, monitors, language servers, policies, `bin/` executables and legacy workflow scripts. Each is described by an `extra.yaml` (origin harness, purpose, the source files, the capabilities it requires, the commit it came from). Each kind has one registry file with a placement for all six targets: `native:<path>`, `map-to:<core type>`, `unsupported` or `undecided`.

Seeding fills only what is known. The support matrix has no row for these kinds, so only the Claude Code location is filled in and every other target is `undecided` until `distro extras decide` (M7) researches it and the user chooses. `catalog --write` creates a missing registry file and never touches an existing one, so decisions made there survive. Extra descriptors retain the `extras/<kind>/<name>/` layout; if multiple source/plugin/ref identities collide there, writing is refused before any output is created. Select one `--source` and `--ref`. `catalog --check` also reports orphan descriptors. Dot-only names are refused.

There is no commands core type. `kinds/command.yaml` is the only registry file today, because commands are the only extras in the catalogued sources.

## Source kinds

| kind | reads | normalization |
|---|---|---|
| `claude-marketplace` | `.claude-plugin/marketplace.json`, then each plugin's `plugin.json` | Claude Code rules below |
| `claude-plugin` | one plugin at `path` (default: repo root) | the same |
| `toolbox` | `components/plugins/<name>/plugin.yaml` and the component folders it lists | portable rules below; the generated Claude adapter is kept for passthrough |

### Claude Code plugins

- **Skills.** The default `skills/` folder is scanned one level deep. Paths in `plugin.json` `skills` add to it; a path may name one skill folder (it holds `SKILL.md`) or a folder of skill folders, and `.` names the plugin root. For a plugin at the marketplace root, a marketplace entry that lists skills stops the default scan. Folders under `skills/` that `plugin.json` does not list are not loaded and are reported as an `undeclared-skills` note (for `mattpocock/skills` these are `skills/misc` and `skills/in-progress`).
- **A declared folder with no skills in it** (for example a `skills/deprecated` that holds only a README) is a `no-skills-found` warning, never an error.
- **Other types.** Agents, output styles, hooks and MCP servers (`.mcp.json`, `hooks/hooks.json` and the manifest keys) become core components. Commands, themes, monitors, language servers, `bin/` and legacy workflow scripts become extras. Legacy workflow scripts are unsupported on every target until migrated to a skill; no native workflow placement is claimed. MCP bundles (`.mcpb`, `.dxt`) are recorded with a warning but not unpacked.
- **Paths.** Declared paths must start with `./`, contain no `..`, and exist. Marketplace entries whose `source` is another repository are listed under `external` and not followed.
- **Versions.** The manifest `version` wins over the marketplace entry's. A plugin with neither is versionless.

### The portable toolbox

`components/<type>/<name>/` folders are read by entry file: `SKILL.md`, `agent.md`, `hook.yaml`, `mcp.yaml`, `rules.md`, `style.md`. `command.md` and `policy.yaml` become extras. Each component's `depends_on` is checked: a missing target is an error, a target the plugin does not list is an error. A dependency-complete plugin therefore includes each direct dependency and validates that component’s own dependencies as well. Duplicate component paths, including aliases of the same real directory, are errors. Invalid entry YAML is a diagnostic and does not discard the remaining catalog.

**Workflows are skills.** The toolbox is converting its workflows into skills. A `components/workflows/<name>/workflow.md` in an older snapshot is read as a skill whose entry file is `workflow.md` and is marked `legacy: workflow`; it is never an extra and never a bare supporting folder. Once the toolbox has no `workflows/` folder, nothing here changes: they are ordinary skills.

**Cross-target source and passthrough.** The portable components are the source for building non-Claude targets. The generated Claude adapter (`adapters/claude/plugins/<name>`) is recorded as the plugin's `passthrough`, with its host path variables and kept folders, and is compared with `plugin.yaml` (`adapter-drift` warnings).

## Symlinks and boundaries

Claude adapters link their skills to `components/`, so symlinks are normal. The rules:

- Links resolve lexically inside the git tree. A link may point anywhere inside the repository and nowhere else.
- A link that climbs above the repository root, an absolute link, and a link loop are errors; a dangling link is a warning. The target of a refused link is never read.
- A component reached through a link records both `path` (where the plugin exposes it) and `realPath`, with `linked: true`. Its files are digested through the link, so a linked and an unlinked copy of the same content have the same digest.
- Submodules are not followed.

## Dependencies a build must keep

- **Folders a plugin needs that are not components.** A plugin in its own folder keeps every top-level folder that is not a standard component location (`workflows/`, `scripts/`, ...). A plugin at the repository root keeps only folders that a `${CLAUDE_PLUGIN_ROOT}/...` reference or a manifest path points at, and follows references found inside them. Each is recorded under `preserved` with its reason.
- **Path variables.** Every `${CLAUDE_PLUGIN_ROOT}`, `${CLAUDE_PLUGIN_DATA}`, `${CLAUDE_PROJECT_DIR}`, `${CLAUDE_PLUGIN_OPTION_*}` and `${user_config.*}` (and the bare `$NAME` forms) is recorded with file, line, form, the path that follows it and the component that owns the file. Binary files and files larger than 2 MiB are skipped; the token list does not establish complete rewriting coverage for them. Builders must preserve their bytes and explicitly handle or refuse any required rewriting. Unresolved dynamic paths preserve the existing top-level dependency directory with a warning.

## Versions

- A source that declares a version keeps it: `mattpocock-skills` v1.3.2 is `1.3.2`, built as `1.3.2+gd1478fc`.
- A source that declares none, such as `agent-toolbox` today, gets `version: null` and a built version of `0.0.0+g<shortsha>`. The `0.0.0` is a placeholder, not an upstream release. Semver ignores build metadata in precedence: compare the exact commit/build identity for installation state, not only semver precedence.

## Limits

- Only the first-party formats above are read. Rulesync is not used.
- Marketplace entries that point at other repositories, MCP bundles, and Claude plugin `dependencies` are recorded, not resolved.
- Reading a plugin does not execute anything and does not check that it works in any CLI. Whether each target can install a package is M2 onward.
- Path variables are recorded; rewriting them happens at build time (M2).

## Tests

`npm test` runs offline. Real repositories are covered through recorded snapshots (`test/fixtures/snapshots/`): the full tree listing, manifests, front matter and path-variable references of each commit, including the real toolbox workflow-to-skill migration at f5e42ba, without the rest of the content. `DISTRO_LIVE=1 npm test` re-records each commit from GitHub and fails if a snapshot differs or a tag now resolves elsewhere. `scripts/snapshot.ts` makes a snapshot.

Content digests include executable mode as well as path and blob identity. Repository URLs containing credentials or query parameters, git option arguments and remote-helper commands are refused; use a credential helper for authenticated access. Git working-tree environment overrides do not redirect source-cache reads.
