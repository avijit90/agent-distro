import { BoundaryError, basename, isWithin, join, manifestPath, relativeTo } from "../paths.ts";
import type {
  Agent, Component, ExtraInstance, Hook, Mcp, OutputStyle, Package, Preserved, Skill, SymlinkRef, TokenRef,
} from "../schemas/catalog.ts";
import { type SourceTree, realpath, walkFiles } from "../tree.ts";
import {
  Diags, collectSymlinks, describeDir, describeFile, digestOf, parseFrontmatter, parseJson, readText, scanTokens, sortBy, str,
  strList, stem,
} from "./util.ts";

export interface MarketplaceEntry {
  name: string;
  source?: unknown;
  version?: string;
  description?: string;
  strict?: boolean;
  [k: string]: unknown;
}

export interface ClaudeInput {
  tree: SourceTree;
  /** repo-relative plugin root; "" for the repo root */
  root: string;
  entry?: MarketplaceEntry;
  fallbackName: string;
  /** true when the plugin root is the marketplace root (default `skills/` is then not scanned if the entry lists skills) */
  atMarketplaceRoot: boolean;
}

export interface ClaudeResult {
  name: string;
  description?: string;
  version?: string;
  versionSource: "manifest" | "marketplace" | "none";
  license?: string;
  author?: string;
  manifest?: string;
  components: Package["components"];
  extras: ExtraInstance[];
  preserved: Preserved[];
  tokens: TokenRef[];
  symlinks: SymlinkRef[];
  requiresPlugins: string[];
  diagnostics: Diags["list"];
  /** non-component top-level dirs that exist at the plugin root (for adapter cross-checks) */
  rootDirs: string[];
}

interface Located {
  /** path as the plugin exposes it (repo-relative) */
  view: string;
  real: string;
  linked: boolean;
  type: "file" | "dir";
}

type Collected = { comp: Component; files: string[] };

