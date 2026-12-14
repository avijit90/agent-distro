import { nativeHookPlan, writeNativeHooks } from "./native-hooks.ts";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { buildFromDir } from "./catalog.ts";
import { openTree } from "./git.ts";
import { installedUnsupported, planPortable } from "./portable-build.ts";
import { materialize } from "./materialize.ts";
import { parse as parseToml } from "smol-toml";
import { isDeepStrictEqual } from "node:util";
import type { Package, SourceResult } from "./schemas/catalog.ts";
import { installOpenCode, requireOpenCodePermissionVersion, statusOpenCode, uninstallOpenCode } from "./opencode-native.ts";
import { installPi, statusPi, uninstallPi } from "./pi-native.ts";

export const INSTALLED_TARGETS = ["claude-code", "codex", "opencode", "pi"] as const;
export type Target = typeof INSTALLED_TARGETS[number];
export type Scope = "user" | "project";
export interface Options { dir: string; target: Target; scope: Scope; project: string; ref?: string; source?: string; name: string }
interface Receipt { source: string; name: string; marketplace: string; id: string; ref: string; commit: string; version: string; scope: Scope; project?: string; build: string; buildDigest: string }
interface State { version: 1; receipts: Receipt[] }
type Native = Record<string, unknown>;

function home(target: Target): string {
  return resolve(target === "codex" ? process.env.CODEX_HOME ?? join(homedir(), ".codex") : process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"));
}
function read(path: string): string { return existsSync(path) ? readFileSync(path, "utf8") : ""; }
function atomic(path: string, text: string, expected?: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const existing = existsSync(path) ? lstatSync(path) : undefined;
  if (existing && !existing.isFile()) throw new Error(`refusing to replace non-regular file: ${path}`);
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text, { flag: "wx", mode: existing ? existing.mode & 0o777 : 0o600 });
    if (expected !== undefined && read(path) !== expected) throw new Error(`configuration changed concurrently: ${path}`);
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}
function mutationStep<T>(journal: string | undefined, label: string, action: () => T): T {
  if (!journal) return action();
  const record = JSON.parse(read(journal)) as { stage: string; completed?: string[] };
  record.stage = `${label}:pending`; atomic(journal, JSON.stringify(record, null, 2));
  const result = action();
  record.completed = [...(record.completed ?? []), label]; record.stage = `${label}:complete`;
  atomic(journal, JSON.stringify(record, null, 2));
  return result;
}
function stateFile(target: Target): string { return join(home(target), "agent-distro", "state.json"); }
function readState(target: Target): State {
  const data = read(stateFile(target));
  if (!data) return { version: 1, receipts: [] };
  const parsed = JSON.parse(data) as State;
  if (parsed.version !== 1 || !Array.isArray(parsed.receipts)) throw new Error("invalid installer receipt state");
  return parsed;
}
function locked<T>(target: Target, fn: (state: State, journal: string) => T): T {
  const base = join(home(target), "agent-distro");
  mkdirSync(base, { recursive: true });
  const lock = join(base, "operation.lock");
  try { mkdirSync(lock); } catch { throw new Error(`installer lock exists: ${lock}; inspect before removing it`); }
  try {
    const journal = join(base, "recovery.json");
    if (existsSync(journal)) throw new Error(`unfinished native operation: inspect ${journal} before continuing`);
    return fn(readState(target), journal);
  } finally { rmSync(lock, { recursive: true, force: true }); }
}
function invoke(target: Target, args: string[], cwd: string): string {
  try { return execFileSync(target === "codex" ? "codex" : "claude", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024 }); }
  catch (e) { const err = e as { stderr?: string; stdout?: string; message: string }; throw new Error(`${target} ${args.join(" ")} failed: ${(err.stderr || err.stdout || err.message).trim()}`); }
}
function listing(target: Target, cwd: string): Native[] {
  const data = JSON.parse(invoke(target, ["plugin", "list", "--json"], cwd)) as Native[] | { installed: Native[] };
  if (target === "codex") { if (Array.isArray(data) || !Array.isArray(data.installed)) throw new Error("invalid Codex listing"); return data.installed; }
  if (!Array.isArray(data)) throw new Error("invalid Claude listing"); return data;
}
function marketplaces(target: Target, cwd: string): Native[] {
  const data = JSON.parse(invoke(target, ["plugin", "marketplace", "list", "--json"], cwd)) as Native[] | { marketplaces: Native[] };
  if (Array.isArray(data)) return data;
  if (!Array.isArray(data.marketplaces)) throw new Error("invalid marketplace listing"); return data.marketplaces;
}
function transition(target: Target, args: string[], cwd: string, journal?: string): Native[] {
  return mutationStep(journal, `${target} ${args.join(" ")}`, () => { invoke(target, args, cwd); return listing(target, cwd); });
}
function key(o: Options): string | undefined { return o.scope === "project" ? realpathSync(o.project) : undefined; }
function same(r: Receipt, o: Options, project: string | undefined): boolean { return r.name === o.name && (!o.source || r.source === o.source) && r.scope === o.scope && r.project === project; }
function nativeId(n: Native): unknown { return n.id ?? n.pluginId; }
function projectEnabled(n: Native, project: string | undefined, target: Target): boolean {
  if (target === "codex") return n.enabled === true;
  return n.enabled === true && (project ? n.scope === "project" && n.projectPath === project : n.scope === "user");
}
function nativeMatches(rows: Native[], receipt: Receipt, target: Target): boolean {
  return rows.some((n) => nativeId(n) === receipt.id && n.version === receipt.version && projectEnabled(n, receipt.project, target));
}
function scopeMatches(receipt: Receipt, target: Target, receipts: Receipt[]): boolean {
  if (target !== "codex") return true;
  if (enabled(join(home(target), "config.toml"), receipt.id) !== receipts.some((r) => r.id === receipt.id && r.scope === "user")) return false;
  if (receipt.project) {
    try { requireTrust(receipt.project); } catch { return false; }
    if (enabled(join(receipt.project, ".codex", "config.toml"), receipt.id) !== true) return false;
  }
  return true;
}
function sectionName(header: string, prefix: string): string | undefined {
  const m = new RegExp(`^\\[${prefix}\\.("(?:[^"\\\\]|\\\\.)*"|[A-Za-z0-9_-]+)\\]\\s*(?:#.*)?$`).exec(header.trim());
  if (!m) return undefined;
  try { return m[1]!.startsWith('"') ? JSON.parse(m[1]!) as string : m[1]; } catch { throw new Error(`unsupported TOML table header: ${header}`); }
}
// Only update a single ordinary table/key. Ambiguous TOML is refused rather than rewritten.
function tomlKey(text: string, section: string, id: string, keyName: string): { value?: string; start: number; end: number; keyLine?: number; lines: string[] } {
  const lines = text.split("\n"); let start = -1; let end = lines.length; let keyLine: number | undefined; let value: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*\[/.test(line)) {
      if (start >= 0 && end === lines.length) end = i;
      if (sectionName(line, section) === id) { if (start >= 0) throw new Error(`duplicate ${section} table for ${id}`); start = i; end = lines.length; }
    } else if (start >= 0 && end === lines.length) {
      const m = new RegExp(`^\\s*${keyName}\\s*=\\s*(true|false|"(?:[^"\\\\]|\\\\.)*")\\s*(?:#.*)?$`).exec(line);
      if (m) { if (keyLine !== undefined) throw new Error(`duplicate ${keyName} in ${section}.${id}`); keyLine = i; value = m[1]; }
      else if (new RegExp(`^\\s*${keyName}\\s*=`).test(line)) throw new Error(`unsupported ${keyName} in ${section}.${id}`);
    }
  }
  return { value, start, end, keyLine, lines };
}
function enabled(path: string, id: string): boolean | undefined {
  const document = parseToml(read(path));
  const plugins = document.plugins as Record<string, { enabled?: unknown }> | undefined;
  const v = plugins?.[id]?.enabled;
  if (v !== undefined && typeof v !== "boolean") throw new Error(`invalid enabled flag for ${id}`);
  return v as boolean | undefined;
}
function editEnabled(original: string, id: string, value: boolean | undefined): string {
  const t = tomlKey(original, "plugins", id, "enabled");
  const expected = parseToml(original);
  if (expected.plugins !== undefined && (!expected.plugins || typeof expected.plugins !== "object" || Array.isArray(expected.plugins))) throw new Error("plugins is not a TOML table");
  const plugins = (expected.plugins ??= Object.create(null)) as Record<string, unknown>;
  if (plugins[id] !== undefined && (!plugins[id] || typeof plugins[id] !== "object" || Array.isArray(plugins[id]))) throw new Error(`plugins.${id} is not a TOML table`);
  if (plugins[id] !== undefined && t.start < 0) throw new Error(`unsupported TOML layout for plugins.${id}`);
  const entry = (plugins[id] ??= Object.create(null)) as Record<string, unknown>;
  if (entry.enabled !== undefined && t.keyLine === undefined) throw new Error(`unsupported TOML layout for plugins.${id}.enabled`);
  if (value === undefined) delete entry.enabled; else entry.enabled = value;
  if (t.keyLine !== undefined) { if (value === undefined) t.lines.splice(t.keyLine, 1); else t.lines[t.keyLine] = t.lines[t.keyLine]!.replace(/(=\s*)(true|false)/, `$1${value}`); }
  else if (value !== undefined && t.start >= 0) t.lines.splice(t.start + 1, 0, `enabled = ${value}`);
  else if (value !== undefined) { if (t.lines.at(-1) !== "") t.lines.push(""); t.lines.push(`[plugins.${JSON.stringify(id)}]`, `enabled = ${value}`, ""); }
  const result = t.lines.join("\n");
  if (!isDeepStrictEqual(parseToml(result), expected)) throw new Error(`unsafe TOML edit refused for ${id}`);
  return result;
}
function setEnabled(path: string, id: string, value: boolean | undefined, journal?: string): void {
  const original = read(path); const result = editEnabled(original, id, value);
  if (read(path) !== original) throw new Error(`configuration changed concurrently: ${path}`);
  mutationStep(journal, `config ${path}`, () => atomic(path, result, original));
}
function requireTrust(project: string): void {
  const config = parseToml(read(join(home("codex"), "config.toml")));
  const projects = config.projects as Record<string, { trust_level?: unknown }> | undefined;
  if (projects?.[project]?.trust_level !== "trusted") throw new Error(`Codex project is not persistently trusted: ${project}; trust it in Codex before installation`);
}
function rejectUnownedProjects(id: string, receipts: Receipt[], deep = false): void {
  const config = parseToml(read(join(home("codex"), "config.toml")));
  const projects = config.projects;
  if (!projects || typeof projects !== "object" || Array.isArray(projects)) return;
  const roots = new Set([...Object.keys(projects), ...receipts.flatMap((r) => r.project ? [r.project] : [])]);
  if (deep) for (const root of [...roots]) {
    if (!existsSync(root)) continue;
    try {
      const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_(DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/.test(key)));
      const worktrees = execFileSync("git", ["-c", "core.fsmonitor=false", "-C", root, "worktree", "list", "--porcelain", "-z"], { encoding: "utf8", env: { ...gitEnv, LC_ALL: "C" }, stdio: ["ignore", "pipe", "pipe"] });
      for (const record of worktrees.split("\0")) if (record.startsWith("worktree ")) roots.add(record.slice(9));
    } catch (e) {
      const error = e as { status?: number; stderr?: string | Buffer };
      if (error.status === 128 && /not a git repository/i.test(String(error.stderr ?? ""))) continue;
      throw new Error(`cannot enumerate Git worktrees for ${root}; refusing shared plugin removal`);
    }
  }
  const inspect = (path: string): void => {
    if (!existsSync(path)) return;
    const project = realpathSync(path);
    if (join(project, ".codex", "config.toml") === join(home("codex"), "config.toml")) return;
    if (enabled(join(project, ".codex", "config.toml"), id) === true && !receipts.some((r) => r.project === project)) throw new Error(`unowned project ${project} enables ${id}`);
  };
  if (!deep) { for (const path of roots) inspect(path); return; }
  const visited = new Set<string>();
  const visit = (path: string): void => {
    if (!existsSync(path)) return;
    const real = realpathSync(path);
    if (visited.has(real)) return;
    if (visited.size >= 20000) throw new Error("cannot establish shared plugin ownership: project scan limit reached");
    visited.add(real); inspect(real);
    for (const entry of readdirSync(real, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== ".git" && entry.name !== ".codex") visit(join(real, entry.name));
    }
  };
  for (const root of roots) visit(root);
}
function buildDigest(path: string): string {
  const hash = createHash("sha256");
  function visit(dir: string, rel: string): void {
    for (const name of readdirSync(dir).sort()) {
      const file = join(dir, name), child = rel ? `${rel}/${name}` : name, stat = lstatSync(file);
      if (stat.isDirectory()) visit(file, child);
      else if (stat.isFile()) { hash.update(`${child}\0${stat.mode & 0o777}\0${stat.size}\0`); hash.update(readFileSync(file)); }
      else throw new Error(`owned build contains a non-regular file: ${file}`);
    }
  }
  visit(path, ""); return hash.digest("hex");
}
function checkBuild(receipt: Receipt): void {
  if (!receipt.buildDigest || !existsSync(receipt.build) || buildDigest(receipt.build) !== receipt.buildDigest) throw new Error(`owned build was edited or removed: ${receipt.build}`);
}
export function select(o: Options): { source: SourceResult; pkg: Package } {
  const catalog = buildFromDir(o.dir, { source: o.source, ref: o.ref });
  if (!catalog.ok) throw new Error("catalog has errors; resolve them before installation");
  const candidates = catalog.sources.flatMap((source) => source.packages.filter((p) => p.name === o.name).map((pkg) => ({ source, pkg })));
  if (!candidates.length) throw new Error(`package not found: ${o.name}`);
  const sources = new Set(candidates.map((x) => x.source.id));
  if (sources.size > 1) throw new Error(`package ${o.name} is ambiguous; specify --source`);
  return candidates[0]!;
}
export function capabilities(pkg: Package, target: Target): string[] {
  const dropped: string[] = [];
  if (target === "opencode" || target === "pi") {
    dropped.push(...pkg.components.outputStyles.map((x) => `unsupported output-style:${x.name}`));
    dropped.push(...pkg.components.hooks.map((x) => `unsupported hook:${x.name}`));
    dropped.push(...pkg.extras.map((x) => `undecided ${x.kind}:${x.name}`));
    if (target === "pi") dropped.push(...pkg.components.agents.map((x) => `unsupported agent:${x.name}`));
    return dropped;
  }
  if (target === "codex") {
    dropped.push(...pkg.components.outputStyles.map((x) => `unsupported output-style:${x.name}`));
    dropped.push(...pkg.extras.map((x) => `undecided ${x.kind}:${x.name}`));
    dropped.push(...pkg.components.agents.map((x) => `unsupported agent:${x.name}`));
    dropped.push(...pkg.components.rules.map((x) => `unsupported rule:${x.name}`));
    dropped.push(...pkg.components.hooks.map((x) => `unsupported hook:${x.name}`));
  }
  return dropped;
}
export function support(source: SourceResult, pkg: Package, target: Target): { supported: boolean; dropped: string[]; reason?: string; hookTrustRequired?: boolean } {
  if (target === "opencode" || target === "pi") {
    try {
      // Use the same planner as installation so preflight reports precisely what
      // that planner can translate, including conditional command mappings.
      const plan = planPortable(source, pkg, target, "/distro-preflight");
      if (target === "opencode") requireOpenCodePermissionVersion(plan.files.map((f) => f.path));
      return { supported: true, dropped: installedUnsupported(plan, pkg, target) };
    } catch (error) {
      return { supported: false, dropped: capabilities(pkg, target), reason: (error as Error).message };
    }
  }
  const dropped = capabilities(pkg, target);
  let reason: string | undefined;
  if (pkg.requiresPlugins.length) reason = "plugin dependencies are not resolved";
  else if (target === "codex" && pkg.format === "claude" && pkg.tokens.length) reason = "Claude path variables require an adapter";
  else if (pkg.format === "toolbox" && target === "codex" && !openTree(source.repo, source.commit).entry(`adapters/codex/plugins/${pkg.name}`)) reason = "no native Codex adapter";
  else if (pkg.format === "toolbox" && target === "claude-code" && !pkg.passthrough) reason = "no native Claude adapter";
  if (!reason && pkg.components.hooks.length) {
    try {
      const tree = openTree(source.repo, source.commit);
      const root = pkg.format === "toolbox" ? (target === "codex" ? `adapters/codex/plugins/${pkg.name}` : pkg.passthrough?.root) : pkg.root;
      if (root === undefined || !tree.entry(root)) throw new Error(`no native ${target} adapter`);
      nativeHookPlan(tree, pkg, root, target);
      for (const hook of pkg.components.hooks) { const i = dropped.indexOf(`unsupported hook:${hook.name}`); if (i >= 0) dropped.splice(i, 1); }
    } catch (error) { reason = (error as Error).message; }
  }
  return { supported: !reason, dropped, ...(reason ? { reason } : {}), ...(!reason && pkg.components.hooks.length && target === "codex" ? { hookTrustRequired: true } : {}) };
}
function build(o: Options, source: SourceResult, pkg: Package, marketplace: string): { path: string; version: string } {
  const tree = openTree(source.repo, source.commit);
  const root = pkg.format === "toolbox" ? (o.target === "codex" ? `adapters/codex/plugins/${pkg.name}` : pkg.passthrough?.root) : pkg.root;
  if (root === undefined || !tree.entry(root)) throw new Error(`no native ${o.target} adapter for ${pkg.name}`);
  const base = join(home(o.target), "agent-distro", "builds"); mkdirSync(base, { recursive: true });
  const path = join(base, `${marketplace}-${source.commit}-${randomUUID()}`); mkdirSync(path);
  try {
    const hookPlan = nativeHookPlan(tree, pkg, root, o.target as "claude-code" | "codex");
    materialize(tree, root, join(path, "plugin"));
    writeNativeHooks(tree, hookPlan, join(path, "plugin"), o.target as "claude-code" | "codex");
    const codexManifest = join(path, "plugin", ".codex-plugin", "plugin.json");
    const claudeManifest = join(path, "plugin", ".claude-plugin", "plugin.json");
    const manifest = existsSync(codexManifest) && o.target === "codex" ? codexManifest : claudeManifest;
    const data = read(manifest) ? JSON.parse(read(manifest)) as Record<string, unknown> : { name: pkg.name };
    const version = source.fork ? pkg.builtVersion : typeof data.version === "string" ? data.version : pkg.version ?? pkg.builtVersion;
    if (source.fork || !data.version) { data.version = version; atomic(manifest, `${JSON.stringify(data, null, 2)}\n`); }
    const marketplaceData = { name: marketplace, owner: { name: "agent-distro" }, plugins: [{ name: pkg.name, source: "./plugin" }] };
    for (const folder of [".claude-plugin", ".agents/plugins"]) atomic(join(path, folder, "marketplace.json"), `${JSON.stringify(marketplaceData, null, 2)}\n`);
    return { path, version };
  } catch (e) { rmSync(path, { recursive: true, force: true }); throw e; }
}
export function status(o: Options) {
  if (o.target === "opencode") return statusOpenCode(o);
  if (o.target === "pi") return statusPi(o);
  const project = key(o); const rows = listing(o.target, project ?? (existsSync(home(o.target)) ? home(o.target) : o.project));
  const state = readState(o.target);
  return { receipts: state.receipts.filter((r) => same(r, o, project)).map((r) => ({ ...r, effectiveActive: nativeMatches(rows, r, o.target), active: nativeMatches(rows, r, o.target) && scopeMatches(r, o.target, state.receipts) })), native: rows };
}
export function install(o: Options) {
  if (o.target === "opencode") { const result = installOpenCode(o, select(o)); return { ...result, dropped: result.unsupported }; }
  if (o.target === "pi") return installPi(o, select(o));
  const project = key(o); if (o.target === "codex" && project) requireTrust(project);
  const { source, pkg } = select(o);
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(pkg.name)) throw new Error(`unsupported plugin name: ${pkg.name}`);
  const capability = support(source, pkg, o.target);
  const dropped = capability.dropped;
  if (!capability.supported) throw new Error(`${capability.reason}; ${dropped.join(", ")}`);
  return locked(o.target, (state, journal) => {
    if (o.target === "codex" && project) requireTrust(project);
    const previous = state.receipts.find((r) => r.source === source.id && same(r, o, project));
    // Existing receipts retain their marketplace identity; shared legacy pins stay protected.
    const marketplace = previous?.marketplace ?? `distro-${createHash("sha256").update(`${source.id}\0${pkg.name}\0${o.scope}\0${project ?? ""}`).digest("hex").slice(0, 16)}`;
    const id = `${pkg.name}@${marketplace}`; const cwd = project ?? home(o.target);
    const related = state.receipts.filter((r) => r.id === id);
    for (const r of related) checkBuild(r);
    if (related.some((r) => r.commit !== source.commit && r !== previous)) throw new Error(`shared marketplace ${marketplace} is pinned by another scope`);
    const native = listing(o.target, cwd); const knownMarkets = marketplaces(o.target, cwd); const market = knownMarkets.find((m) => m.name === marketplace);
    if (market && !related.length) throw new Error(`marketplace ${marketplace} exists without an ownership receipt`);
    const marketPath = o.target === "codex" ? market?.root : market?.path;
    if (market && related.length && marketPath !== related[0]!.build) throw new Error(`marketplace ${marketplace} was edited outside distro`);
    if (native.some((n) => String(nativeId(n)).endsWith(`@${marketplace}`) && nativeId(n) !== id)) throw new Error(`marketplace ${marketplace} has an unrelated consumer`);
    if (o.target === "claude-code" && native.some((n) => nativeId(n) === id && !related.some((r) => r.scope === n.scope && (r.scope === "user" || r.project === n.projectPath)))) throw new Error(`plugin ${id} has an unowned scope`);
    if (!related.length && native.some((n) => nativeId(n) === id)) throw new Error(`plugin ${id} exists without an ownership receipt`);
    if (related.length && !market) throw new Error(`marketplace ${marketplace} is missing; reconcile native state first`);
    if (previous && !nativeMatches(native, previous, o.target)) throw new Error(`native state drift for ${id}; reconcile before changing it`);
    if (o.target === "codex") {
      rejectUnownedProjects(id, related, Boolean(previous && previous.commit !== source.commit));
      const global = enabled(join(home(o.target), "config.toml"), id);
      if (!related.length && global !== undefined) throw new Error(`unowned user setting for ${id} exists`);
      if (related.length && global !== related.some((r) => r.scope === "user")) throw new Error(`user setting for ${id} was edited`);
      for (const receipt of related) if (receipt.project && !scopeMatches(receipt, o.target, related)) throw new Error(`owned project setting or trust was edited: ${receipt.project}`);
      if (project && !previous && enabled(join(project, ".codex", "config.toml"), id) !== undefined) throw new Error(`unowned project setting for ${id} exists`);
      editEnabled(read(join(home(o.target), "config.toml")), id, project ? related.some((r) => r.scope === "user") : true);
      if (project) editEnabled(read(join(project, ".codex", "config.toml")), id, true);
    }
    if (previous && previous.commit === source.commit) return { receipt: previous, dropped, ...(capability.hookTrustRequired ? { hookTrustRequired: true } : {}) };
    const shared = related.find((r) => r.commit === source.commit);
    const built = shared ? { path: shared.build, version: shared.version } : build(o, source, pkg, marketplace);
    const receipt: Receipt = { source: source.id, name: pkg.name, marketplace, id, ref: source.ref, commit: source.commit, version: built.version, scope: o.scope, ...(project ? { project } : {}), build: built.path, buildDigest: buildDigest(built.path) };
    const before = o.target === "codex" ? { userEnabled: enabled(join(home(o.target), "config.toml"), id) ?? null, projectEnabled: project ? enabled(join(project, ".codex", "config.toml"), id) ?? null : null } : undefined;
    atomic(journal, JSON.stringify({ operation: "install", receipt, previous, before, stage: "started", completed: [] }, null, 2));
    if (previous && previous.commit !== source.commit) {
      if (o.target === "codex") transition(o.target, ["plugin", "remove", id, "--json"], cwd, journal);
      else transition(o.target, ["plugin", "uninstall", id, "--scope", o.scope], cwd, journal);
      transition(o.target, ["plugin", "marketplace", "remove", marketplace], cwd, journal);
    }
    if (!related.length || previous && previous.commit !== source.commit) {
      transition(o.target, o.target === "codex" ? ["plugin", "marketplace", "add", built.path, "--json"] : ["plugin", "marketplace", "add", built.path, "--scope", o.scope], cwd, journal);
    }
    if (o.target === "codex") {
      const globalConfig = join(home(o.target), "config.toml");
      if (!related.length || previous) transition(o.target, ["plugin", "add", id, "--json"], cwd, journal);
      if (project) {
        if (!related.some((r) => r.scope === "user")) { setEnabled(globalConfig, id, false, journal); listing(o.target, cwd); }
        setEnabled(join(project, ".codex", "config.toml"), id, true, journal); listing(o.target, cwd);
      } else { setEnabled(globalConfig, id, true, journal); listing(o.target, cwd); }
    } else transition(o.target, ["plugin", "install", id, "--scope", o.scope], cwd, journal);
    const final = listing(o.target, cwd); if (!nativeMatches(final, receipt, o.target)) throw new Error(`native listing does not confirm ${id} ${receipt.version} at ${o.scope}`);
    state.receipts = [...state.receipts.filter((r) => r !== previous), receipt]; atomic(stateFile(o.target), JSON.stringify(state, null, 2) + "\n"); rmSync(journal); return { receipt, dropped, ...(capability.hookTrustRequired ? { hookTrustRequired: true } : {}) };
  });
}
export function uninstall(o: Options) {
  if (o.target === "opencode") return uninstallOpenCode(o);
  if (o.target === "pi") return uninstallPi(o);
  const project = key(o); if (o.target === "codex" && project) requireTrust(project);
  return locked(o.target, (state, journal) => {
    if (o.target === "codex" && project) requireTrust(project);
    const found = state.receipts.filter((r) => same(r, o, project));
    if (found.length !== 1) throw new Error(found.length ? "ambiguous receipt; specify --source" : "no matching ownership receipt");
    const receipt = found[0]!; const others = state.receipts.filter((r) => r.id === receipt.id && r !== receipt); const cwd = project ?? home(o.target);
    checkBuild(receipt);
    const current = listing(o.target, cwd); if (!nativeMatches(current, receipt, o.target)) throw new Error(`native state drift for ${receipt.id}; reconcile before uninstalling`);
    if (current.some((n) => String(nativeId(n)).endsWith(`@${receipt.marketplace}`) && nativeId(n) !== receipt.id)) throw new Error("marketplace has unrelated consumers");
    if (o.target === "claude-code" && current.some((n) => nativeId(n) === receipt.id && ![receipt, ...others].some((r) => r.scope === n.scope && (r.scope === "user" || r.project === n.projectPath)))) throw new Error(`plugin ${receipt.id} has an unowned scope`);
    const market = marketplaces(o.target, cwd).find((m) => m.name === receipt.marketplace);
    if (!market || (o.target === "codex" ? market.root : market.path) !== receipt.build) throw new Error(`marketplace ${receipt.marketplace} was removed or edited`);
    if (o.target === "codex") {
      rejectUnownedProjects(receipt.id, [receipt, ...others], others.length === 0);
      if (enabled(join(home(o.target), "config.toml"), receipt.id) !== state.receipts.some((r) => r.id === receipt.id && r.scope === "user")) throw new Error(`user setting for ${receipt.id} was edited`);
      if (project) {
        const file = join(project, ".codex", "config.toml"); const table = tomlKey(read(file), "plugins", receipt.id, "enabled");
        if (enabled(file, receipt.id) !== true || table.keyLine === undefined || table.lines[table.keyLine] !== "enabled = true") throw new Error(`owned project setting was edited`);
        editEnabled(read(file), receipt.id, undefined);
      }
      else if (others.length) editEnabled(read(join(home(o.target), "config.toml")), receipt.id, false);
    }
    const before = o.target === "codex" ? { userEnabled: enabled(join(home(o.target), "config.toml"), receipt.id) ?? null, projectEnabled: project ? enabled(join(project, ".codex", "config.toml"), receipt.id) ?? null : null } : undefined;
    atomic(journal, JSON.stringify({ operation: "uninstall", receipt, before, stage: "started", completed: [] }, null, 2));
    if (o.target === "codex") {
      if (project) { const file = join(project, ".codex", "config.toml"); if (enabled(file, receipt.id) !== true) throw new Error(`owned project setting was edited: ${file}`); setEnabled(file, receipt.id, undefined, journal); listing(o.target, cwd); }
      else if (others.length) { setEnabled(join(home(o.target), "config.toml"), receipt.id, false, journal); listing(o.target, cwd); }
      if (!others.length) transition(o.target, ["plugin", "remove", receipt.id, "--json"], cwd, journal);
    } else transition(o.target, ["plugin", "uninstall", receipt.id, "--scope", o.scope], cwd, journal);
    if (!others.length) transition(o.target, ["plugin", "marketplace", "remove", receipt.marketplace], cwd, journal);
    const after = listing(o.target, cwd); if (nativeMatches(after, receipt, o.target) && !(o.target === "codex" && project && others.some((r) => r.scope === "user"))) throw new Error(`native listing still reports ${receipt.id} active`);
    state.receipts = state.receipts.filter((r) => r !== receipt); atomic(stateFile(o.target), JSON.stringify(state, null, 2) + "\n"); rmSync(journal); return { removed: receipt };
  });
}
