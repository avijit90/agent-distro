# Release build preview

`npm run release:build -- <catalog-dir> <new-output-dir>` creates a local,
new output directory from the commits in `sources.lock`. The build never
creates or updates a Git ref and never pushes. The catalog must normalize
without errors. Rebuilding into an existing directory is refused.

Each source/package/commit has a separate directory and an immutable proposed
package tag containing its built version and full source commit. Claude Code
and Codex layouts contain their respective marketplace and plugin. OpenCode
and Pi contain the portable builder's files. `release.json` records unavailable
native adapters, unsupported portable components and configuration still
needed by the host. Configuration paths use the explicit
`/__agent_distro_release_root__` token: a consumer must replace it with the
absolute installed package path before applying configuration. OpenCode agent
links are relative to their generated files.

This is a build preview. There is no automatic publishing workflow or direct native installation guarantee yet.
In particular, configuration contributions require an installer, and current
hook/command behavior inherits the portable builders' current limitations.
Gemini and agy are outside this preview. Do not advertise its output as a
published marketplace until those integration and native installation checks
are complete.

`npm run release:plan -- <output-dir>` builds deterministic, parentless Git
commit objects for each available package target and compares their intended refs with `origin`.
It lists new and unchanged tags and refuses an existing tag with different
content. Package tag identity components are UTF-8 hex encoded to accommodate valid
catalog names that are not valid Git ref components. Each target tag includes the generated tree object ID, so builder changes cannot
move an existing tag. Each points at its target layout as the Git root, including the Pi
package manifest and native marketplace manifests. Portable roots also include
`.agent-distro-release.json` with unsupported components and configuration templates. The planner writes Git objects but never refs by default. The `release preview` CI workflow runs these two steps
on pull requests and pushes to main with read-only repository permissions. It is deliberately not a publishing workflow. After explicit authorization,
`DISTRO_RELEASE_PUBLISH=1 npm run release:plan -- <output-dir> --execute`
can perform one atomic push of the generated `releases` branch and new target
tags. The branch update is based on the observed remote tip and uses a lease;
existing conflicting tags cause refusal. This publishing path has not been
executed or tested against a remote service and must be independently reviewed
before use. The CI workflow never invokes it.