export function readClaudePlugin(input: ClaudeInput): ClaudeResult {
  const { tree, root } = input;
  const diags = new Diags();
  const at = (rel: string): string => join(root, rel);

  // --- manifest -----------------------------------------------------------
  let manifest: Record<string, unknown> = {};
  let manifestPathReal: string | undefined;
  const mp = realpath(tree, at(".claude-plugin/plugin.json"));
  if (mp.ok && mp.entry.type === "file") {
    manifestPathReal = mp.path;
    try {
      const v = parseJson(readText(tree, mp.path));
      if (v && typeof v === "object" && !Array.isArray(v)) manifest = v as Record<string, unknown>;
      else diags.error("manifest-invalid", "plugin.json must be a JSON object", mp.path);
    } catch (e) {
      diags.error("manifest-invalid", `plugin.json is not valid JSON: ${(e as Error).message}`, mp.path);
    }
  }
  const entry = input.entry;
  const strict = entry?.strict !== false;
  if (entry && manifestPathReal && !strict) {
    for (const k of ["commands", "agents", "skills", "hooks", "outputStyles", "themes"]) {
      if (entry[k] !== undefined) diags.error("conflicting-manifests", `marketplace entry sets "${k}" with strict:false and the plugin has its own plugin.json`, manifestPathReal);
    }
  }

  const name = str(manifest.name) ?? str(entry?.name) ?? input.fallbackName;
  if (str(manifest.name) && str(entry?.name) && manifest.name !== entry?.name) {
    diags.warn("name-mismatch", `marketplace entry name "${entry?.name}" differs from manifest name "${manifest.name}"`, manifestPathReal);
  }
  const mVersion = str(manifest.version);
  const eVersion = str(entry?.version);
  const version = mVersion ?? eVersion;
  const versionSource = mVersion ? "manifest" : eVersion ? "marketplace" : "none";
  const authorRaw = manifest.author ?? entry?.author;
  const author = typeof authorRaw === "string" ? authorRaw : str((authorRaw as { name?: unknown } | undefined)?.name);

  // --- locating declared paths ----------------------------------------------
  const locate = (raw: unknown, label: string, allowRoot = false): Located | undefined => {
    if (typeof raw !== "string") {
      diags.error("path-invalid", `${label}: expected a string path`, manifestPathReal);
      return undefined;
    }
    let rel: string;
    try {
      rel = manifestPath(raw);
    } catch (e) {
      if (e instanceof BoundaryError) diags.error(e.code, `${label}: ${e.message}`, manifestPathReal);
      else throw e;
      return undefined;
    }
    if (rel === "" && !allowRoot) {
      diags.error("path-invalid", `${label}: "${raw}" names the plugin root`, manifestPathReal);
      return undefined;
    }
    const view = at(rel);
    const r = realpath(tree, view);
    if (!r.ok) {
      const code = r.code === "missing" ? "path-not-found" : r.code === "escapes-root" ? "symlink-escapes-root" : `symlink-${r.code}`;
      diags.error(code, `${label}: ${r.message}`, view);
      return undefined;
    }
    if (r.entry.type !== "dir" && r.entry.type !== "file") {
      diags.error("path-invalid", `${label}: ${view} is not a file or directory`, view);
      return undefined;
    }
    return { view, real: r.path, linked: r.links.length > 0, type: r.entry.type };
  };

  const collected: Collected[] = [];
  const extras: ExtraInstance[] = [];
  const preservedPaths = new Map<string, { reason: Preserved["reason"]; by: Set<string> }>();
  const addPreserved = (path: string, reason: Preserved["reason"], by: string): void => {
    const cur = preservedPaths.get(path);
    if (cur) {
      cur.by.add(by);
      if (reason === "token-reference") cur.reason = "token-reference";
    } else preservedPaths.set(path, { reason, by: new Set([by]) });
  };
  const claimed = new Set<string>(); // real paths already turned into components

  const listChildren = (dir: string): { name: string; real: string; type: string; linked: boolean }[] => {
    const out: { name: string; real: string; type: string; linked: boolean }[] = [];
    for (const c of tree.list(dir)) {
      const nm = basename(c.path);
      if (nm === ".git") continue;
      if (c.type === "symlink") {
        const r = realpath(tree, c.path);
        if (!r.ok) {
          diags.add(r.code === "missing" ? "warning" : "error", r.code === "missing" ? "dangling-symlink" : `symlink-${r.code}`, r.message, c.path);
          continue;
        }
        out.push({ name: nm, real: r.path, type: r.entry.type, linked: true });
      } else out.push({ name: nm, real: c.path, type: c.type, linked: false });
    }
    return out;
  };

  // --- skills -----------------------------------------------------------------
  const skillFrom = (viewDir: string, realDir: string, linked: boolean, fallback: string): void => {
    if (claimed.has(`skill:${realDir}`)) return;
    claimed.add(`skill:${realDir}`);
    const skillMd = realpath(tree, join(realDir, "SKILL.md"));
    const entryPath = skillMd.ok ? skillMd.path : join(realDir, "SKILL.md");
    const fm = parseFrontmatter(readText(tree, entryPath));
    const fs = describeDir(tree, realDir, viewDir, diags);
    const comp: Skill = {
      type: "skill",
      name: str(fm.name) ?? fallback,
      path: viewDir,
      realPath: realDir,
      linked: linked || fs.linked,
      entry: entryPath,
      description: str(fm.description),
      fileCount: fs.fileCount,
      digest: fs.digest,
    };
    collected.push({ comp, files: fs.files.map((f) => f.real) });
  };
  const hasSkillMd = (real: string): boolean => {
    const r = realpath(tree, join(real, "SKILL.md"));
    return r.ok && r.entry.type === "file";
  };
  const skillsFromDir = (loc: Located, label: string, declared: boolean): void => {
    if (loc.type !== "dir") {
      diags.error("not-a-directory", `${label}: ${loc.view} must be a directory`, loc.view);
      return;
    }
    if (hasSkillMd(loc.real)) {
      skillFrom(loc.view, loc.real, loc.linked, loc.view === root ? input.fallbackName : basename(loc.view));
      return;
    }
    let found = 0;
    for (const c of listChildren(loc.real)) {
      if (c.type === "dir" && hasSkillMd(c.real)) {
        skillFrom(join(loc.view, c.name), c.real, loc.linked || c.linked, c.name);
        found++;
      }
    }
    if (found === 0) {
      // a declared folder that holds nothing (for example a deprecated-skills folder with only a README) is not an error
      if (declared) diags.warn("no-skills-found", `${loc.view} holds no SKILL.md and no <name>/SKILL.md folders`, loc.view);
    }
  };

  const declaredSkills = [...strList(manifest.skills), ...strList(entry?.skills)];
  const entryListsSkills = strList(entry?.skills).length > 0;
  for (const raw of declaredSkills) {
    const loc = locate(raw, `skills "${raw}"`, true);
    if (loc) skillsFromDir(loc, `skills "${raw}"`, true);
  }
  const scanDefaultSkills = !(entryListsSkills && input.atMarketplaceRoot);
  const defaultSkills = realpath(tree, at("skills"));
  if (scanDefaultSkills && defaultSkills.ok && defaultSkills.entry.type === "dir") {
    skillsFromDir({ view: at("skills"), real: defaultSkills.path, linked: defaultSkills.links.length > 0, type: "dir" }, "skills/", false);
  } else if (!scanDefaultSkills && defaultSkills.ok) {
    diags.info("default-skills-not-scanned", "the marketplace entry lists skills at the marketplace root, so the default skills/ folder is not scanned", at("skills"));
  }
  if (declaredSkills.length === 0 && !defaultSkills.ok && hasSkillMd(root)) {
    skillFrom(root, root, false, input.fallbackName); // a plugin with SKILL.md at its root and no skills/ is one skill
  }
  // report SKILL.md files that exist but are not loaded (e.g. upstream's frozen or in-progress folders)
  if (defaultSkills.ok && defaultSkills.entry.type === "dir") {
    const loadedRoots = collected.filter((c) => c.comp.type === "skill").map((c) => c.comp.realPath);
    const stray: string[] = [];
    const { files } = walkFiles(tree, defaultSkills.path);
    for (const f of files) {
      if (basename(f.real) !== "SKILL.md") continue;
      const dir = f.real.slice(0, -"/SKILL.md".length);
      if (!loadedRoots.some((r) => isWithin(r, dir))) stray.push(dir);
    }
    if (stray.length > 0) {
      diags.info("undeclared-skills", `${stray.length} skill folder(s) under skills/ are not loaded because plugin.json does not list them: ${stray.slice(0, 12).join(", ")}${stray.length > 12 ? ", ..." : ""}`, at("skills"));
    }
  }

  // --- agents ---------------------------------------------------------------------
  const agentFile = (view: string, real: string, nm: string, linked: boolean): void => {
    if (claimed.has(`agent:${real}`)) return;
    claimed.add(`agent:${real}`);
    const fm = parseFrontmatter(readText(tree, real));
    const fs = describeFile(tree, real);
    const comp: Agent = {
      type: "agent", name: str(fm.name) ?? nm, path: view, realPath: real, linked, entry: real,
      description: str(fm.description), fileCount: 1, digest: fs.digest,
    };
    collected.push({ comp, files: [real] });
  };
  const mdFilesIn = (loc: Located, recursive: boolean): { view: string; real: string; rel: string; linked: boolean }[] => {
    const { files } = walkFiles(tree, loc.real);
    return files
      .filter((f) => f.rel.endsWith(".md") && (recursive || !f.rel.includes("/")))
      .map((f) => ({ view: join(loc.view, f.rel), real: f.real, rel: f.rel, linked: loc.linked || f.linked }));
  };
  const agentDecl = manifest.agents !== undefined ? strList(manifest.agents) : null;
  for (const raw of [...(agentDecl ?? []), ...strList(entry?.agents)]) {
    const loc = locate(raw, `agents "${raw}"`);
    if (!loc) continue;
    if (loc.type === "dir") diags.error("agents-directory", `agents "${raw}": agents must name .md files, not directories`, loc.view);
    else agentFile(loc.view, loc.real, stem(loc.view), loc.linked);
  }
  if (agentDecl === null) {
    const d = realpath(tree, at("agents"));
    if (d.ok && d.entry.type === "dir") {
      for (const f of mdFilesIn({ view: at("agents"), real: d.path, linked: d.links.length > 0, type: "dir" }, true)) {
        agentFile(f.view, f.real, f.rel.replace(/\.md$/, "").replace(/\//g, ":"), f.linked);
      }
    }
  } else if (realpath(tree, at("agents")).ok) {
    diags.info("default-folder-ignored", 'default agents/ folder is ignored because the manifest sets "agents"', at("agents"));
  }

  // --- output styles ------------------------------------------------------------------
  const styleFile = (view: string, real: string, linked: boolean): void => {
    if (claimed.has(`style:${real}`)) return;
    claimed.add(`style:${real}`);
    const fm = parseFrontmatter(readText(tree, real));
    const fs = describeFile(tree, real);
    const comp: OutputStyle = {
      type: "output-style", name: str(fm.name) ?? stem(view), path: view, realPath: real, linked, entry: real,
      description: str(fm.description), fileCount: 1, digest: fs.digest,
    };
    collected.push({ comp, files: [real] });
  };
  const styleDecl = manifest.outputStyles !== undefined ? strList(manifest.outputStyles) : null;
  const styleRoots = styleDecl ?? ["./output-styles"];
  for (const raw of [...styleRoots, ...strList(entry?.outputStyles)]) {
    if (styleDecl === null && raw === "./output-styles" && !realpath(tree, at("output-styles")).ok) continue;
    const loc = locate(raw, `outputStyles "${raw}"`);
    if (!loc) continue;
    if (loc.type === "file") styleFile(loc.view, loc.real, loc.linked);
    else for (const f of mdFilesIn(loc, false)) styleFile(f.view, f.real, f.linked);
  }

  // --- commands (extras: there is no commands core type) -----------------------------------------
  const addExtra = (e: ExtraInstance): void => {
    if (!extras.some((x) => x.kind === e.kind && x.name === e.name)) extras.push(e);
  };
  const commandFile = (real: string, nm: string, desc?: string): void => {
    const fm = parseFrontmatter(readText(tree, real));
    addExtra({ kind: "command", name: nm, origin: "claude-code", purpose: desc ?? str(fm.description) ?? "", files: [real], entry: real, requires: [] });
  };
  const cmdDecl = manifest.commands;
  const defaultCommands = cmdDecl === undefined;
  const cmdPaths: unknown[] = [];
  if (typeof cmdDecl === "string") cmdPaths.push(cmdDecl);
  else if (Array.isArray(cmdDecl)) cmdPaths.push(...cmdDecl);
  else if (defaultCommands && realpath(tree, at("commands")).ok) cmdPaths.push("./commands");
  cmdPaths.push(...strList(entry?.commands));
  for (const raw of cmdPaths) {
    const loc = locate(raw, `commands "${String(raw)}"`);
    if (!loc) continue;
    if (loc.type === "file") commandFile(loc.real, stem(loc.view));
    else for (const f of mdFilesIn(loc, false)) commandFile(f.real, stem(f.view));
  }
  if (cmdDecl && typeof cmdDecl === "object" && !Array.isArray(cmdDecl)) {
    for (const [cname, v] of Object.entries(cmdDecl as Record<string, Record<string, unknown>>)) {
      const hasSource = typeof v?.source === "string";
      const hasContent = typeof v?.content === "string";
      if (hasSource === hasContent) {
        diags.error("command-invalid", `commands.${cname} must set exactly one of "source" or "content"`, manifestPathReal);
        continue;
      }
      if (hasSource) {
        const loc = locate(v.source, `commands.${cname}.source`);
        if (loc && loc.type === "file") commandFile(loc.real, cname, str(v.description));
      } else {
        addExtra({ kind: "command", name: cname, origin: "claude-code", purpose: str(v?.description) ?? "", files: [], inline: true, requires: [] });
      }
    }
  } else if (cmdDecl !== undefined && realpath(tree, at("commands")).ok) {
    diags.info("default-folder-ignored", 'default commands/ folder is ignored because the manifest sets "commands"', at("commands"));
  }

  // --- hooks -------------------------------------------------------------------------------------
  const hookConfigs: { name: string; file?: string; data: unknown; linked: boolean }[] = [];
  const loadJson = (real: string, label: string): unknown => {
    try {
      return parseJson(readText(tree, real));
    } catch (e) {
      diags.error("json-invalid", `${label}: ${(e as Error).message}`, real);
      return undefined;
    }
  };
  const defaultHooks = realpath(tree, at("hooks/hooks.json"));
  if (defaultHooks.ok && defaultHooks.entry.type === "file") {
    hookConfigs.push({ name: "hooks", file: defaultHooks.path, data: loadJson(defaultHooks.path, "hooks/hooks.json"), linked: defaultHooks.links.length > 0 });
  }
  const hookDecls = [manifest.hooks, entry?.hooks].flatMap((h) => (h === undefined ? [] : Array.isArray(h) ? h : [h]));
  let inlineN = 0;
  for (const h of hookDecls) {
    if (typeof h === "string") {
      const loc = locate(h, `hooks "${h}"`);
      if (loc && loc.type === "file") {
        hookConfigs.push({ name: stem(loc.view), file: loc.real, data: loadJson(loc.real, h), linked: loc.linked });
        addPreserved(loc.real, "manifest-path", "manifest");
      }
    } else if (h && typeof h === "object") hookConfigs.push({ name: `inline-${++inlineN}`, data: { hooks: h }, linked: false });
  }
  for (const hc of hookConfigs) {
    const events = (hc.data && typeof hc.data === "object" ? ((hc.data as { hooks?: unknown }).hooks ?? undefined) : undefined) as Record<string, unknown> | undefined;
    if (!events || typeof events !== "object") {
      if (hc.data !== undefined) diags.error("hooks-invalid", `hook config ${hc.name} has no top-level "hooks" event map`, hc.file);
      continue;
    }
    let handlers = 0;
    for (const groups of Object.values(events)) {
      for (const g of Array.isArray(groups) ? groups : []) handlers += Array.isArray((g as { hooks?: unknown })?.hooks) ? ((g as { hooks: unknown[] }).hooks.length) : 0;
    }
    const files = hc.file ? [hc.file] : [];
    const comp: Hook = {
      type: "hook", name: hc.name, path: hc.file ?? "", realPath: hc.file ?? "", linked: hc.linked, entry: hc.file,
      fileCount: files.length, digest: hc.file ? describeFile(tree, hc.file).digest : digestOf(tree, []),
      events: Object.keys(events).sort(), handlers, inline: hc.file ? undefined : true,
    };
    collected.push({ comp, files });
  }

  // --- MCP ------------------------------------------------------------------------------------------
  const mcpSources: { file?: string; data: unknown; linked: boolean }[] = [];
  const defaultMcp = realpath(tree, at(".mcp.json"));
  if (defaultMcp.ok && defaultMcp.entry.type === "file") mcpSources.push({ file: defaultMcp.path, data: loadJson(defaultMcp.path, ".mcp.json"), linked: defaultMcp.links.length > 0 });
  const mcpDecls = [manifest.mcpServers, entry?.mcpServers].flatMap((h) => (h === undefined ? [] : Array.isArray(h) ? h : [h]));
  for (const d of mcpDecls) {
    if (typeof d === "string") {
      if (/^https?:\/\//.test(d) || /\.(mcpb|dxt)$/.test(d)) {
        diags.warn("mcp-bundle-unsupported", `mcpServers "${d}" is an MCP bundle; bundles are recorded but not unpacked in M1`, manifestPathReal);
        if (!/^https?:\/\//.test(d)) {
          const loc = locate(d, `mcpServers "${d}"`);
          if (loc) addPreserved(loc.real, "manifest-path", "manifest");
        }
        continue;
      }
      const loc = locate(d, `mcpServers "${d}"`);
      if (loc && loc.type === "file") {
        mcpSources.push({ file: loc.real, data: loadJson(loc.real, d), linked: loc.linked });
        addPreserved(loc.real, "manifest-path", "manifest");
      }
    } else if (d && typeof d === "object") mcpSources.push({ data: d, linked: false });
  }
  const mcpByName = new Map<string, Mcp>();
  for (const s of mcpSources) {
    const data = s.data as Record<string, unknown> | undefined;
    if (!data || typeof data !== "object") continue;
    const servers = (data.mcpServers && typeof data.mcpServers === "object" ? data.mcpServers : data) as Record<string, Record<string, unknown>>;
    for (const [sname, cfg] of Object.entries(servers)) {
      if (!cfg || typeof cfg !== "object") continue;
      const transport = str(cfg.type) ?? (typeof cfg.url === "string" ? "http" : "stdio");
      mcpByName.set(sname, {
        type: "mcp", name: sname, path: s.file ?? "", realPath: s.file ?? "", linked: s.linked, entry: s.file,
        fileCount: s.file ? 1 : 0, digest: s.file ? describeFile(tree, s.file).digest : digestOf(tree, []),
        transport, inline: s.file ? undefined : true, config: cfg,
      });
    }
  }
  for (const m of mcpByName.values()) collected.push({ comp: m, files: m.entry ? [m.entry] : [] });

  // --- other Claude-specific component types become extras -------------------------------------------
  const lspSources: unknown[] = [];
  const lspDefault = realpath(tree, at(".lsp.json"));
  if (lspDefault.ok && lspDefault.entry.type === "file") lspSources.push(loadJson(lspDefault.path, ".lsp.json"));
  for (const d of [manifest.lspServers].flatMap((h) => (h === undefined ? [] : Array.isArray(h) ? h : [h]))) {
    if (typeof d === "string") {
      const loc = locate(d, `lspServers "${d}"`);
      if (loc && loc.type === "file") lspSources.push(loadJson(loc.real, d));
    } else lspSources.push(d);
  }
  for (const s of lspSources) {
    for (const [lname, cfg] of Object.entries((s && typeof s === "object" ? s : {}) as Record<string, unknown>)) {
      if (cfg && typeof cfg === "object") addExtra({ kind: "lsp-server", name: lname, origin: "claude-code", purpose: "language server", files: [], inline: true, requires: ["lsp"] });
    }
  }
  const exp = (manifest.experimental && typeof manifest.experimental === "object" ? manifest.experimental : {}) as Record<string, unknown>;
  const monitorDecl = exp.monitors ?? manifest.monitors;
  const monitorFile = realpath(tree, at("monitors/monitors.json"));
  const monitorData: unknown[] = [];
  if (Array.isArray(monitorDecl)) monitorData.push(...monitorDecl);
  else if (typeof monitorDecl === "string") {
    const loc = locate(monitorDecl, `monitors "${monitorDecl}"`);
    if (loc && loc.type === "file") monitorData.push(...((loadJson(loc.real, monitorDecl) as unknown[]) ?? []));
  } else if (monitorFile.ok && monitorFile.entry.type === "file") monitorData.push(...((loadJson(monitorFile.path, "monitors/monitors.json") as unknown[]) ?? []));
  for (const m of monitorData) {
    const mm = m as Record<string, unknown>;
    if (mm && typeof mm.name === "string") addExtra({ kind: "monitor", name: mm.name, origin: "claude-code", purpose: str(mm.description) ?? "", files: [], inline: true, requires: ["background-process"] });
  }
  const themesDecl = exp.themes ?? manifest.themes;
  const themeRoots = themesDecl !== undefined ? strList(themesDecl) : realpath(tree, at("themes")).ok ? ["./themes"] : [];
  for (const raw of themeRoots) {
    const loc = locate(raw, `themes "${raw}"`);
    if (!loc) continue;
    if (loc.type === "file") addExtra({ kind: "theme", name: stem(loc.view), origin: "claude-code", purpose: "", files: [loc.real], entry: loc.real, requires: [] });
    else for (const f of walkFiles(tree, loc.real).files) if (f.rel.endsWith(".json")) addExtra({ kind: "theme", name: stem(f.rel), origin: "claude-code", purpose: "", files: [f.real], entry: f.real, requires: [] });
  }
  const bin = realpath(tree, at("bin"));
  if (bin.ok && bin.entry.type === "dir") {
    for (const f of walkFiles(tree, bin.path).files) addExtra({ kind: "executable", name: f.rel, origin: "claude-code", purpose: "on PATH while the plugin is enabled", files: [f.real], entry: f.real, requires: ["shell"] });
  }
  // Claude-native workflow scripts are an extras kind; folders under workflows/ are plain dependency folders
  const wfDecl = manifest.workflows !== undefined ? strList(manifest.workflows) : realpath(tree, at("workflows")).ok ? ["./workflows"] : [];
  for (const raw of wfDecl) {
    const loc = locate(raw, `workflows "${raw}"`);
    if (!loc) continue;
    if (loc.type === "file" && loc.view.endsWith(".js")) addExtra({ kind: "workflow", name: stem(loc.view), origin: "claude-code", purpose: "", files: [loc.real], entry: loc.real, requires: ["claude-workflows"] });
    else if (loc.type === "dir") {
      for (const c of listChildren(loc.real)) {
        if (c.type === "file" && c.name.endsWith(".js")) addExtra({ kind: "workflow", name: stem(c.name), origin: "claude-code", purpose: "", files: [c.real], entry: c.real, requires: ["claude-workflows"] });
      }
    }
  }

  // A plugin that lives in its own folder keeps every top-level folder that is not a standard component location
  // (for example `workflows/` or `scripts/`): the plugin may read them at run time even without a path variable.
  // A plugin rooted at the repository root has unrelated top-level folders (docs, CI), so only referenced ones are kept.
  const STANDARD_DIRS = new Set(["skills", "commands", "agents", "hooks", "output-styles", "themes", "monitors", "bin"]);
  if (root !== "") {
    for (const c of listChildren(root)) {
      if (c.type !== "dir" || c.name.startsWith(".") || STANDARD_DIRS.has(c.name)) continue;
      const onlyScripts = c.name === "workflows" && walkFiles(tree, c.real).files.every((f) => f.rel.endsWith(".js") && !f.rel.includes("/"));
      if (!onlyScripts) addPreserved(at(c.name), "non-component-dir", "layout");
    }
  }

  // --- tokens and dependency folders ---------------------------------------------------------------------
  const ownerOfFile = new Map<string, string>();
  for (const c of collected) for (const f of c.files) if (!ownerOfFile.has(f)) ownerOfFile.set(f, `${c.comp.type}:${c.comp.name}`);
  for (const e of extras) for (const f of e.files) if (!ownerOfFile.has(f)) ownerOfFile.set(f, `extra:${e.kind}/${e.name}`);
  // skills carry their whole folder; make sure every file maps to its component
  for (const c of collected) {
    if (c.comp.type !== "skill") continue;
    for (const f of walkFiles(tree, c.comp.realPath).files) if (!ownerOfFile.has(f.real)) ownerOfFile.set(f.real, `skill:${c.comp.name}`);
  }
  const scanSet = new Set<string>([...ownerOfFile.keys()]);
  if (manifestPathReal) scanSet.add(manifestPathReal);
  const owner = (f: string): string => (f === manifestPathReal ? "manifest" : ownerOfFile.get(f) ?? "preserved");

  const componentRoots = collected.map((c) => c.comp.realPath).filter(Boolean);
  const covered = (real: string): boolean => componentRoots.some((r) => isWithin(r, real)) || extras.some((e) => e.files.includes(real));
  let tokens: TokenRef[] = [];
  const preserveFrom = (refs: TokenRef[]): boolean => {
    let grew = false;
    for (const t of refs) {
      if (t.token !== "CLAUDE_PLUGIN_ROOT" || !t.suffix) continue;
      let rel: string;
      try {
        rel = manifestPath(`.${t.suffix}`);
      } catch {
        diags.warn("token-path-escapes", `\${CLAUDE_PLUGIN_ROOT}${t.suffix} leaves the plugin root`, t.file);
        continue;
      }
      if (rel === "") continue;
      let target = realpath(tree, at(rel));
      if (!target.ok) {
        // a path assembled with a wildcard or placeholder cannot be resolved; keep what exists up to it
        const top = rel.split("/")[0] as string;
        target = realpath(tree, at(top));
        if (!target.ok || target.entry.type !== "dir") continue;
        diags.warn("dynamic-token-path", `keeping ${top}/ for unresolved path ${t.suffix}`, t.file);
      }
      if (covered(target.path)) continue;
      const top = rel.split("/")[0] as string;
      const topReal = realpath(tree, at(top));
      if (!topReal.ok) continue;
      const key = topReal.entry.type === "dir" ? at(top) : topReal.path;
      const before = preservedPaths.size;
      addPreserved(key, "token-reference", t.owner);
      if (preservedPaths.size > before) grew = true;
      else preservedPaths.get(key)?.by.add(t.owner);
    }
    return grew;
  };
  const scanned = new Set<string>();
  for (let round = 0; round < 5; round++) {
    const files = [...scanSet].filter((f) => !scanned.has(f));
    if (files.length === 0) break;
    files.forEach((f) => scanned.add(f));
    const found = scanTokens(tree, files, owner);
    tokens = tokens.concat(found);
    preserveFrom(found);
    for (const [p] of preservedPaths) {
      const r = realpath(tree, p);
      if (!r.ok) continue;
      const fs = r.entry.type === "dir" ? walkFiles(tree, r.path).files.map((f) => f.real) : [r.path];
      fs.forEach((f) => scanSet.add(f));
    }
  }
  tokens = sortBy(tokens, (t) => `${t.file}\0${String(t.line).padStart(8, "0")}\0${t.token}`);

  const preserved: Preserved[] = sortBy(
    [...preservedPaths.entries()].flatMap(([path, v]) => {
      const r = realpath(tree, path);
      if (!r.ok) return [];
      const files = r.entry.type === "dir" ? walkFiles(tree, r.path).files : [{ rel: basename(r.path), real: r.path, linked: false }];
      const p: Preserved = { path, reason: v.reason, referencedBy: [...v.by].sort(), fileCount: files.length, digest: digestOf(tree, files) };
      return [p];
    }),
    (p) => p.path,
  );

  // plain symlinks inside the plugin root, for the escape audit
  const symlinks = root === "" || realpath(tree, root).ok ? collectSymlinks(tree, root) : [];
  for (const s of symlinks) {
    if (s.status === "escapes-root") diags.error("symlink-escapes-root", `${s.path} -> ${s.target} leaves the repository`, s.path);
    else if (s.status === "absolute") diags.error("symlink-absolute", `${s.path} -> ${s.target} is an absolute link`, s.path);
    else if (s.status === "dangling") diags.warn("dangling-symlink", `${s.path} -> ${s.target} does not resolve`, s.path);
    else if (s.status === "loop") diags.error("symlink-loop", `${s.path} -> ${s.target} loops`, s.path);
  }

  // top-level folders that are not part of any component (informational; only token-referenced ones are preserved)
  const rootDirs = tree.list(root).filter((e) => e.type === "dir" || e.type === "symlink").map((e) => basename(e.path)).filter((n) => !n.startsWith(".")).sort();

  const by = <T extends Component["type"]>(t: T): Extract<Component, { type: T }>[] =>
    sortBy(collected.filter((c) => c.comp.type === t).map((c) => c.comp as Extract<Component, { type: T }>), (c) => c.name);
  const requiresPlugins = (Array.isArray(manifest.dependencies) ? manifest.dependencies : [])
    .map((d) => (typeof d === "string" ? d : str((d as { name?: unknown })?.name)))
    .filter((d): d is string => !!d)
    .sort();

  void relativeTo;
  return {
    name,
    description: str(manifest.description) ?? str(entry?.description),
    version,
    versionSource,
    license: str(manifest.license),
    author,
    manifest: manifestPathReal,
    components: {
      skills: by("skill"), agents: by("agent"), hooks: by("hook"), mcp: by("mcp"), rules: [], outputStyles: by("output-style"),
    },
    extras: sortBy(extras, (e) => `${e.kind}/${e.name}`),
    preserved,
    tokens,
    symlinks,
    requiresPlugins,
    diagnostics: diags.list,
    rootDirs,
  };
}
