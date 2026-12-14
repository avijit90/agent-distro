import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { ConfigError, parseWith } from "./config.ts";
import type { Catalog } from "./schemas/catalog.ts";
import { type ExtraFile, extraSchema } from "./schemas/extra.ts";
import { type KindFile, kindSchema } from "./schemas/kind.ts";
import { TARGETS } from "./schemas/common.ts";

type Seed = { description: string; origin: string; claude: string; evidence: string[]; notes?: string };

/**
 * Seed placements. The support matrix has no row for these kinds, so only the Claude Code location
 * (the harness each was authored for, documented in the Claude Code plugins reference) is filled in.
 * Every other target stays `undecided` until `distro extras decide` (M7) researches it and the user picks.
 */
const SEEDS: Record<string, Seed> = {
  command: {
    description: "An explicitly invoked slash command, a Markdown prompt file.",
    origin: "claude-code",
    claude: "native:commands/",
    evidence: ["https://code.claude.com/docs/en/plugins-reference#commands"],
    notes: "Not a core type. Plugin skills cover most uses and can also be invoked explicitly.",
  },
  policy: {
    description: "Intended permission or policy behaviour that a host enforces.",
    origin: "portable",
    claude: "undecided",
    evidence: [],
    notes: "Enforcement support must be declared per target before any placement is chosen.",
  },
  theme: {
    description: "A colour theme file.",
    origin: "claude-code",
    claude: "native:themes/",
    evidence: ["https://code.claude.com/docs/en/plugins-reference#standard-layout"],
  },
  monitor: {
    description: "A background process that starts with the session and reports changes.",
    origin: "claude-code",
    claude: "native:monitors/monitors.json",
    evidence: ["https://code.claude.com/docs/en/plugins-reference#monitors"],
  },
  "lsp-server": {
    description: "A language server configuration.",
    origin: "claude-code",
    claude: "native:.lsp.json",
    evidence: ["https://code.claude.com/docs/en/plugins-reference#lspservers"],
  },
  executable: {
    description: "A file placed on the shell PATH while the plugin is enabled.",
    origin: "claude-code",
    claude: "native:bin/",
    evidence: ["https://code.claude.com/docs/en/plugins-reference#standard-layout"],
  },
  workflow: {
    description: "A legacy workflow script requiring migration into a discoverable skill.",
    origin: "claude-code",
    claude: "unsupported",
    evidence: [],
    notes: "Workflow behavior is distributed as skills. Legacy scripts are inventoried without claiming a native workflow type.",
  },
};

export function seedKind(kind: string, origin = "unknown"): KindFile {
  const seed = SEEDS[kind];
  const placements = Object.fromEntries(TARGETS.map((t) => [t, kind === "workflow" ? "unsupported" : t === "claude-code" && seed ? seed.claude : "undecided"])) as KindFile["placements"];
  return {
    version: 1,
    kind,
    description: seed?.description ?? `Extra kind "${kind}" found while normalizing a source; describe it before deciding placements.`,
    origin: seed?.origin ?? origin,
    placements,
    ...(seed && seed.evidence.length ? { evidence: seed.evidence } : {}),
    ...(seed?.notes ? { notes: seed.notes } : {}),
  };
}

export function serializeKind(k: KindFile): string {
  return stringifyYaml(
    {
      version: 1,
      kind: k.kind,
      description: k.description,
      origin: k.origin,
      placements: Object.fromEntries(TARGETS.map((t) => [t, k.placements[t]])),
      ...(k.evidence ? { evidence: k.evidence } : {}),
      ...(k.notes ? { notes: k.notes } : {}),
    },
    { lineWidth: 0 },
  );
}

export function extraKindsIn(catalog: Catalog): Map<string, string> {
  const kinds = new Map<string, string>();
  for (const s of catalog.sources) for (const p of s.packages) for (const e of p.extras) if (!kinds.has(e.kind)) kinds.set(e.kind, e.origin);
  return kinds;
}

export function listKindFiles(dir: string): string[] {
  const d = join(dir, "kinds");
  return existsSync(d) ? readdirSync(d).filter((f) => f.endsWith(".yaml")).sort() : [];
}

/** Write a registry file for each extra kind that has none. Existing files (and the decisions in them) are never touched. */
export function seedMissingKinds(dir: string, catalog: Catalog): string[] {
  const written: string[] = [];
  for (const [kind, origin] of extraKindsIn(catalog)) {
    const file = join(dir, "kinds", `${kind}.yaml`);
    if (existsSync(file)) continue;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, serializeKind(seedKind(kind, origin)));
    written.push(`kinds/${kind}.yaml`);
  }
  return written;
}

