import { type GitTree } from "./git.ts";
import { parseFrontmatter, scanTokens } from "./readers/util.ts";
import { MemoryTree, type SourceTree } from "./tree.ts";

/**
 * A recorded snapshot of one commit: its full tree listing (paths, modes, blob ids, sizes, symlink targets),
 * the bodies of the small manifest files the readers parse, the front matter of every Markdown file, and the
 * host path-variable references found in every text file. It lets tests run the real readers over the real
 * layout of a third-party repository without copying that repository's content.
 */
export interface Snapshot {
  version: 1;
  repo: string;
  commit: string;
  /** [path, mode, oid, size, symlinkTarget?] */
  entries: [string, string, string, number, string?][];
  bodies: Record<string, string>;
  tokens: Record<string, { line: number; token: string; form: "braced" | "bare"; suffix?: string }[]>;
}

const FULL_BODY = /\.(json|ya?ml)$/;
const MAX_BODY = 20 * 1024;

export function record(tree: GitTree, repo: string): Snapshot {
  const snap: Snapshot = { version: 1, repo, commit: tree.commit, entries: [], bodies: {}, tokens: {} };
  const files: string[] = [];
  for (const e of tree.entries()) {
    if (e.type === "dir") continue;
    snap.entries.push(e.target !== undefined ? [e.path, e.mode, e.oid ?? "", e.size ?? 0, e.target] : [e.path, e.mode, e.oid ?? "", e.size ?? 0]);
    if (e.type === "file") files.push(e.path);
  }
  tree.prefetch(files.filter((f) => (tree.entry(f)?.size ?? 0) <= 2 * 1024 * 1024));
  for (const f of files) {
    const size = tree.entry(f)?.size ?? 0;
    if (FULL_BODY.test(f) && size <= MAX_BODY) snap.bodies[f] = tree.read(f).toString("utf8");
    else if (f.endsWith(".md") && size <= 2 * 1024 * 1024) {
      const text = tree.read(f).toString("utf8");
      const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/.exec(text);
      // keep only the front matter; re-emit it verbatim so parseFrontmatter sees the same thing
      if (m && Object.keys(parseFrontmatter(text)).length > 0) snap.bodies[f] = `---\n${m[1]}\n---\n`;
    }
  }
  for (const t of scanTokens(tree, files, () => "")) {
    (snap.tokens[t.file] ??= []).push({ line: t.line, token: t.token, form: t.form, ...(t.suffix ? { suffix: t.suffix } : {}) });
  }
  return snap;
}

export function load(snap: Snapshot): SourceTree {
  const t = new MemoryTree(snap.commit);
  for (const [path, mode, oid, size, target] of snap.entries) {
    if (mode === "120000") t.addSymlink(path, target ?? "");
    else if (mode === "160000") t.addSubmodule(path);
    else t.addFile(path, snap.bodies[path] ?? null, { size, mode, oid: oid || undefined, tokens: snap.tokens[path] ?? [] });
  }
  return t;
}
