import { resolveRef } from "./git.ts";
import type { LockEntry, LockFile } from "./schemas/lock.ts";
import { type Source, type SourcesFile, refsOf } from "./schemas/sources.ts";

export type RefResolver = (repo: string, ref: string) => ReturnType<typeof resolveRef>;

/** Resolve every ref in sources.yaml to a commit. Output order follows sources.yaml and is otherwise deterministic. */
export function buildLock(sources: SourcesFile, resolve: RefResolver = resolveRef): LockFile {
  const locked: LockEntry[] = [];
  for (const s of sources.sources) {
    for (const ref of refsOf(s)) {
      const r = resolve(s.repo, ref);
      const e: LockEntry = { source: s.id, repo: s.repo, ref, refKind: r.refKind, commit: r.commit };
      if (r.tagObject) e.tagObject = r.tagObject;
      locked.push(e);
    }
  }
  return { version: 1, locked };
}

export interface LockDiff {
  kind: "missing" | "stale" | "changed" | "extra";
  source: string;
  ref: string;
  expected?: string;
  actual?: string;
}

/** Compare a lock on disk with a freshly resolved one. */
export function diffLock(existing: LockFile | undefined, fresh: LockFile): LockDiff[] {
  const out: LockDiff[] = [];
  const have = new Map((existing?.locked ?? []).map((e) => [`${e.source}\0${e.ref}`, e]));
  for (const f of fresh.locked) {
    const k = `${f.source}\0${f.ref}`;
    const e = have.get(k);
    have.delete(k);
    if (!e) out.push({ kind: "missing", source: f.source, ref: f.ref, actual: f.commit });
    else if (e.commit !== f.commit || e.tagObject !== f.tagObject || e.repo !== f.repo || e.refKind !== f.refKind) {
      out.push({ kind: "changed", source: f.source, ref: f.ref, expected: `${e.commit}${e.tagObject ? ` (tag ${e.tagObject})` : ""}`, actual: `${f.commit}${f.tagObject ? ` (tag ${f.tagObject})` : ""}` });
    }
  }
  for (const e of have.values()) out.push({ kind: "extra", source: e.source, ref: e.ref, expected: e.commit });
  return out;
}

export function lockEntriesFor(lock: LockFile, source: Source): LockEntry[] {
  const refs = refsOf(source);
  const out: LockEntry[] = [];
  for (const ref of refs) {
    const e = lock.locked.find((l) => l.source === source.id && l.ref === ref);
    if (e && e.repo === source.repo) out.push(e);
  }
  return out;
}
