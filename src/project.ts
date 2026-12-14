import { randomUUID } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { z } from "zod";
import { ConfigError, loadLock, loadSources, parseWith, serializeLock } from "./config.ts";
import { install, select, support, INSTALLED_TARGETS, type Options } from "./native.ts";
import { normalizeRepoUrl } from "./git.ts";
import { sourceSchema, refsOf } from "./schemas/sources.ts";
import { lockEntrySchema } from "./schemas/lock.ts";

const item = z.strictObject({ source: z.string().min(1), name: z.string().min(1), ref: z.string().min(1), target: z.enum(INSTALLED_TARGETS) });
const manifestSchema = z.strictObject({ version: z.literal(1), installs: z.array(item) });
const lockedItem = z.strictObject({ ...item.shape, definition: sourceSchema, locked: lockEntrySchema });
const projectLockSchema = z.strictObject({ version: z.literal(1), installs: z.array(lockedItem) });
type Item = z.infer<typeof item>;
type LockedItem = z.infer<typeof lockedItem>;

function readRegular(path: string): string {
  let stat;
  try { stat = lstatSync(path); } catch { throw new ConfigError(`${path} not found`); }
  if (!stat.isFile()) throw new ConfigError(`refusing non-regular file: ${path}`);
  return readFileSync(path, "utf8");
}
function validateItems(items: Item[]): void {
  const seen = new Set<string>();
  for (const i of items) {
    // A target cannot install multiple versions or sources of the same package in one project.
    const key = `${i.target}\0${i.name}`;
    if (seen.has(key)) throw new ConfigError(`duplicate or conflicting install: ${i.name} for ${i.target}`);
    seen.add(key);
  }
}
function manifest(project: string) {
  const data = parseWith(manifestSchema, readRegular(join(project, "installs.yaml")), "installs.yaml");
  validateItems(data.installs); return data;
}
export function isPortableRepository(repo: string): boolean {
  const normalized = normalizeRepoUrl(repo);
  if (/^(?:https?|ssh|git):\/\//.test(normalized)) {
    try { return Boolean(new URL(normalized).hostname); } catch { return false; }
  }
  return /^[^/@:]+@[^/:]+:.+$/.test(normalized);
}
function portableRepo(repo: string): void {
  if (!isPortableRepository(repo) && process.env.DISTRO_PROJECT_ALLOW_LOCAL_REPOS !== "1") throw new ConfigError("local repository paths are not portable; use a remote repository");
}
function atomic(path: string, text: string): void {
  try { if (!lstatSync(path).isFile()) throw new ConfigError(`refusing non-regular file: ${path}`); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  const temp = `${path}.${randomUUID()}.tmp`;
  try { writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
    try { if (!lstatSync(path).isFile()) throw new ConfigError(`refusing non-regular file: ${path}`); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}
function catalog(entry: LockedItem, fn: (dir: string, options: Options) => unknown): unknown {
  const dir = mkdtempSync(join(tmpdir(), "distro-project-"));
  try {
    const definition = { ...entry.definition, ref: entry.locked.commit, refs: undefined };
    writeFileSync(join(dir, "sources.yaml"), stringify({ version: 1, sources: [definition] }));
    writeFileSync(join(dir, "sources.lock"), serializeLock({ version: 1, locked: [{ source: entry.source, repo: entry.locked.repo, ref: entry.locked.commit, refKind: "commit", commit: entry.locked.commit }] }));
    return fn(dir, { dir, source: entry.source, name: entry.name, ref: entry.locked.commit, target: entry.target, scope: "project", project: "" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
function preflight(entries: LockedItem[], project: string): void {
  for (const entry of entries) catalog(entry, (_dir, options) => {
    options.project = project;
    const selected = select(options);
    if (selected.source.commit !== entry.locked.commit) throw new ConfigError("selected commit differs from project lock");
    const result = support(selected.source, selected.pkg, entry.target);
    if (!result.supported || result.dropped.length) throw new ConfigError(`unsupported ${entry.name} for ${entry.target}: ${[result.reason, ...result.dropped].filter(Boolean).join(", ")}`);
  });
}
export function projectLock(dir: string, project: string) {
  const desired = manifest(project); const sources = loadSources(dir); const lock = loadLock(dir);
  if (!lock) throw new ConfigError("sources.lock not found");
  const entries: LockedItem[] = desired.installs.map((i) => {
    const definition = sources.sources.find((s) => s.id === i.source);
    const locked = lock.locked.find((l) => l.source === i.source && l.ref === i.ref);
    if (!definition || !refsOf(definition).includes(i.ref) || !locked || locked.repo !== definition.repo) throw new ConfigError(`no matching catalog lock for ${i.source}@${i.ref}`);
    portableRepo(definition.repo);
    // Only the selected ref is retained; other catalog refs are irrelevant.
    const { refs: _refs, ref: _ref, upstream: _upstream, description: _description, ...rest } = definition;
    return { ...i, definition: { ...rest, ref: i.ref }, locked };
  });
  preflight(entries, project);
  const text = "# Generated by distro project-lock; do not edit.\n" + stringify({ version: 1, installs: entries }, { lineWidth: 0 });
  atomic(join(project, "installs.lock"), text);
  return { entries: entries.length };
}
export function syncProject(project: string, dryRun = false, installer: typeof install = install) {
  const desired = manifest(project);
  const lock = parseWith(projectLockSchema, readRegular(join(project, "installs.lock")), "installs.lock");
  validateItems(lock.installs);
  if (JSON.stringify(desired.installs) !== JSON.stringify(lock.installs.map(({ source, name, ref, target }) => ({ source, name, ref, target })))) throw new ConfigError("installs.lock is stale; run distro project-lock");
  for (const e of lock.installs) {
    if (e.definition.id !== e.source || e.definition.repo !== e.locked.repo || e.locked.source !== e.source || e.locked.ref !== e.ref || !refsOf(e.definition).includes(e.ref)) throw new ConfigError(`inconsistent lock entry ${e.source}@${e.ref}`);
    portableRepo(e.definition.repo);
  }
  preflight(lock.installs, project);
  const results: { source: string; name: string; target: string; status: string; result?: unknown; error?: string }[] = [];
  for (const e of lock.installs) {
    const base = { source: e.source, name: e.name, target: e.target };
    if (dryRun) { results.push({ ...base, status: "planned" }); continue; }
    try { const result = catalog(e, (_dir, options) => installer({ ...options, project })); results.push({ ...base, status: "installed", result }); }
    catch (error) { results.push({ ...base, status: "failed", error: (error as Error).message }); }
  }
  return { ok: results.every((r) => r.status !== "failed"), results };
}
