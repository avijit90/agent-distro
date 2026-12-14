import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";
import { basename, dirname, join } from "../paths.ts";
import type { Diagnostic, SymlinkRef, TokenRef } from "../schemas/catalog.ts";
import { type SourceTree, type WalkedFile, realpath, walkFiles } from "../tree.ts";

export class Diags {
  readonly list: Diagnostic[] = [];
  add(severity: Diagnostic["severity"], code: string, message: string, path?: string): void {
    const d: Diagnostic = path === undefined ? { severity, code, message } : { severity, code, message, path };
    if (!this.list.some((x) => x.code === d.code && x.path === d.path && x.message === d.message)) this.list.push(d);
  }
  error(code: string, message: string, path?: string): void {
    this.add("error", code, message, path);
  }
  warn(code: string, message: string, path?: string): void {
    this.add("warning", code, message, path);
  }
  info(code: string, message: string, path?: string): void {
    this.add("info", code, message, path);
  }
}

export function parseFrontmatter(text: string): Record<string, unknown> {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/.exec(text);
  if (!m) return {};
  try {
    const v = parseYaml(m[1] as string);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function readText(tree: SourceTree, path: string): string {
  return tree.read(path).toString("utf8").replace(/^﻿/, "");
}

export function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

export function strList(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  return [];
}

export interface FileSet {
  files: WalkedFile[];
  fileCount: number;
  digest: string;
  linked: boolean;
  symlinks: SymlinkRef[];
}

/** Enumerate a directory (through in-repo links), digest it, and report link problems. */
export function describeDir(tree: SourceTree, dir: string, viewPath: string, diags: Diags): FileSet {
  const { files, issues } = walkFiles(tree, dir);
  for (const i of issues) {
    const sev = i.code === "dangling-symlink" || i.code === "loop" ? "warning" : "error";
    diags.add(sev, i.code, i.message, `${viewPath}/${i.path}`.replace(/\/+/g, "/"));
  }
  return { files, fileCount: files.length, digest: digestOf(tree, files), linked: files.some((f) => f.linked), symlinks: [] };
}

export function describeFile(tree: SourceTree, real: string): FileSet {
  const files: WalkedFile[] = [{ rel: basename(real), real, linked: false }];
  return { files, fileCount: 1, digest: digestOf(tree, files), linked: false, symlinks: [] };
}

export function digestOf(tree: SourceTree, files: WalkedFile[]): string {
  const h = createHash("sha256");
  for (const f of files) {
    const oid = tree.entry(f.real)?.oid ?? "";
    const mode = tree.entry(f.real)?.mode ?? "";
    h.update(`${f.rel}\0${mode}\0${oid}\n`);
  }
  return h.digest("hex");
}

/** Collect every symlink inside `dir` (as stored in git), with the outcome of resolving it. */
export function collectSymlinks(tree: SourceTree, dir: string): SymlinkRef[] {
  const out: SymlinkRef[] = [];
  const seen = new Set<string>();
  const visit = (d: string): void => {
    if (seen.has(d)) return;
    seen.add(d);
    for (const e of tree.list(d)) {
      if (basename(e.path) === ".git") continue;
      if (e.type === "dir") visit(e.path);
      else if (e.type === "symlink") {
        const r = realpath(tree, e.path);
        const target = e.target ?? "";
        if (r.ok) {
          out.push({ path: e.path, target, resolved: r.path, status: "ok" });
          if (r.entry.type === "dir") visit(r.path);
        } else {
          const status = r.code === "missing" ? "dangling" : r.code === "escapes-root" ? "escapes-root" : r.code === "absolute-link" ? "absolute" : "loop";
          out.push({ path: e.path, target, status });
        }
      }
    }
  };
  visit(dir);
  return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}

export function entryIfFile(tree: SourceTree, path: string): string | undefined {
  const r = realpath(tree, path);
  return r.ok && r.entry.type === "file" ? r.path : undefined;
}

export function sortBy<T>(items: T[], key: (t: T) => string): T[] {
  return [...items].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

export function parseJson(text: string): unknown {
  return JSON.parse(text.replace(/^﻿/, ""));
}

export function stem(file: string): string {
  const b = basename(file);
  const i = b.lastIndexOf(".");
  return i > 0 ? b.slice(0, i) : b;
}

export { basename, dirname, join };

export const TOKEN_RE = /\$\{(CLAUDE_PLUGIN_ROOT|CLAUDE_PLUGIN_DATA|CLAUDE_PROJECT_DIR|CLAUDE_PLUGIN_OPTION_[A-Z0-9_]+|user_config\.[A-Za-z0-9_]+)\}|\$(CLAUDE_PLUGIN_ROOT|CLAUDE_PLUGIN_DATA|CLAUDE_PROJECT_DIR)\b/g;
const MAX_SCAN_BYTES = 2 * 1024 * 1024;

/** Find host path-variable references in the given real files. Binary and oversized files are skipped. */
export function scanTokens(tree: SourceTree, files: string[], owner: (file: string) => string): TokenRef[] {
  const out: TokenRef[] = [];
  const unique = [...new Set(files)].sort();
  tree.prefetch?.(unique.filter((f) => (tree.entry(f)?.size ?? 0) <= MAX_SCAN_BYTES));
  for (const file of unique) {
    const e = tree.entry(file);
    if (!e || e.type !== "file" || (e.size ?? 0) > MAX_SCAN_BYTES) continue;
    const recorded = tree.recordedTokens?.(file);
    if (recorded) {
      for (const r of recorded as Omit<TokenRef, "owner" | "file">[]) out.push({ ...r, file, owner: owner(file) });
      continue;
    }
    let buf: Buffer;
    try {
      buf = tree.read(file);
    } catch {
      continue;
    }
    if (buf.subarray(0, 8000).includes(0)) continue;
    const lines = buf.toString("utf8").split(/\r?\n/);
    lines.forEach((line, i) => {
      TOKEN_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = TOKEN_RE.exec(line))) {
        const braced = m[1] !== undefined;
        const token = (m[1] ?? m[2]) as string;
        const rest = line.slice(m.index + m[0].length);
        const sm = /^(\/[^\s"'`)<>\]}|;,]*)/.exec(rest);
        const suffix = sm ? (sm[1] as string).replace(/[.:]+$/, "") : undefined;
        const ref: TokenRef = { file, line: i + 1, token, form: braced ? "braced" : "bare", owner: owner(file) };
        if (suffix && suffix !== "/") ref.suffix = suffix;
        out.push(ref);
      }
    });
  }
  return out.sort((a, b) => (a.file !== b.file ? (a.file < b.file ? -1 : 1) : a.line - b.line || (a.token < b.token ? -1 : 1)));
}
