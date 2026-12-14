import { parse as parseYaml } from "yaml";
import { BoundaryError, basename, join, resolveWithin } from "../paths.ts";
import type {
  Agent, ExtraInstance, Hook, Mcp, OutputStyle, Package, Rule, Skill, SymlinkRef, TokenRef,
} from "../schemas/catalog.ts";
import { type SourceTree, realpath } from "../tree.ts";
import { type MarketplaceEntry, readClaudePlugin } from "./claude.ts";
import { Diags, collectSymlinks, describeDir, parseFrontmatter, readText, scanTokens, sortBy, str, strList } from "./util.ts";

/** Component directories under `components/` and the file that names each component's entry point. */
const LAYOUT: Record<string, { entry: string; type: "skill" | "agent" | "hook" | "mcp" | "rule" | "output-style" | "extra"; kind?: string; legacy?: string }> = {
  skills: { entry: "SKILL.md", type: "skill" },
  agents: { entry: "agent.md", type: "agent" },
  hooks: { entry: "hook.yaml", type: "hook" },
  mcp: { entry: "mcp.yaml", type: "mcp" },
  rules: { entry: "rules.md", type: "rule" },
  "output-styles": { entry: "style.md", type: "output-style" },
  commands: { entry: "command.md", type: "extra", kind: "command" },
  policies: { entry: "policy.yaml", type: "extra", kind: "policy" },
  // Retired layout: workflows are being converted to skills. A workflow still present in an older snapshot is
  // read as a skill whose entry file is workflow.md; it is never an extra and never a bare supporting folder.
  workflows: { entry: "workflow.md", type: "skill", legacy: "workflow" },
};

export interface ToolboxInput {
  tree: SourceTree;
  /** repo-relative folder holding `components/`, `adapters/` and the marketplace ("" for the repo root) */
  root: string;
  /** limit to these plugin names; default is every plugin.yaml */
  only?: string[];
}

export interface ToolboxPackage extends Omit<Package, "type" | "versionSource" | "builtVersion" | "version"> {
  version?: string;
  versionSource: "manifest" | "marketplace" | "none";
}

export function readToolbox(input: ToolboxInput): { packages: ToolboxPackage[]; diagnostics: Diags["list"] } {
  const { tree, root } = input;
  const top = new Diags();
  const pluginsDir = join(root, "components/plugins");
  const available = tree.list(pluginsDir).filter((e) => e.type === "dir").map((e) => basename(e.path));
  let names = available;
  if (input.only) {
    for (const n of input.only) if (!available.includes(n)) top.error("plugin-not-found", `plugin "${n}" has no components/plugins/${n}/plugin.yaml`, pluginsDir);
    names = available.filter((n) => input.only?.includes(n));
  }
  if (available.length === 0) top.error("no-plugins", "no components/plugins/*/plugin.yaml found", pluginsDir);

  // Claude adapter marketplace, used for passthrough
  const marketplace = new Map<string, MarketplaceEntry>();
  let marketplaceRoot = "";
  const mk = realpath(tree, join(root, ".claude-plugin/marketplace.json"));
  if (mk.ok && mk.entry.type === "file") {
    try {
      const j = JSON.parse(readText(tree, mk.path)) as { plugins?: MarketplaceEntry[] };
      for (const p of j.plugins ?? []) if (p && typeof p.name === "string") marketplace.set(p.name, p);
      marketplaceRoot = root;
    } catch (e) {
      top.error("marketplace-invalid", `marketplace.json is not valid JSON: ${(e as Error).message}`, mk.path);
    }
  }

  const packages: ToolboxPackage[] = [];
  for (const dirName of names) {
    packages.push(readOne(tree, root, dirName, marketplace.get(dirName), marketplaceRoot, marketplace.size > 0));
  }
  return { packages: sortBy(packages, (p) => p.name), diagnostics: top.list };
}

