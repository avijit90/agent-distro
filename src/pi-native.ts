import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { openTree } from "./git.ts";
import { planPortable } from "./portable-build.ts";
import { assertSafePath, checkOwnedFile, writeOwnedFile } from "./portable-native.ts";
import type { Package, SourceResult } from "./schemas/catalog.ts";

export interface PiOptions { dir: string; name: string; source?: string; ref?: string; scope: "user" | "project"; project: string }
interface Rules { path: string; block: string; created: boolean }
interface Receipt {
  source: string; name: string; ref: string; commit: string; version: string; scope: "user" | "project";
  project?: string; build: string; files: { path: string; digest: string }[]; definition: unknown;
  mcp: { path: string; entries: Record<string, unknown>; created: boolean }; rules?: Rules; unsupported: string[];
}
interface State { version: 1; receipts: Receipt[] }
const text = (path: string): string => existsSync(path) ? readFileSync(path, "utf8") : "";
function object(path: string): Record<string, unknown> {
  assertSafePath(path); const body = text(path); const value: unknown = body ? JSON.parse(body) : {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`expected JSON object: ${path}`);
  return value as Record<string, unknown>;
}
function save(path: string, value: string, expected?: string): void {
  assertSafePath(path); mkdirSync(dirname(path), { recursive: true }); assertSafePath(path);
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, value, { flag: "wx", mode: 0o600 });
    if (expected !== undefined && text(path) !== expected) throw new Error(`configuration changed concurrently: ${path}`);
    assertSafePath(path); renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}
