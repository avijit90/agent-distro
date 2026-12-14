import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { ConfigError, loadLock, loadSources, serializeLock } from "./config.ts";
import { compareCommits, resolveRef } from "./git.ts";
import { refsOf, sourcesFileSchema, type Source } from "./schemas/sources.ts";
import type { LockEntry } from "./schemas/lock.ts";

function entry(source: Source, ref: string): LockEntry {
  const r = resolveRef(source.repo, ref);
  return { source: source.id, repo: source.repo, ref, refKind: r.refKind, commit: r.commit, ...(r.tagObject ? { tagObject: r.tagObject } : {}) };
}

// Keep comments and unrelated source formatting; all validation and Git resolution precedes writes.
type Snapshot = { sources: string; lock: string | null };
function snapshot(dir: string): Snapshot {
  const sources = readFileSync(join(dir, "sources.yaml"), "utf8");
  const path = join(dir, "sources.lock");
  return { sources, lock: existsSync(path) ? readFileSync(path, "utf8") : null };
}
function writeSource(dir: string, source: Source, action: "add" | "bump", lock: LockEntry[], expected: Snapshot): void {
  const file = join(dir, "sources.yaml");
  const doc = parseDocument(expected.sources);
  if (action === "add") doc.addIn(["sources"], source);
  else {
    const all = loadSources(dir).sources;
    const index = all.findIndex((s) => s.id === source.id);
    if (source.ref) { doc.setIn(["sources", index, "ref"], source.ref); }
    else { doc.setIn(["sources", index, "refs"], source.refs); }
    if (source.fork) doc.setIn(["sources", index, "fork"], source.fork);
  }
  const content = doc.toString({ lineWidth: 0 });
  sourcesFileSchema.parse(doc.toJS());
  const lockPath = join(dir, "sources.lock");
  const journal = join(dir, ".distro-source-recovery.json");
  const before = expected;
  const after = { sources: content, lock: serializeLock({ version: 1, locked: lock }) };
  writeFileSync(journal, JSON.stringify({ before, after }), { flag: "wx", mode: 0o600 });
  try {
    const current = snapshot(dir);
    if (current.sources !== before.sources || current.lock !== before.lock) throw new ConfigError("source files changed concurrently; update refused");
    atomicReplace(file, after.sources);
    const currentLock = existsSync(lockPath) ? readFileSync(lockPath, "utf8") : null;
    if (currentLock !== before.lock) throw new ConfigError("sources.lock changed concurrently; update refused");
    atomicReplace(lockPath, after.lock);
    rmSync(journal);
  } catch (error) {
    try { recoverSourceUnlocked(dir); } catch { /* Keep the journal for explicit recovery. */ }
    throw error;
  }
}


function atomicReplace(path: string, content: string): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  try { writeFileSync(temp, content, { flag: "wx", mode: existsSync(path) ? lstatSync(path).mode & 0o777 : 0o644 }); renameSync(temp, path); }
  finally { rmSync(temp, { force: true }); }
}

/** Restore pre-update files only when neither has been edited independently. */
function recoverSourceUnlocked(dir: string): void {
  const journal = join(dir, ".distro-source-recovery.json");
  if (!existsSync(journal)) throw new ConfigError("no unfinished source update");
  const record = JSON.parse(readFileSync(journal, "utf8")) as { before: { sources: string; lock: string | null }; after: { sources: string; lock: string } };
  if (!record || typeof record.before?.sources !== "string" || !(typeof record.before.lock === "string" || record.before.lock === null) || typeof record.after?.sources !== "string" || typeof record.after.lock !== "string") throw new ConfigError("invalid source recovery journal");
  const paths = { sources: join(dir, "sources.yaml"), lock: join(dir, "sources.lock") };
  for (const key of ["sources", "lock"] as const) {
    const current = existsSync(paths[key]) ? readFileSync(paths[key], "utf8") : null;
    if (current !== record.before[key] && current !== record.after[key]) throw new ConfigError(`${paths[key]} changed since the interrupted update; inspect the journal manually`);
  }
  atomicReplace(paths.sources, record.before.sources);
  if (record.before.lock === null) rmSync(paths.lock, { force: true }); else atomicReplace(paths.lock, record.before.lock);
  rmSync(journal);
}

function addSourceUnlocked(dir: string, candidate: unknown): { source: Source; locked: LockEntry } {
  const expected = snapshot(dir);
  const current = loadSources(dir);
  const parsed = sourcesFileSchema.safeParse({ version: 1, sources: [...current.sources, candidate] });
  if (!parsed.success) throw new ConfigError("invalid source", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));
  const source = parsed.data.sources.at(-1)!;
  if (refsOf(source).length !== 1) throw new ConfigError("source add accepts exactly one ref");
  const lock = loadLock(dir);
  if (!lock && current.sources.length) throw new ConfigError("sources.lock not found; run distro lock before adding a source");
  for (const s of current.sources) for (const ref of refsOf(s)) {
    if (!lock?.locked.some((l) => l.source === s.id && l.ref === ref && l.repo === s.repo)) throw new ConfigError(`missing lock for ${s.id}@${ref}; run distro lock first`);
  }
  const ref = source.ref ?? source.refs![0]!;
  const locked = entry(source, ref);
  writeSource(dir, source, "add", [...(lock?.locked ?? []), locked], expected);
  return { source, locked };
}