function readOne(tree: SourceTree, root: string, dirName: string, adapterEntry: MarketplaceEntry | undefined, marketplaceRoot: string, haveMarketplace: boolean): ToolboxPackage {
  const diags = new Diags();
  const pluginRoot = join(root, "components/plugins", dirName);
  const yamlPath = join(pluginRoot, "plugin.yaml");
  let doc: Record<string, unknown> = {};
  const y = realpath(tree, yamlPath);
  if (!y.ok || y.entry.type !== "file") diags.error("plugin-yaml-missing", `${yamlPath} not found`, yamlPath);
  else {
    try {
      const v = parseYaml(readText(tree, y.path));
      if (v && typeof v === "object" && !Array.isArray(v)) doc = v as Record<string, unknown>;
      else diags.error("plugin-yaml-invalid", "plugin.yaml must be a mapping", y.path);
    } catch (e) {
      diags.error("plugin-yaml-invalid", `plugin.yaml is not valid YAML: ${(e as Error).message}`, y.path);
    }
  }
  const name = str(doc.name) ?? dirName;
  if (name !== dirName) diags.error("name-mismatch", `plugin.yaml name "${name}" differs from its folder "${dirName}"`, yamlPath);

  const skills: Skill[] = [];
  const agents: Agent[] = [];
  const hooks: Hook[] = [];
  const mcp: Mcp[] = [];
  const rules: Rule[] = [];
  const styles: OutputStyle[] = [];
  const extras: ExtraInstance[] = [];
  const declared: string[] = [];
  const memberOf = new Map<string, string>(); // repo-relative component dir -> label
  const seenComponents = new Set<string>();
  const files = new Map<string, string>(); // real file -> owner label

  const listed = strList(doc.components);
  if (!Array.isArray(doc.components) || listed.length === 0) diags.error("no-components", "plugin.yaml lists no components", yamlPath);
  for (const raw of listed) {
    let rel: string;
    try {
      rel = resolveWithin(root, raw.replace(/^\.\//, ""));
    } catch (e) {
      if (e instanceof BoundaryError) diags.error(e.code, `component "${raw}": ${e.message}`, yamlPath);
      else throw e;
      continue;
    }
    // expected: components/<type>/<name>
    const base = join(root, "components");
    if (!rel.startsWith(base + "/") || rel.slice(base.length + 1).split("/").length !== 2) {
      diags.error("component-path-invalid", `component "${raw}" must be components/<type>/<name>`, yamlPath);
      continue;
    }
    const [typeDir, compName] = rel.slice(base.length + 1).split("/") as [string, string];
    declared.push(rel);
    const layout = LAYOUT[typeDir];
    const r = realpath(tree, rel);
    if (!r.ok || r.entry.type !== "dir") {
      diags.error("component-missing", `component "${raw}" is not a directory in the source`, rel);
      continue;
    }
    if (seenComponents.has(r.path)) {
      diags.error("duplicate-component", `component "${raw}" resolves to a component already listed in plugin.yaml`, rel);
      continue;
    }
    seenComponents.add(r.path);
    const kind = layout ? undefined : typeDir.replace(/s$/, "");
    if (!layout) diags.warn("unknown-component-type", `components/${typeDir} is not a known component folder; "${compName}" is kept as an extra of kind "${kind}"`, rel);
    const entryName = layout?.entry ?? "";
    const ent = layout ? realpath(tree, join(r.path, entryName)) : undefined;
    if (layout && (!ent || !ent.ok || ent.entry.type !== "file")) {
      diags.error("entry-missing", `${rel} has no ${entryName}`, rel);
      continue;
    }
    const entryPath = ent && ent.ok ? ent.path : undefined;
    let fm: Record<string, unknown> = {};
    if (entryPath) {
      const text = readText(tree, entryPath);
      try {
        const parsed = entryName.endsWith(".yaml") ? parseYaml(text) : parseFrontmatter(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("entry metadata must be a mapping");
        fm = parsed as Record<string, unknown>;
      } catch (e) {
        diags.error("entry-invalid", `${entryPath}: ${(e as Error).message}`, entryPath);
        continue;
      }
    }
    const fs = describeDir(tree, r.path, rel, diags);
    fs.files.forEach((f) => files.set(f.real, `${layout?.type ?? "extra"}:${str(fm.name) ?? compName}`));
    memberOf.set(rel, `${typeDir}/${compName}`);
    const dependsOn = strList(fm.depends_on).map((d) => d.replace(/^\.\//, "")).sort();
    const cname = str(fm.name) ?? compName;
    if (str(fm.name) && fm.name !== compName) diags.warn("component-name-mismatch", `${rel}: frontmatter name "${fm.name}" differs from folder "${compName}"`, entryPath);
    const base_ = {
      name: cname, path: rel, realPath: r.path, linked: r.links.length > 0 || fs.linked, entry: entryPath,
      description: str(fm.description), fileCount: fs.fileCount, digest: fs.digest,
      ...(dependsOn.length ? { dependsOn } : {}),
    };
    switch (layout?.type) {
      case "skill": {
        const legacy = layout.legacy;
        if (legacy) diags.info("legacy-workflow-as-skill", `components/workflows/${compName} is read as a skill (entry ${entryName}); toolbox is converting workflows to skills`, rel);
        skills.push({ type: "skill", ...base_, ...(legacy ? { legacy } : {}) });
        break;
      }
      case "agent": agents.push({ type: "agent", ...base_ }); break;
      case "rule": rules.push({ type: "rule", ...base_ }); break;
      case "output-style": styles.push({ type: "output-style", ...base_ }); break;
      case "hook": {
        const ev = fm.event;
        hooks.push({
          type: "hook", ...base_, events: strList(ev).sort(), requires: strList(fm.requirements).sort(),
        });
        break;
      }
      case "mcp": mcp.push({ type: "mcp", ...base_, transport: str(fm.transport) }); break;
      default:
        extras.push({
          kind: layout?.kind ?? (kind as string), name: cname, origin: "portable", purpose: str(fm.description) ?? "",
          files: fs.files.map((f) => f.real), entry: entryPath, requires: strList(fm.requirements).sort(),
          ...(dependsOn.length ? { dependsOn } : {}),
        });
    }
  }

  const skillNames = new Map<string, number>();
  for (const sk of skills) skillNames.set(sk.name, (skillNames.get(sk.name) ?? 0) + 1);
  for (const sk of skills) {
    if (sk.legacy && (skillNames.get(sk.name) ?? 0) > 1) diags.warn("legacy-workflow-name-collision", `workflow "${sk.name}" and a skill share the name "${sk.name}"; they cannot both install as skills until the workflow is converted or renamed`, sk.path);
  }

  // dependency closure: every depends_on must exist and belong to this plugin
  const allDeps: [string, string[]][] = [
    ...[...skills, ...agents, ...hooks, ...mcp, ...rules, ...styles].map((c): [string, string[]] => [c.path, c.dependsOn ?? []]),
    ...extras.map((e): [string, string[]] => [e.files[0] ? (e.entry ?? e.files[0]) : e.name, e.dependsOn ?? []]),
  ];
  for (const [from, deps] of allDeps) {
    for (const d of deps) {
      let norm: string;
      try {
        norm = resolveWithin(root, d);
      } catch {
        diags.error("dependency-escapes-root", `${from} depends on ${d}, which leaves the repository`, from);
        continue;
      }
      if (!realpath(tree, norm).ok) diags.error("dependency-missing", `${from} depends on ${d}, which does not exist`, from);
      else if (!memberOf.has(norm)) diags.error("dependency-not-in-plugin", `${from} depends on ${d}, which plugin.yaml does not list`, from);
    }
  }

  // portable components must not carry host tokens; if they do, record them
  const tokens: TokenRef[] = scanTokens(tree, [...files.keys()], (f) => files.get(f) ?? "preserved");
  // adapter code kept inside a component (components/<type>/<name>/adapters/<target>/) is the one place tokens may appear
  const stray = tokens.filter((t) => !t.file.split("/").includes("adapters"));
  if (stray.length > 0) diags.warn("native-token-in-portable-component", `${stray.length} host path variable(s) found in portable component files outside adapters/`, stray[0]?.file);

  // Claude adapter passthrough + cross-check
  let passthrough: Package["passthrough"];
  if (adapterEntry) {
    const src = adapterEntry.source;
    if (typeof src !== "string") {
      diags.warn("adapter-external", `marketplace entry for ${dirName} points at an external source`, undefined);
    } else {
      let adapterRoot: string | undefined;
      try {
        adapterRoot = resolveWithin(marketplaceRoot, src.replace(/^\.\//, ""));
      } catch {
        diags.error("adapter-escapes-root", `adapter source ${src} leaves the repository`);
      }
      if (adapterRoot !== undefined) {
        const a = readClaudePlugin({ tree, root: adapterRoot, entry: adapterEntry, fallbackName: dirName, atMarketplaceRoot: adapterRoot === marketplaceRoot });
        for (const d of a.diagnostics) diags.add(d.severity, `adapter:${d.code}`, d.message, d.path);
        passthrough = {
          target: "claude-code", root: adapterRoot, manifest: a.manifest, version: a.version,
          counts: {
            skills: a.components.skills.length, agents: a.components.agents.length, hooks: a.components.hooks.length,
            mcp: a.components.mcp.length, outputStyles: a.components.outputStyles.length,
            commands: a.extras.filter((e) => e.kind === "command").length, preserved: a.preserved.length,
          },
          tokens: a.tokens, preserved: a.preserved, symlinks: a.symlinks,
        };
        crossCheck(diags, dirName, { skills, agents, extras, hooks, styles }, a);
      }
    }
  } else if (haveMarketplace) {
    diags.info("not-in-marketplace", `${dirName} is not listed in the Claude marketplace; it has no passthrough package`);
  }

  const symlinks: SymlinkRef[] = [];
  const seen = new Set<string>();
  for (const c of [...skills, ...agents, ...hooks, ...mcp, ...rules, ...styles]) {
    for (const s of collectSymlinks(tree, c.realPath === "" ? "" : c.realPath)) {
      if (!seen.has(s.path)) {
        seen.add(s.path);
        symlinks.push(s);
      }
    }
  }
  for (const s of symlinks) {
    if (s.status === "escapes-root") diags.error("symlink-escapes-root", `${s.path} -> ${s.target} leaves the repository`, s.path);
    else if (s.status === "absolute") diags.error("symlink-absolute", `${s.path} -> ${s.target} is an absolute link`, s.path);
    else if (s.status === "loop") diags.error("symlink-loop", `${s.path} -> ${s.target} loops`, s.path);
  }

  return {
    name,
    description: str(doc.description),
    format: "toolbox",
    root: pluginRoot,
    version: passthrough?.version,
    versionSource: passthrough?.version ? "manifest" : "none",
    license: str(doc.license),
    components: {
      skills: sortBy(skills, (c) => `${c.name}\0${c.path}`),
      agents: sortBy(agents, (c) => c.name),
      hooks: sortBy(hooks, (c) => c.name),
      mcp: sortBy(mcp, (c) => c.name),
      rules: sortBy(rules, (c) => c.name),
      outputStyles: sortBy(styles, (c) => c.name),
    },
    extras: sortBy(extras, (e) => `${e.kind}/${e.name}`),
    preserved: [],
    tokens,
    symlinks: sortBy(symlinks, (s) => s.path),
    requiresPlugins: [],
    passthrough,
    diagnostics: diags.list,
  };
}

function crossCheck(
  diags: Diags,
  plugin: string,
  portable: { skills: Skill[]; agents: Agent[]; extras: ExtraInstance[]; hooks: Hook[]; styles: OutputStyle[] },
  adapter: ReturnType<typeof readClaudePlugin>,
): void {
  const set = (xs: string[]): string => [...new Set(xs)].sort().join(",");
  const real = portable.skills.filter((s) => !s.legacy).map((s) => s.name);
  const aSkills = adapter.components.skills.map((s) => s.name);
  if (real.length !== aSkills.length) diags.warn("adapter-drift", `adapter skill count differs for ${plugin}: portable ${real.length}, adapter ${aSkills.length}`);
  const aSkillsAll = new Set(aSkills);
  const missingSkills = real.filter((n) => !aSkillsAll.has(n));
  if (missingSkills.length) diags.warn("adapter-drift", `adapter for ${plugin} lacks skill(s) ${missingSkills.join(", ")}`);
  const extraSkills = aSkills.filter((n) => !portable.skills.some((s) => s.name === n));
  if (extraSkills.length) diags.warn("adapter-drift", `adapter for ${plugin} has skill(s) not in plugin.yaml: ${extraSkills.join(", ")}`);
  if (set(portable.agents.map((a) => a.name)) !== set(adapter.components.agents.map((a) => a.name))) {
    diags.warn("adapter-drift", `adapter agents differ for ${plugin}: portable [${set(portable.agents.map((a) => a.name))}] vs adapter [${set(adapter.components.agents.map((a) => a.name))}]`);
  }
  const pc = portable.extras.filter((e) => e.kind === "command").map((e) => e.name);
  const ac = adapter.extras.filter((e) => e.kind === "command").map((e) => e.name);
  if (set(pc) !== set(ac)) diags.warn("adapter-drift", `adapter commands differ for ${plugin}: portable [${set(pc)}] vs adapter [${set(ac)}]`);
  if (portable.styles.length !== adapter.components.outputStyles.length) diags.warn("adapter-drift", `adapter output styles differ for ${plugin}`);
}
