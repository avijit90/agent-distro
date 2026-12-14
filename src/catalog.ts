import { loadLock, loadSources } from "./config.ts";
import { openTree } from "./git.ts";
import { lockEntriesFor } from "./lock.ts";
import { hasErrors, normalizeSource } from "./normalize.ts";
import type { Catalog, SourceResult } from "./schemas/catalog.ts";
import type { LockFile } from "./schemas/lock.ts";
import { type Source, type SourcesFile, refsOf } from "./schemas/sources.ts";
import type { SourceTree } from "./tree.ts";

export type TreeFactory = (repo: string, commit: string) => SourceTree;

export interface BuildOptions {
  source?: string;
  ref?: string;
  trees?: TreeFactory;
}

export class CatalogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CatalogError";
  }
}

/** Normalize the locked refs of the selected sources. Only the locked commit is read; refs are never re-resolved here. */
export function buildCatalog(sources: SourcesFile, lock: LockFile | undefined, opts: BuildOptions = {}): Catalog {
  if (!lock) throw new CatalogError("sources.lock not found; run `distro lock` first");
  const trees = opts.trees ?? openTree;
  const selected: Source[] = sources.sources.filter((s) => !opts.source || s.id === opts.source);
  if (opts.source && selected.length === 0) throw new CatalogError(`no source "${opts.source}" in sources.yaml`);
  const results: SourceResult[] = [];
  for (const s of selected) {
    const entries = lockEntriesFor(lock, s);
    const missing = refsOf(s).filter((r) => !entries.some((e) => e.ref === r));
    if (missing.length) throw new CatalogError(`sources.lock has no entry for ${s.id}@${missing.join(", ")}; run \`distro lock\``);
    for (const e of entries) {
      if (opts.ref && e.ref !== opts.ref) continue;
      results.push(normalizeSource(s, e, trees(s.repo, e.commit)));
    }
  }
  if (opts.ref && results.length === 0) throw new CatalogError(`no locked ref "${opts.ref}"`);
  return { schema: 1, ok: results.every((r) => !hasErrors(r)), sources: results };
}

export function buildFromDir(dir: string, opts: BuildOptions = {}): Catalog {
  return buildCatalog(loadSources(dir), loadLock(dir), opts);
}

export function summarize(c: Catalog): string[] {
  const lines: string[] = [];
  for (const s of c.sources) {
    lines.push(`${s.id}@${s.ref} (${s.commit.slice(0, 7)}, ${s.kind})`);
    for (const p of s.packages) {
      const k = p.components;
      lines.push(
        `  ${p.name} ${p.version ?? "(no version)"} -> ${p.builtVersion}: ${k.skills.length} skills, ${k.agents.length} agents, ${k.hooks.length} hooks, ${k.mcp.length} mcp, ${k.rules.length} rules, ${k.outputStyles.length} output styles, ${p.extras.length} extras, ${p.preserved.length} preserved, ${p.tokens.length} token refs${p.passthrough && p.format === "toolbox" ? `; Claude adapter ${p.passthrough.root}: ${p.passthrough.preserved.length} preserved, ${p.passthrough.tokens.length} token refs` : ""}`,
      );
      for (const d of p.diagnostics) if (d.severity !== "info") lines.push(`    ${d.severity}: ${d.code}: ${d.message}`);
    }
    for (const d of s.diagnostics) if (d.severity !== "info") lines.push(`  ${d.severity}: ${d.code}: ${d.message}`);
  }
  return lines;
}
