import { createHash } from "node:crypto";
import { BoundaryError, basename, dirname, isWithin, resolveWithin } from "./paths.ts";

export type EntryType = "file" | "dir" | "symlink" | "submodule";

export interface TreeEntry {
  path: string;
  type: EntryType;
  mode: string;
  /** git object id (blob/tree/commit) when known */
  oid?: string;
  size?: number;
  /** raw link target for symlinks */
  target?: string;
}

/** Read-only view of one commit of a source repository. Never touches a working directory. */
export interface SourceTree {
  readonly commit: string;
  entry(path: string): TreeEntry | undefined;
  /** immediate children of a directory ("" is the root), sorted by name */
  list(dir: string): TreeEntry[];
  read(path: string): Buffer;
  /** optional shortcut used by recorded snapshots that do not carry file bodies */
  recordedTokens?(path: string): unknown[] | undefined;
  /** optional bulk-read hint */
  prefetch?(paths: string[]): void;
}

export type Resolved =
  | { ok: true; path: string; entry: TreeEntry; links: string[] }
  | { ok: false; code: "missing" | "escapes-root" | "loop" | "absolute-link" | "submodule"; message: string; links: string[] };

const MAX_HOPS = 40;

/**
 * Resolve `path` to its real location, following symlinks at every segment.
 * A link may only land inside the repository: absolute targets and targets that
 * climb above the root are refused, and chains longer than MAX_HOPS are treated
 * as loops. Resolution is purely lexical over the git tree, so nothing outside the
 * repository is ever consulted.
 */
export function realpath(tree: SourceTree, path: string): Resolved {
  const links: string[] = [];
  let hops = 0;
  const pending = path.split("/").filter((s) => s !== "" && s !== ".");
  let current: string[] = [];
  try {
    while (pending.length > 0) {
      const seg = pending.shift() as string;
      if (seg === "..") {
        if (current.length === 0) throw new BoundaryError("escapes-root", `path escapes the repository root: ${path}`);
        current.pop();
        continue;
      }
      current.push(seg);
      const here = current.join("/");
      const e = tree.entry(here);
      if (!e) return { ok: false, code: "missing", message: `no such path: ${here}`, links };
      if (e.type === "submodule") return { ok: false, code: "submodule", message: `${here} is a submodule`, links };
      if (e.type === "symlink") {
        if (++hops > MAX_HOPS) return { ok: false, code: "loop", message: `too many symlink hops resolving ${path}`, links };
        const target = e.target ?? "";
        if (target.startsWith("/") || /^[A-Za-z]:/.test(target)) {
          return { ok: false, code: "absolute-link", message: `${here} -> ${target}: absolute symlink target`, links };
        }
        links.push(here);
        current.pop();
        // re-queue the link target relative to the link's own directory
        pending.unshift(...target.split("/").filter((s) => s !== "" && s !== "."));
      }
    }
  } catch (err) {
    if (err instanceof BoundaryError) return { ok: false, code: "escapes-root", message: err.message, links };
    throw err;
  }
  const real = current.join("/");
  const entry = real === "" ? ({ path: "", type: "dir", mode: "040000" } as TreeEntry) : tree.entry(real);
  if (!entry) return { ok: false, code: "missing", message: `no such path: ${real}`, links };
  return { ok: true, path: real, entry, links };
}

/** In-memory tree, used for recorded snapshots and for building fixtures in tests. */
export class MemoryTree implements SourceTree {
  readonly commit: string;
  private readonly map = new Map<string, TreeEntry>();
  private readonly bodies = new Map<string, Buffer>();
  private readonly children = new Map<string, Set<string>>();
  private readonly tokenHits = new Map<string, unknown[]>();

  constructor(commit: string) {
    this.commit = commit;
    this.children.set("", new Set());
  }

