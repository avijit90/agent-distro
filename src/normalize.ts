import { join, resolveWithin } from "./paths.ts";
import { readClaudePlugin, type MarketplaceEntry } from "./readers/claude.ts";
import { Diags, readText } from "./readers/util.ts";
import { readToolbox } from "./readers/toolbox.ts";
import type { Package, SourceResult } from "./schemas/catalog.ts";
import type { LockEntry } from "./schemas/lock.ts";
import type { Source } from "./schemas/sources.ts";
import { type SourceTree, realpath } from "./tree.ts";

function builtVersion(version: string | undefined, commit: string): string {
  return `${version ?? "0.0.0"}+g${commit.slice(0, 7)}`;
}

function finish(p: Omit<Package, "type" | "version" | "versionSource" | "builtVersion"> & { version?: string; versionSource: "manifest" | "marketplace" | "none" }, commit: string): Package {
  const { version, versionSource, ...rest } = p;
  return {
    type: "plugin",
    ...rest,
    version: version ?? null,
    versionSource: version ? versionSource === "none" ? "manifest" : versionSource : "commit",
    builtVersion: builtVersion(version, commit),
  };
}

/** Read one locked ref of one source into packages of normalized components. */
export function normalizeSource(source: Source, lock: LockEntry, tree: SourceTree): SourceResult {
  const diags = new Diags();
  const base = source.path ?? "";
  const packages: Package[] = [];
  const external: SourceResult["external"] = [];
  const only = source.plugins;

  if (source.kind === "toolbox") {
    const r = readToolbox({ tree, root: base, only });
    r.diagnostics.forEach((d) => diags.add(d.severity, d.code, d.message, d.path));
    for (const p of r.packages) packages.push(finish(p, lock.commit));
  } else if (source.kind === "claude-plugin") {
    const r = readClaudePlugin({ tree, root: base, fallbackName: source.id, atMarketplaceRoot: false });
    packages.push(finish(claudePackage(r, base), lock.commit));
  } else {
    const mk = realpath(tree, join(base, ".claude-plugin/marketplace.json"));
    if (!mk.ok || mk.entry.type !== "file") {
      diags.error("marketplace-missing", `${join(base, ".claude-plugin/marketplace.json")} not found`);
    } else {
      let doc: { name?: string; plugins?: MarketplaceEntry[]; metadata?: { pluginRoot?: string } } = {};
      try {
        doc = JSON.parse(readText(tree, mk.path));
      } catch (e) {
        diags.error("marketplace-invalid", `marketplace.json is not valid JSON: ${(e as Error).message}`, mk.path);
      }
      const pluginRoot = typeof doc.metadata?.pluginRoot === "string" ? doc.metadata.pluginRoot : "";
      const entries = Array.isArray(doc.plugins) ? doc.plugins : [];
      const known = new Set(entries.map((e) => e?.name));
      for (const n of only ?? []) if (!known.has(n)) diags.error("plugin-not-found", `marketplace has no plugin "${n}"`, mk.path);
      for (const e of entries) {
        if (!e || typeof e.name !== "string") {
          diags.error("marketplace-entry-invalid", "a marketplace plugin entry has no name", mk.path);
          continue;
        }
        if (only && !only.includes(e.name)) continue;
        const src = e.source;
        if (typeof src !== "string") {
          const desc = src && typeof src === "object" ? JSON.stringify(src) : String(src);
          external.push({ name: e.name, source: desc });
          diags.warn("external-plugin-source", `plugin "${e.name}" comes from another repository (${desc}); not followed in M1`, mk.path);
          continue;
        }
        let root: string;
        try {
          const rel = src.startsWith("./") || src === "." ? src : pluginRoot ? join(pluginRoot, src) : src;
          root = resolveWithin(base, rel.replace(/^\.\//, ""));
        } catch (err) {
          diags.error("plugin-source-escapes-root", `plugin "${e.name}" source "${src}" leaves the repository: ${(err as Error).message}`, mk.path);
          continue;
        }
        const r = readClaudePlugin({ tree, root, entry: e, fallbackName: e.name, atMarketplaceRoot: root === base });
        packages.push(finish(claudePackage(r, root), lock.commit));
      }
    }
  }
  if (source.fork) for (const pkg of packages) pkg.builtVersion = `${source.fork.upstreamVersion}+${source.id}.${source.fork.revision}`;
  packages.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return {
    id: source.id,
    ...(source.upstream ? { upstream: source.upstream } : {}),
    ...(source.fork ? { fork: source.fork } : {}),
    repo: source.repo,
    kind: source.kind,
    ref: lock.ref,
    refKind: lock.refKind,
    commit: lock.commit,
    packages,
    external,
    diagnostics: diags.list,
  };
}

function claudePackage(r: ReturnType<typeof readClaudePlugin>, root: string) {
  return {
    name: r.name,
    description: r.description,
    format: "claude" as const,
    root,
    version: r.version,
    versionSource: r.versionSource,
    license: r.license,
    author: r.author,
    components: r.components,
    extras: r.extras,
    preserved: r.preserved,
    tokens: r.tokens,
    symlinks: r.symlinks,
    requiresPlugins: r.requiresPlugins,
    passthrough: {
      target: "claude-code" as const,
      root,
      manifest: r.manifest,
      version: r.version,
      counts: {
        skills: r.components.skills.length, agents: r.components.agents.length, hooks: r.components.hooks.length,
        mcp: r.components.mcp.length, outputStyles: r.components.outputStyles.length,
        commands: r.extras.filter((e) => e.kind === "command").length, preserved: r.preserved.length,
      },
      // for a Claude-format source the package is its own passthrough; the detail lives on the package
      tokens: [],
      preserved: [],
      symlinks: [],
    },
    diagnostics: r.diagnostics,
  };
}

export function hasErrors(r: SourceResult): boolean {
  return r.diagnostics.some((d) => d.severity === "error") || r.packages.some((p) => p.diagnostics.some((d) => d.severity === "error"));
}
