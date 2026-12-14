# Project pins

Place an `installs.yaml` in the project folder:

```yaml
version: 1
installs:
  - source: toolbox
    name: example
    ref: main
    target: claude-code
```

Run `distro project-lock --dir <catalog> --project <folder>` and commit both `installs.yaml` and the generated `installs.lock`. Locking reads the catalog's existing `sources.lock`; it does not update refs. It validates all selections and supported components before replacing the lock. Run `distro sync --project <folder> --dry-run` to validate and preview, then omit `--dry-run` to install. A copied project needs the lock and access to the pinned repository commit (or an existing distro Git cache), but does not need the original catalog. Sync never resolves a named ref; an unavailable commit fails. To change pins, update the catalog lock if needed and explicitly run project-lock again.

The lock records repository and selection metadata and full commits, without timestamps or catalog paths. Local repository paths are rejected because they are not portable. Offline fixture tests may opt in with `DISTRO_PROJECT_ALLOW_LOCAL_REPOS=1`; such locks are not portable. Manifest and lock must be regular files, and duplicate package/target selections are rejected. Sync validates the entire plan before native installs, then reports success or failure per entry; a later failure does not roll back earlier installs. Sync does not prune or uninstall removed entries. Native installer ownership and shared marketplace restrictions still apply; independent project-specific marketplace identities are not provided by this layer.