  private link(path: string): void {
    let p = path;
    while (p !== "") {
      const parent = dirname(p);
      let kids = this.children.get(parent);
      if (!kids) this.children.set(parent, (kids = new Set()));
      kids.add(p);
      if (parent !== "" && !this.map.has(parent)) this.map.set(parent, { path: parent, type: "dir", mode: "040000" });
      p = parent;
    }
  }

  addFile(path: string, body: string | Buffer | null, opts: { size?: number; mode?: string; oid?: string; tokens?: unknown[] } = {}): this {
    const buf = body === null ? undefined : Buffer.from(body);
    const entry: TreeEntry = {
      path,
      type: "file",
      mode: opts.mode ?? "100644",
      size: buf ? buf.length : opts.size,
      oid: opts.oid ?? (buf ? gitBlobId(buf) : undefined),
    };
    this.map.set(path, entry);
    if (buf) this.bodies.set(path, buf);
    if (opts.tokens) this.tokenHits.set(path, opts.tokens);
    this.link(path);
    return this;
  }

  addSymlink(path: string, target: string): this {
    this.map.set(path, { path, type: "symlink", mode: "120000", target, size: target.length });
    this.link(path);
    return this;
  }

  addSubmodule(path: string): this {
    this.map.set(path, { path, type: "submodule", mode: "160000" });
    this.link(path);
    return this;
  }

  entry(path: string): TreeEntry | undefined {
    if (path === "") return { path: "", type: "dir", mode: "040000" };
    return this.map.get(path);
  }

  list(dir: string): TreeEntry[] {
    const kids = this.children.get(dir);
    if (!kids) return [];
    return [...kids].sort().map((p) => this.map.get(p) as TreeEntry);
  }

  read(path: string): Buffer {
    const b = this.bodies.get(path);
    if (!b) throw new Error(`body of ${path} is not available in this tree`);
    return b;
  }

  recordedTokens(path: string): unknown[] | undefined {
    return this.tokenHits.get(path);
  }

  entries(): TreeEntry[] {
    return [...this.map.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
  }
}

export function gitBlobId(buf: Buffer): string {
  return createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
}

/** Every file below `dir` (following links that stay inside the repo), sorted. */
export interface WalkedFile {
  /** path relative to the walked directory, as seen through any links */
  rel: string;
  /** real path in the repository */
  real: string;
  linked: boolean;
}
export interface WalkIssue {
  path: string;
  code: string;
  message: string;
}

export function walkFiles(tree: SourceTree, dir: string): { files: WalkedFile[]; issues: WalkIssue[] } {
  const files: WalkedFile[] = [];
  const issues: WalkIssue[] = [];
  const stack: string[] = [];
  const visit = (viewDir: string, realDir: string, linked: boolean, relBase: string): void => {
    if (stack.includes(realDir)) {
      issues.push({ path: viewDir, code: "loop", message: `directory cycle through ${realDir}` });
      return;
    }
    stack.push(realDir);
    for (const child of tree.list(realDir)) {
      const name = basename(child.path);
      if (name === ".git") continue;
      const rel = relBase === "" ? name : `${relBase}/${name}`;
      const view = viewDir === "" ? name : `${viewDir}/${name}`;
      if (child.type === "file") {
        files.push({ rel, real: child.path, linked });
      } else if (child.type === "dir") {
        visit(view, child.path, linked, rel);
      } else if (child.type === "symlink") {
        const r = realpath(tree, child.path);
        if (!r.ok) {
          issues.push({ path: view, code: r.code === "missing" ? "dangling-symlink" : `symlink-${r.code}`, message: r.message });
        } else if (r.entry.type === "file") {
          files.push({ rel, real: r.path, linked: true });
        } else if (r.entry.type === "dir") {
          visit(view, r.path, true, rel);
        }
      } else {
        issues.push({ path: view, code: "submodule", message: `submodule ${view} is not followed` });
      }
    }
    stack.pop();
  };
  visit(dir, dir, false, "");
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return { files, issues };
}

export { isWithin, resolveWithin };
