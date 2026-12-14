import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser";
import { planPortable } from "./portable-build.ts";
import { assertSafePath, checkOwnedFile, fileDigest, writeOwnedFile } from "./portable-native.ts";
import type { Package, SourceResult } from "./schemas/catalog.ts";

export const OPENCODE_PERMISSION_VERSION = "2.4.1";
export function hasOpenCodePermissionHooks(paths: Iterable<string>): boolean {
  return [...paths].some((path) => /^plugins\/distro-.+\.js$/.test(path));
}
/** Only 2.4.1 has been qualified for the permission-v2 hook. */
export function requireOpenCodePermissionVersion(paths: Iterable<string>): void {
  if (!hasOpenCodePermissionHooks(paths)) return;
  const isolated = mkdtempSync(join(tmpdir(), "distro-opencode-version-"));
  try {
    const env = { PATH: process.env.PATH, HOME: isolated, XDG_CONFIG_HOME: join(isolated, "config"), XDG_CACHE_HOME: join(isolated, "cache"), XDG_DATA_HOME: join(isolated, "data"), XDG_STATE_HOME: join(isolated, "state"), OPENCODE_TEST_HOME: isolated, OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1" };
    let version: string;
    try { version = execFileSync("opencode", ["--version"], { cwd: isolated, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000, maxBuffer: 4096 }).trim(); }
    catch { throw new Error("OpenCode permission hooks require an available OpenCode 2.4.1 executable; version probe failed"); }
    const match = /^(?:opencode\s+v?)?(\d+\.\d+\.\d+)$/.exec(version);
    if (!match || match[1] !== OPENCODE_PERMISSION_VERSION) throw new Error(`OpenCode permission hooks require OpenCode ${OPENCODE_PERMISSION_VERSION}; unsupported or unverified version: ${version || "(empty)"}`);
  } finally { rmSync(isolated, { recursive: true, force: true }); }
}

export interface OpenCodeOptions { dir: string; name: string; source?: string; ref?: string; scope: "user" | "project"; project: string }
interface Contribution { instructions: string[]; servers: Record<string, unknown> }
export interface OpenCodeReceipt { source: string; name: string; ref: string; commit: string; version: string; files: Record<string, string>; configuration: Contribution; unsupported: string[] }
interface State { version: 1; receipts: OpenCodeReceipt[] }
function root(o: OpenCodeOptions): string { return resolve(o.scope === "project" ? join(realpathSync(o.project), ".opencode") : process.env.OPENCODE_CONFIG_DIR ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opencode")); }
function atomic(path: string, data: string, expected?: string | null): void {
  assertSafePath(path); mkdirSync(dirname(path), { recursive: true });
  const mode = existsSync(path) ? lstatSync(path).mode & 0o777 : 0o600;
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, data, { flag: "wx", mode });
    assertSafePath(path);
    if (expected !== undefined && (existsSync(path) ? readFileSync(path, "utf8") : null) !== expected) throw new Error(`configuration changed concurrently: ${path}`);
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}
function stateAt(base: string): State {
  const path = join(base, ".distro", "installed.json"); assertSafePath(path);
  if (!existsSync(path)) return { version: 1, receipts: [] };
  const state = JSON.parse(readFileSync(path, "utf8")) as State;
  if (state.version !== 1 || !Array.isArray(state.receipts)) throw new Error("invalid OpenCode receipt state");
  return state;
}
function locked<T>(base: string, fn: (state: State, journal: string) => T): T {
  const meta = join(base, ".distro"); assertSafePath(meta); mkdirSync(meta, { recursive: true });
  const lock = join(meta, "operation.lock"); try { mkdirSync(lock); } catch { throw new Error(`installer lock exists: ${lock}`); }
  try { const journal = join(meta, "recovery.json"); assertSafePath(journal); if (existsSync(journal)) throw new Error(`unfinished OpenCode operation: inspect ${journal} before continuing`); return fn(stateAt(base), journal); }
  finally { rmSync(lock, { recursive: true, force: true }); }
}
function obj(x: unknown, label: string): Record<string, unknown> {
  if (!x || typeof x !== "object" || Array.isArray(x)) throw new Error(`${label} must be an object`);
  return x as Record<string, unknown>;
}
function document(text: string): Record<string, unknown> {
  const errors: ParseError[] = []; const value: unknown = parse(text, errors, { allowTrailingComma: true });
  if (errors.length) throw new Error("invalid OpenCode JSON configuration");
  return obj(value, "configuration");
}
function configPath(base: string): string {
  const json = join(base, "opencode.json"), jsonc = join(base, "opencode.jsonc"); assertSafePath(json); assertSafePath(jsonc);
  if (existsSync(json) && existsSync(jsonc)) throw new Error("both opencode.json and opencode.jsonc exist");
  return existsSync(jsonc) ? jsonc : json;
}
function contribution(config: Record<string, unknown>): Contribution {
  const instructions = config.instructions === undefined ? [] : config.instructions;
  if (!Array.isArray(instructions) || !instructions.every((x) => typeof x === "string")) throw new Error("instructions must be an array of strings");
  const mcp = config.mcp === undefined ? {} : obj(config.mcp, "mcp");
  return { instructions, servers: mcp.servers === undefined ? {} : obj(mcp.servers, "mcp.servers") };
}
function editConfig(original: string, remove: Contribution, add: Contribution): string {
  const before = document(original); const expected = structuredClone(before);
  const instructions = expected.instructions === undefined ? [] : expected.instructions;
  if (!Array.isArray(instructions) || !instructions.every((x) => typeof x === "string")) throw new Error("instructions must be an array of strings");
  for (const item of remove.instructions) { const index = instructions.indexOf(item); if (index < 0 || instructions.lastIndexOf(item) !== index) throw new Error(`owned instruction was edited: ${item}`); instructions.splice(index, 1); }
  for (const item of add.instructions) { if (instructions.includes(item)) throw new Error(`configuration instruction already exists: ${item}`); instructions.push(item); }
  const mcp = expected.mcp === undefined ? {} : obj(expected.mcp, "mcp");
  const servers = mcp.servers === undefined ? {} : obj(mcp.servers, "mcp.servers");
  for (const [key, value] of Object.entries(remove.servers)) { if (!Object.hasOwn(servers, key) || !isDeepStrictEqual(servers[key], value)) throw new Error(`owned MCP entry was edited: ${key}`); delete servers[key]; }
  for (const [key, value] of Object.entries(add.servers)) { if (Object.hasOwn(servers, key)) throw new Error(`configuration entry already exists: ${key}`); Object.defineProperty(servers, key, { value, enumerable: true, configurable: true, writable: true }); }
  let text = original;
  const change = (path: (string | number)[], value: unknown): void => { text = applyEdits(text, modify(text, path, value, { formattingOptions: { insertSpaces: true, tabSize: 2 } })); };
  if (remove.instructions.length || add.instructions.length) {
    const current = before.instructions === undefined ? [] : before.instructions as string[];
    if (before.instructions === undefined) change(["instructions"], []);
    for (const item of remove.instructions) { const index = current.indexOf(item); change(["instructions", index], undefined); current.splice(index, 1); }
    for (const item of add.instructions) { change(["instructions", -1], item); current.push(item); }
    expected.instructions = instructions;
  }
  for (const key of Object.keys(remove.servers)) change(["mcp", "servers", key], undefined);
  for (const [key, value] of Object.entries(add.servers)) change(["mcp", "servers", key], value);
  if (Object.keys(remove.servers).length || Object.keys(add.servers).length) { mcp.servers = servers; expected.mcp = mcp; }
  if (!isDeepStrictEqual(document(text), expected)) throw new Error("unsafe JSONC configuration edit refused");
  return text;
}
const empty = (): Contribution => ({ instructions: [], servers: {} });
function matching(state: State, o: OpenCodeOptions): OpenCodeReceipt[] { return state.receipts.filter((r) => r.name === o.name && (!o.source || r.source === o.source)); }
function ownedPath(base: string, path: string): string {
  const full = resolve(base, path), rel = relative(base, full);
  if (isAbsolute(path) || !rel || rel.startsWith("..") || rel === ".distro" || rel.startsWith(`.distro/`)) throw new Error(`unsafe receipt path: ${path}`);
  return full;
}
function snapshots(base: string, files: Record<string, string>): Record<string, { content: string; mode: number }> {
  return Object.fromEntries(Object.keys(files).map((path) => { const full = ownedPath(base, path); return [path, { content: readFileSync(full).toString("base64"), mode: lstatSync(full).mode & 0o777 }]; }));
}
function verify(base: string, r: OpenCodeReceipt, config: string, checkVersion = true): void {
  if (checkVersion) requireOpenCodePermissionVersion(Object.keys(r.files));
  for (const [path, digest] of Object.entries(r.files)) checkOwnedFile(ownedPath(base, path), digest);
  editConfig(config, r.configuration, empty());
}
export function statusOpenCode(o: OpenCodeOptions): { receipts: (OpenCodeReceipt & { active: boolean; error?: string })[] } {
  const base = root(o); const state = stateAt(base); const path = configPath(base); const config = existsSync(path) ? readFileSync(path, "utf8") : "{}";
  return { receipts: matching(state, o).map((r) => { try { verify(base, r, config); return { ...r, active: true }; } catch (e) { return { ...r, active: false, error: (e as Error).message }; } }) };
}
export function installOpenCode(o: OpenCodeOptions, selected: { source: SourceResult; pkg: Package }): { receipt: OpenCodeReceipt; unsupported: string[] } {
  const base = root(o); const { source, pkg } = selected; const plan = planPortable(source, pkg, "opencode", base);
  requireOpenCodePermissionVersion(plan.files.map((f) => f.path));
  return locked(base, (state, journal) => {
    const found = matching(state, { ...o, source: source.id }); if (found.length > 1) throw new Error("ambiguous ownership receipt"); const previous = found[0];
    const configFile = configPath(base), configBefore = existsSync(configFile) ? readFileSync(configFile, "utf8") : null, config = configBefore ?? "{}";
    if (previous) verify(base, previous, config);
    const additions = contribution(plan.configuration); const nextConfig = editConfig(config, previous?.configuration ?? empty(), additions);
    const oldFiles = previous?.files ?? {};
    const files: Record<string, string> = Object.create(null);
    for (const f of plan.files) {
      const path = ownedPath(base, f.path); assertSafePath(path);
      if (existsSync(path) && !Object.hasOwn(oldFiles, f.path)) throw new Error(`file already exists: ${path}`);
      files[f.path] = fileDigest(f.content, f.mode);
    }
    const receipt: OpenCodeReceipt = { source: source.id, name: pkg.name, ref: source.ref, commit: source.commit, version: pkg.builtVersion, files, configuration: additions, unsupported: plan.unsupported };
    if (previous && isDeepStrictEqual(previous, receipt)) return { receipt: previous, unsupported: plan.unsupported };
    atomic(journal, JSON.stringify({ operation: "install", previous, receipt, configFile, config, state, files: snapshots(base, oldFiles) }, null, 2));
    for (const path of Object.keys(oldFiles)) rmSync(ownedPath(base, path));
    for (const f of plan.files) writeOwnedFile(ownedPath(base, f.path), f.content, f.mode);
    if (nextConfig !== config) atomic(configFile, nextConfig, configBefore);
    state.receipts = [...state.receipts.filter((r) => r !== previous), receipt]; atomic(join(base, ".distro", "installed.json"), JSON.stringify(state, null, 2) + "\n"); rmSync(journal);
    return { receipt, unsupported: plan.unsupported };
  });
}
export function uninstallOpenCode(o: OpenCodeOptions): { removed: OpenCodeReceipt } {
  const base = root(o); return locked(base, (state, journal) => {
    const found = matching(state, o); if (found.length !== 1) throw new Error(found.length ? "ambiguous receipt; specify --source" : "no matching ownership receipt");
    const receipt = found[0]!; const configFile = configPath(base), configBefore = existsSync(configFile) ? readFileSync(configFile, "utf8") : null, config = configBefore ?? "{}";
    verify(base, receipt, config, false); const nextConfig = editConfig(config, receipt.configuration, empty());
    atomic(journal, JSON.stringify({ operation: "uninstall", receipt, configFile, config, state, files: snapshots(base, receipt.files) }, null, 2));
    for (const path of Object.keys(receipt.files)) rmSync(ownedPath(base, path));
    if (nextConfig !== config) atomic(configFile, nextConfig, configBefore);
    state.receipts = state.receipts.filter((r) => r !== receipt); atomic(join(base, ".distro", "installed.json"), JSON.stringify(state, null, 2) + "\n"); rmSync(journal); return { removed: receipt };
  });
}