function bumpSourceUnlocked(dir: string, id: string, ref: string, allowMovedTags = false, forkRevision?: number): { source: Source; locked: LockEntry } {
  const expected = snapshot(dir);
  const current = loadSources(dir);
  const old = current.sources.find((s) => s.id === id);
  if (!old) throw new ConfigError(`no source "${id}"`);
  const previousRef = old.ref ?? old.refs![0]!;
  const parsed = sourcesFileSchema.safeParse({ version: 1, sources: current.sources.map((s) => s.id !== id ? s : { ...s, ...(s.ref ? { ref } : { refs: [ref, ...s.refs!.slice(1).filter((r) => r !== ref)] }), ...(s.fork && forkRevision !== undefined ? { fork: { ...s.fork, revision: forkRevision } } : {}) }) });
  if (!parsed.success) throw new ConfigError("invalid ref", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));
  const source = parsed.data.sources.find((s) => s.id === id)!;
  const lock = loadLock(dir);
  const previous = lock?.locked.find((l) => l.source === id && l.ref === previousRef && l.repo === old.repo);
  if (!lock || !previous) throw new ConfigError(`missing lock for ${id}@${previousRef}; run distro lock first`);
  const locked = entry(source, ref);
  if (old.fork && forkRevision !== undefined && forkRevision < old.fork.revision) throw new ConfigError("fork revision cannot decrease");
  if (old.fork && locked.commit !== previous.commit && (!forkRevision || forkRevision <= old.fork.revision)) throw new ConfigError(`fork commit changed; pass --fork-revision greater than ${old.fork.revision}`);
  if (!old.fork && forkRevision !== undefined) throw new ConfigError("--fork-revision requires fork version metadata");
  const existing = lock.locked.find((l) => l.source === id && l.ref === ref && l.repo === old.repo);
  if (existing?.refKind === "tag" && (existing.commit !== locked.commit || existing.tagObject !== locked.tagObject || locked.refKind !== "tag") && !allowMovedTags) throw new ConfigError(`release tag changed: ${id}@${ref}; inspect the change and use --allow-moved-tags to accept it`);
  const next = lock.locked.filter((l) => !(l.source === id && (l.ref === previousRef || l.ref === ref)));
  const insertion = lock.locked.indexOf(previous);
  next.splice(Math.min(insertion, next.length), 0, locked);
  writeSource(dir, source, "bump", next, expected);
  return { source, locked };
}

// A persistent lock intentionally requires manual inspection after a crashed process.
// Recovery must never run while another source update is between its two writes.
export function withSourceLock<T>(dir: string, fn: () => T): T {
  const path = join(dir, ".distro-source-operation.lock");
  try { mkdirSync(path, { mode: 0o700 }); }
  catch { throw new ConfigError(`source operation lock exists: ${path}; if no operation is running, inspect and remove it before recovery`); }
  try { return fn(); } finally { rmSync(path, { recursive: true, force: true }); }
}
export function recoverSource(dir: string): void { return withSourceLock(dir, () => recoverSourceUnlocked(dir)); }
export function addSource(dir: string, candidate: unknown): { source: Source; locked: LockEntry } { return withSourceLock(dir, () => addSourceUnlocked(dir, candidate)); }
export function bumpSource(dir: string, id: string, ref: string, allowMovedTags = false, forkRevision?: number): { source: Source; locked: LockEntry } { return withSourceLock(dir, () => bumpSourceUnlocked(dir, id, ref, allowMovedTags, forkRevision)); }

export function outdatedSource(dir: string, id: string) {
  const source = loadSources(dir).sources.find((s) => s.id === id);
  if (!source) throw new ConfigError(`no source "${id}"`);
  if (!source.upstream?.ref) throw new ConfigError(`${id} requires upstream.repo and upstream.ref for comparison`);
  const ref = source.ref ?? source.refs![0]!;
  const locked = loadLock(dir)?.locked.find((l) => l.source === id && l.ref === ref && l.repo === source.repo);
  if (!locked) throw new ConfigError(`missing lock for ${id}@${ref}; run distro lock first`);
  const upstream = resolveRef(source.upstream.repo, source.upstream.ref);
  const counts = compareCommits(source.repo, locked.commit, source.upstream.repo, upstream.commit);
  return { source: id, locked: locked.commit, upstream: { ...source.upstream, commit: upstream.commit }, ...counts };
}