function agentDir(): string { return resolve(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent")); }
function context(o: PiOptions) {
  const agent = agentDir(), project = o.scope === "project" ? realpathSync(o.project) : undefined;
  const scope = project ? join(project, ".pi") : agent;
  return { agent, project, scope, cwd: project ?? agent, base: join(agent, "agent-distro"), settings: join(scope, "settings.json") };
}
/** Match the installed Pi trust store's nearest saved decision, without changing it or running extensions. */
export function piProjectTrusted(agent: string, project: string): boolean {
  const trust = object(join(agent, "trust.json")); let path = realpathSync(project);
  for (;;) {
    if (trust[path] === true || trust[path] === false) return trust[path] === true;
    const parent = dirname(path); if (parent === path) break; path = parent;
  }
  return object(join(agent, "settings.json")).defaultProjectTrust === "always";
}
function requireTrust(o: PiOptions): void {
  const c = context(o);
  if (c.project && !piProjectTrusted(c.agent, c.project)) throw new Error(`Pi project trust is required: approve ${c.project} in Pi before installing project resources`);
}
function load(base: string): State {
  const data = object(join(base, "installed.json"));
  if (!Object.keys(data).length) return { version: 1, receipts: [] };
  if (data.version !== 1 || !Array.isArray(data.receipts)) throw new Error("invalid Pi ownership state");
  return data as unknown as State;
}
function locked<T>(o: PiOptions, action: (state: State, journal: string) => T): T {
  const c = context(o); assertSafePath(c.base); mkdirSync(c.base, { recursive: true });
  const lock = join(c.base, "operation.lock");
  try { mkdirSync(lock); } catch { throw new Error(`Pi installer lock exists: ${lock}`); }
  try {
    const journal = join(c.base, "recovery.json"); if (existsSync(journal)) throw new Error(`unfinished Pi operation: inspect ${journal}`);
    return action(load(c.base), journal);
  } finally { rmSync(lock, { recursive: true, force: true }); }
}
function native(o: PiOptions, args: string[], journal?: string): string {
  const c = context(o); mkdirSync(c.agent, { recursive: true });
  const command = [...args, "--agent-dir", c.agent, ...(c.project ? [] : ["--no-approve"])];
  const record = journal ? JSON.parse(text(journal)) : undefined;
  if (record) { record.stage = `pi ${args.join(" ")}:pending`; save(journal!, JSON.stringify(record, null, 2)); }
  let output: string;
  try { output = execFileSync("pi", command, { cwd: c.cwd, env: { ...process.env, PWD: c.cwd }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 90000, maxBuffer: 16 * 1024 * 1024 }); }
  catch (e) { const err = e as { stdout?: string; stderr?: string; message: string }; throw new Error(`pi ${args.join(" ")} failed: ${err.stderr || err.stdout || err.message}`); }
  if (record) { record.stage = `pi ${args.join(" ")}:complete`; record.completed = [...(record.completed ?? []), args]; save(journal!, JSON.stringify(record, null, 2)); }
  return output;
}
function definitions(settings: string): unknown[] {
  const packages = object(settings).packages;
  if (packages === undefined) return [];
  if (!Array.isArray(packages)) throw new Error(`packages must be an array: ${settings}`);
  return packages;
}
function configured(o: PiOptions, build: string): unknown | undefined {
  const c = context(o);
  return definitions(c.settings).find((definition) => {
    const source = typeof definition === "string" ? definition : definition && typeof definition === "object" ? (definition as { source?: unknown }).source : undefined;
    return typeof source === "string" && !/^(?:npm:|git:|https?:)/.test(source) && resolve(c.scope, source) === build;
  });
}
function same(r: Receipt, o: PiOptions): boolean { return r.name === o.name && (!o.source || r.source === o.source) && r.scope === o.scope && r.project === context(o).project; }
function packageIntact(receipt: Receipt): boolean {
  try {
    if (!receipt.build.startsWith(join(agentDir(), "agent-distro", "builds") + "/")) return false;
    assertSafePath(receipt.build);
    const actual: string[] = [];
    const visit = (dir: string, prefix: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) visit(join(dir, entry.name), rel);
        else if (entry.isFile()) actual.push(rel);
        else throw new Error("non-regular package entry");
      }
    };
    visit(receipt.build, "");
    if (!isDeepStrictEqual(actual.sort(), receipt.files.map((f) => f.path).sort())) return false;
    for (const f of receipt.files) {
      if (isAbsolute(f.path) || f.path.split("/").some((p) => !p || p === "." || p === "..")) return false;
      checkOwnedFile(join(receipt.build, f.path), f.digest);
    }
    return true;
  } catch { return false; }
}
function contributions(receipt: Receipt): boolean {
  const servers = object(receipt.mcp.path).mcpServers;
  if (Object.keys(receipt.mcp.entries).length && (!servers || typeof servers !== "object" || Array.isArray(servers))) return false;
  if (!Object.entries(receipt.mcp.entries).every(([key, value]) => isDeepStrictEqual((servers as Record<string, unknown> | undefined)?.[key], value))) return false;
  return !receipt.rules || text(receipt.rules.path).includes(receipt.rules.block) && !existsSync(join(dirname(receipt.rules.path), "AGENTS.override.md"));
}
export function statusPi(o: PiOptions) {
  const c = context(o), state = load(c.base), output = native(o, ["list"]);
  return { receipts: state.receipts.filter((r) => same(r, o)).map((r) => ({ ...r, active: (!c.project || piProjectTrusted(c.agent, c.project)) && isDeepStrictEqual(configured(o, r.build), r.definition) && output.includes(r.build) && packageIntact(r) && contributions(r) })), native: output };
}
function mcpChange(path: string, previous: Receipt | undefined, entries: Record<string, unknown>) {
  const before = text(path), doc = object(path);
  const current = doc.mcpServers ?? {};
  if (!current || typeof current !== "object" || Array.isArray(current)) throw new Error(`mcpServers must be an object: ${path}`);
  const servers = { ...current } as Record<string, unknown>;
  for (const [key, value] of Object.entries(previous?.mcp.entries ?? {})) {
    if (!isDeepStrictEqual(servers[key], value)) throw new Error(`owned MCP server was edited: ${key}`);
    delete servers[key];
  }
  for (const [key, value] of Object.entries(entries)) {
    if (Object.hasOwn(servers, key)) throw new Error(`MCP server is not owned by distro: ${key}`);
    if (/\$(?:\{)?CLAUDE_/.test(JSON.stringify(value))) throw new Error(`MCP server requires unresolved host path translation: ${key}`);
    servers[key] = value;
  }
  if (Object.keys(servers).length) doc.mcpServers = servers; else delete doc.mcpServers;
  return { before, next: Object.keys(doc).length ? JSON.stringify(doc, null, 2) + "\n" : "" };
}
export function installPi(o: PiOptions, selected: { source: SourceResult; pkg: Package }) {
  requireTrust(o); const c = context(o); const { source, pkg } = selected;
  if (pkg.name !== o.name) throw new Error("selected package does not match request");
  return locked(o, (state, journal) => {
    requireTrust(o);
    const related = state.receipts.filter((r) => r.source === source.id && r.name === pkg.name), previous = related.find((r) => same(r, o));
    for (const r of related) if (!packageIntact(r)) throw new Error(`owned Pi package was edited: ${r.build}`);
    if (previous && !statusPi(o).receipts.find((r) => r.build === previous.build)?.active) throw new Error("native Pi state drift; reconcile before changing it");
    if (previous?.commit === source.commit) return { receipt: previous, dropped: previous.unsupported };
    const tree = openTree(source.repo, source.commit), id = createHash("sha256").update(`${source.id}\0${pkg.name}`).digest("hex").slice(0, 16);
    const shared = related.find((r) => r.commit === source.commit);
    const build = shared?.build ?? join(c.base, "builds", `${id}-${source.commit}-${randomUUID()}`);
    const plan = planPortable(source, pkg, "pi", build, tree);
    const unsupported = plan.unsupported.filter((item) => !pkg.components.rules.some((r) => item === `unsupported rule:${r.name}`));
    const entries = (plan.configuration.mcpServers ?? {}) as Record<string, unknown>;
    const mcpPath = join(c.scope, "mcp.json"), mcp = mcpChange(mcpPath, previous, entries);
    const rulesPath = join(c.project ?? c.agent, "AGENTS.md"); assertSafePath(rulesPath);
    const rulesBefore = text(rulesPath); let rulesBase = rulesBefore;
    if (previous?.rules) { if (!rulesBase.includes(previous.rules.block)) throw new Error("owned Pi rules were edited"); rulesBase = rulesBase.replace(previous.rules.block, ""); }
    const marker = `<!-- agent-distro:${id}:start -->`;
    if (rulesBase.includes(marker)) throw new Error("unowned Pi rule block exists");
    const bodies = pkg.components.rules.map((rule) => { if (!rule.entry) throw new Error(`missing rule entry: ${rule.name}`); return tree.read(rule.entry).toString("utf8"); });
    if (bodies.length && existsSync(join(dirname(rulesPath), "AGENTS.override.md"))) throw new Error("AGENTS.override.md masks the target Pi rules");
    const block = bodies.length ? `${rulesBase && !rulesBase.endsWith("\n") ? "\n" : ""}${marker}\n${bodies.join("\n\n")}\n<!-- agent-distro:${id}:end -->\n` : "";
    const receipt: Receipt = { source: source.id, name: pkg.name, ref: source.ref, commit: source.commit, version: pkg.builtVersion, scope: o.scope, ...(c.project ? { project: c.project } : {}), build, files: [], definition: undefined, mcp: { path: mcpPath, entries, created: previous?.mcp.created ?? !existsSync(mcpPath) }, ...(block ? { rules: { path: rulesPath, block, created: previous?.rules?.created ?? !existsSync(rulesPath) } } : {}), unsupported };
    save(journal, JSON.stringify({ operation: "install", previous, receipt, before: { mcp: mcp.before, rules: rulesBefore }, stage: "building", completed: [] }, null, 2));
    if (shared) receipt.files = shared.files;
    else { mkdirSync(build, { recursive: true, mode: 0o700 }); receipt.files = plan.files.map((f) => ({ path: f.path, digest: writeOwnedFile(join(build, f.path), f.content, f.mode) })); }
    if (previous) native(o, ["remove", previous.build, ...(c.project ? ["-l"] : [])], journal);
    native(o, ["install", build, ...(c.project ? ["-l"] : [])], journal);
    receipt.definition = configured(o, build);
    if (receipt.definition === undefined || !native(o, ["list"]).includes(build)) throw new Error("native Pi listing does not confirm the installed package");
    if (Object.keys(entries).length || Object.keys(previous?.mcp.entries ?? {}).length) {
      if (!mcp.next && previous?.mcp.created) { if (text(mcpPath) !== mcp.before) throw new Error("MCP configuration changed concurrently"); rmSync(mcpPath); }
      else save(mcpPath, mcp.next || "{}\n", mcp.before);
    }
    if (block || previous?.rules) {
      if (!rulesBase && !block && previous?.rules?.created) { if (text(rulesPath) !== rulesBefore) throw new Error("rules changed concurrently"); rmSync(rulesPath); }
      else save(rulesPath, rulesBase + block, rulesBefore);
    }
    state.receipts = [...state.receipts.filter((r) => r !== previous), receipt]; save(join(c.base, "installed.json"), JSON.stringify(state, null, 2) + "\n"); rmSync(journal);
    if (previous && !state.receipts.some((r) => r.build === previous.build) && packageIntact(previous)) rmSync(previous.build, { recursive: true });
    return { receipt, dropped: unsupported };
  });
}
export function uninstallPi(o: PiOptions) {
  requireTrust(o); const c = context(o);
  return locked(o, (state, journal) => {
    const found = state.receipts.filter((r) => same(r, o)); if (found.length !== 1) throw new Error("expected one Pi ownership receipt; specify --source");
    const receipt = found[0]!;
    if (!statusPi(o).receipts.find((r) => r.build === receipt.build)?.active) throw new Error("native Pi state drift; reconcile before removal");
    const mcp = mcpChange(receipt.mcp.path, receipt, {});
    const rulesBefore = receipt.rules ? text(receipt.rules.path) : "";
    if (receipt.rules && !rulesBefore.includes(receipt.rules.block)) throw new Error("owned Pi rule block was edited");
    save(journal, JSON.stringify({ operation: "uninstall", receipt, before: { mcp: mcp.before, rules: rulesBefore }, stage: "started", completed: [] }, null, 2));
    native(o, ["remove", receipt.build, ...(c.project ? ["-l"] : [])], journal);
    if (configured(o, receipt.build) !== undefined) throw new Error("native Pi package declaration remains after removal");
    if (Object.keys(receipt.mcp.entries).length) { if (!mcp.next && receipt.mcp.created) { assertSafePath(receipt.mcp.path); if (text(receipt.mcp.path) !== mcp.before) throw new Error("MCP configuration changed concurrently"); rmSync(receipt.mcp.path); } else save(receipt.mcp.path, mcp.next || "{}\n", mcp.before); }
    if (receipt.rules) { const next = rulesBefore.replace(receipt.rules.block, ""); if (!next && receipt.rules.created) { assertSafePath(receipt.rules.path); if (text(receipt.rules.path) !== rulesBefore) throw new Error("rules changed concurrently"); rmSync(receipt.rules.path); } else save(receipt.rules.path, next, rulesBefore); }
    state.receipts = state.receipts.filter((r) => r !== receipt); save(join(c.base, "installed.json"), JSON.stringify(state, null, 2) + "\n"); rmSync(journal);
    if (!state.receipts.some((r) => r.build === receipt.build) && packageIntact(receipt)) rmSync(receipt.build, { recursive: true });
    return { removed: receipt };
  });
}