export interface ValidationIssue {
  file: string;
  message: string;
}

export function validateKinds(dir: string, requiredKinds: Iterable<string> = []): { kinds: KindFile[]; issues: ValidationIssue[] } {
  const kinds: KindFile[] = [];
  const issues: ValidationIssue[] = [];
  for (const f of listKindFiles(dir)) {
    try {
      const k = parseWith(kindSchema, readFileSync(join(dir, "kinds", f), "utf8"), `kinds/${f}`);
      if (`${k.kind}.yaml` !== f) issues.push({ file: `kinds/${f}`, message: `file name must be ${k.kind}.yaml` });
      kinds.push(k);
    } catch (e) {
      issues.push({ file: `kinds/${f}`, message: (e as Error).message });
    }
  }
  const have = new Set(kinds.map((k) => k.kind));
  for (const r of requiredKinds) if (!have.has(r)) issues.push({ file: `kinds/${r}.yaml`, message: `no registry file for extra kind "${r}"` });
  return { kinds, issues };
}

// ---- extras/<kind>/<name>/extra.yaml -----------------------------------------------------------

export function extraPath(kind: string, name: string): string {
  const safe = name.replace(/[^A-Za-z0-9._-]+/g, "-");
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(kind) || !/[A-Za-z0-9]/.test(safe)) throw new ConfigError("extra kind/name must identify a safe non-dot directory");
  return join("extras", kind, safe, "extra.yaml");
}

export function toExtraFile(catalog: Catalog): { path: string; data: ExtraFile }[] {
  const out: { path: string; data: ExtraFile }[] = [];
  for (const s of catalog.sources) {
    for (const p of s.packages) {
      for (const e of p.extras) {
        out.push({
          path: extraPath(e.kind, e.name),
          data: {
            version: 1, kind: e.kind, name: e.name, origin: e.origin, purpose: e.purpose,
            source: { id: s.id, ref: s.ref, commit: s.commit, plugin: p.name },
            files: e.files, ...(e.entry ? { entry: e.entry } : {}), ...(e.inline ? { inline: true } : {}),
            requires: e.requires, ...(e.dependsOn ? { dependsOn: e.dependsOn } : {}),
          },
        });
      }
    }
  }
  return out;
}

export function serializeExtra(e: ExtraFile): string {
  return stringifyYaml(e, { lineWidth: 0 });
}

/** Detect ambiguous output before writing anything. Select one ref/source when paths overlap. */
export function extraCollisions(entries: ReturnType<typeof toExtraFile>): string[] {
  const seen = new Map<string, ExtraFile>();
  const collisions: string[] = [];
  for (const { path, data } of entries) {
    const prev = seen.get(path);
    if (prev && serializeExtra(prev) !== serializeExtra(data)) {
      collisions.push(`${path}: multiple source/plugin/ref identities; select --source and --ref before writing extras`);
    }
    seen.set(path, data);
  }
  return [...new Set(collisions)];
}

export function listExtraFiles(dir: string): string[] {
  const out: string[] = [];
  const visit = (rel: string): void => {
    if (!existsSync(join(dir, rel))) return;
    for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const child = join(rel, entry.name);
      if (entry.isDirectory()) visit(child);
      else if (entry.name === "extra.yaml") out.push(child);
    }
  };
  visit("extras");
  return out.sort();
}

export function writeExtras(dir: string, catalog: Catalog): { written: string[]; collisions: string[] } {
  const written: string[] = [];
  const entries = toExtraFile(catalog);
  const collisions = extraCollisions(entries);
  if (collisions.length) return { written, collisions };
  for (const { path, data } of entries) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, serializeExtra(data));
    written.push(path);
  }
  return { written, collisions };
}

export function validateExtras(dir: string): { extras: ExtraFile[]; issues: ValidationIssue[] } {
  const extras: ExtraFile[] = [];
  const issues: ValidationIssue[] = [];
  const root = join(dir, "extras");
  if (!existsSync(root)) return { extras, issues };
  for (const kind of readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
    for (const name of readdirSync(join(root, kind), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
      const rel = join("extras", kind, name, "extra.yaml");
      const file = join(dir, rel);
      if (!existsSync(file)) {
        issues.push({ file: rel, message: "missing extra.yaml" });
        continue;
      }
      try {
        const x = parseWith(extraSchema, readFileSync(file, "utf8"), rel);
        if (x.kind !== kind) issues.push({ file: rel, message: `kind "${x.kind}" does not match folder "${kind}"` });
        extras.push(x);
      } catch (e) {
        issues.push({ file: rel, message: (e as Error).message });
      }
    }
  }
  return { extras, issues };
}
