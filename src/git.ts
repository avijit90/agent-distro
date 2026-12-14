import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join as pjoin, resolve as presolve } from "node:path";
import { dirname } from "./paths.ts";
import { repository } from "./schemas/common.ts";
import type { EntryType, SourceTree, TreeEntry } from "./tree.ts";

const GIT_ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_(DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/.test(key))),
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_OPTIONAL_LOCKS: "0",
  LC_ALL: "C",
};

function git(args: string[], opts: { cwd?: string; input?: Buffer | string; maxBuffer?: number } = {}): Buffer {
  return execFileSync("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd: opts.cwd,
    env: GIT_ENV,
    input: opts.input,
    maxBuffer: opts.maxBuffer ?? 512 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

export class GitError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "GitError";
  }
}

function run(args: string[], opts?: Parameters<typeof git>[1]): string {
  try {
    return git(args, opts).toString("utf8");
  } catch (err) {
    const e = err as { stderr?: Buffer; message: string };
    throw new GitError(`git ${args.join(" ")} failed: ${(e.stderr?.toString() || e.message).trim()}`, { cause: err });
  }
}

/** `owner/repo` shorthand and `github:owner/repo` become https GitHub URLs; everything else passes through. */
export function normalizeRepoUrl(repo: string): string {
  if (!repository.safeParse(repo).success) throw new GitError("invalid repository location; use a credential helper for authentication");
  const short = repo.replace(/^github:/, "");
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(short) && !short.startsWith(".")) {
    return `https://github.com/${short.replace(/\.git$/, "")}.git`;
  }
  return repo;
}

export function cacheDir(): string {
  return presolve(process.env.DISTRO_CACHE_DIR ?? pjoin(homedir(), ".cache", "agent-distro"));
}

function repoCachePath(url: string): string {
  const key = createHash("sha256").update(url).digest("hex").slice(0, 16);
  return pjoin(cacheDir(), "repos", `${key}.git`);
}

export type RefKind = "tag" | "branch" | "commit";
export interface ResolvedRef {
  commit: string;
  refKind: RefKind;
  /** object id of an annotated tag, so a retagged release is detected even if it points at the same commit */
  tagObject?: string;
}

const FULL_SHA = /^[0-9a-f]{40}$/;

/** Resolve a named ref against the remote; full commit ids are fetched to verify they exist. */
export function resolveRef(repo: string, ref: string): ResolvedRef {
  if (FULL_SHA.test(ref)) {
    ensureCommit(repo, ref);
    return { commit: ref, refKind: "commit" };
  }
  const url = normalizeRepoUrl(repo);
  const base = ref.startsWith("refs/") ? [ref] : [`refs/tags/${ref}`, `refs/heads/${ref}`];
  const out = run(["ls-remote", "--", url, ...base, ...base.map((b) => `${b}^{}`)]);
  const rows = new Map<string, string>();
  for (const line of out.split("\n")) {
    const m = /^([0-9a-f]{40})\t(.+)$/.exec(line.trim());
    if (m) rows.set(m[2] as string, m[1] as string);
  }
  const tagRef = ref.startsWith("refs/tags/") ? ref : `refs/tags/${ref}`;
  const headRef = ref.startsWith("refs/heads/") ? ref : `refs/heads/${ref}`;
  const tagId = rows.get(tagRef);
  const headId = rows.get(headRef);
  if (tagId && headId && !ref.startsWith("refs/")) {
    throw new GitError(`ref "${ref}" is ambiguous in ${repo}: it is both a tag and a branch; use refs/tags/${ref} or refs/heads/${ref}`);
  }
  if (tagId) {
    const peel = rows.get(`${tagRef}^{}`);
    return peel ? { commit: peel, refKind: "tag", tagObject: tagId } : { commit: tagId, refKind: "tag" };
  }
  if (headId) return { commit: headId, refKind: "branch" };
  if (/^[0-9a-f]{7,39}$/i.test(ref)) throw new GitError(`ref "${ref}" is not a branch or tag and looks like an abbreviated commit id; use the full 40-character id`);
  throw new GitError(`ref "${ref}" not found in ${repo}`);
}

/** Make `commit` available in the local object cache and return the cache path. */
export function ensureCommit(repo: string, commit: string): string {
  const url = normalizeRepoUrl(repo);
  const path = repoCachePath(url);
  if (!existsSync(path)) {
    mkdirSync(dirname(path) || ".", { recursive: true });
    mkdirSync(path, { recursive: true });
    run(["init", "--bare", "--quiet", path]);
  }
  const has = (): boolean => {
    try {
      git(["cat-file", "-e", `${commit}^{commit}`], { cwd: path });
      return true;
    } catch {
      return false;
    }
  };
  if (has()) return path;
  try {
    run(["fetch", "--quiet", "--no-tags", "--depth", "1", "--", url, commit], { cwd: path });
  } catch {
    // some servers refuse to serve an unadvertised object id; fall back to every head and tag
    run(["fetch", "--quiet", "--force", "--", url, "+refs/heads/*:refs/cache/heads/*", "+refs/tags/*:refs/cache/tags/*"], { cwd: path });
  }
  if (!has()) throw new GitError(`commit ${commit} is not reachable from any branch or tag of ${repo}`);
  return path;
}

const MODE_TYPE: Record<string, EntryType> = { "100644": "file", "100755": "file", "120000": "symlink", "160000": "submodule", "040000": "dir" };

/** A commit of a bare repository, read through `git ls-tree` and `git cat-file` only. */
export class GitTree implements SourceTree {
  readonly commit: string;
  private readonly gitDir: string;
  private readonly map = new Map<string, TreeEntry>();
  private readonly children = new Map<string, TreeEntry[]>();
  private readonly cache = new Map<string, Buffer>();

  constructor(gitDir: string, commit: string) {
    this.gitDir = gitDir;
    this.commit = commit;
    const raw = git(["ls-tree", "-r", "-t", "-z", "--long", "--full-tree", commit], { cwd: gitDir }).toString("utf8");
    const symlinkIds: TreeEntry[] = [];
    for (const rec of raw.split("\0")) {
      if (!rec) continue;
      const tab = rec.indexOf("\t");
      const [mode, , oid, size] = rec.slice(0, tab).split(/\s+/) as [string, string, string, string];
      const path = rec.slice(tab + 1);
      const type = MODE_TYPE[mode];
      if (!type) continue;
      const e: TreeEntry = { path, type, mode, oid, size: size === "-" ? undefined : Number(size) };
      this.map.set(path, e);
      if (type === "symlink") symlinkIds.push(e);
      const parent = dirname(path);
      let kids = this.children.get(parent);
      if (!kids) this.children.set(parent, (kids = []));
      kids.push(e);
    }
    for (const kids of this.children.values()) kids.sort((a, b) => (a.path < b.path ? -1 : 1));
    for (const e of symlinkIds) e.target = this.readOid(e.oid as string).toString("utf8");
  }

  private readOid(oid: string): Buffer {
    return git(["cat-file", "blob", oid], { cwd: this.gitDir });
  }

  entry(path: string): TreeEntry | undefined {
    if (path === "") return { path: "", type: "dir", mode: "040000" };
    return this.map.get(path);
  }

  list(dir: string): TreeEntry[] {
    return this.children.get(dir) ?? [];
  }

  read(path: string): Buffer {
    const e = this.map.get(path);
    if (!e || e.type !== "file" || !e.oid) throw new GitError(`${path} is not a file at ${this.commit}`);
    return this.cache.get(e.oid) ?? this.readOid(e.oid);
  }

  /** Load many blobs with one `git cat-file --batch` process. */
  prefetch(paths: string[]): void {
    const oids = [...new Set(paths.map((p) => this.map.get(p)).filter((e) => e?.type === "file" && e.oid && !this.cache.has(e.oid)).map((e) => (e as TreeEntry).oid as string))];
    if (oids.length === 0) return;
    const out = git(["cat-file", "--batch"], { cwd: this.gitDir, input: oids.join("\n") + "\n" });
    let pos = 0;
    for (const oid of oids) {
      const nl = out.indexOf(0x0a, pos);
      const [, type, size] = out.subarray(pos, nl).toString("utf8").split(" ") as [string, string, string];
      if (type !== "blob") throw new GitError(`unexpected object ${oid} (${type})`);
      const n = Number(size);
      this.cache.set(oid, out.subarray(nl + 1, nl + 1 + n));
      pos = nl + 1 + n + 1;
    }
  }

  entries(): TreeEntry[] {
    return [...this.map.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
  }
}

export function openTree(repo: string, commit: string): GitTree {
  return new GitTree(ensureCommit(repo, commit), commit);
}

/** Compare the locked fork commit with an upstream commit using full histories in a disposable bare repo. */
export function compareCommits(forkRepo: string, forkCommit: string, upstreamRepo: string, upstreamCommit: string): { ahead: number; behind: number; commonAncestor: boolean } {
  if (!FULL_SHA.test(forkCommit) || !FULL_SHA.test(upstreamCommit)) throw new GitError("comparison requires full commit ids");
  const path = mkdtempSync(pjoin(tmpdir(), "distro-compare-"));
  try {
    run(["init", "--bare", "--quiet", path]);
    const fetchCommit = (repo: string, commit: string, namespace: string): void => {
      const url = normalizeRepoUrl(repo);
      try { run(["fetch", "--quiet", "--no-tags", "--", url, commit], { cwd: path }); }
      catch {
        // Some hosts do not serve object IDs directly; advertised heads and tags
        // can still provide the complete history containing the locked commit.
        run(["fetch", "--quiet", "--no-tags", "--", url, `+refs/heads/*:refs/cache/${namespace}/heads/*`, `+refs/tags/*:refs/cache/${namespace}/tags/*`], { cwd: path });
      }
      run(["cat-file", "-e", `${commit}^{commit}`], { cwd: path });
    };
    fetchCommit(forkRepo, forkCommit, "fork");
    fetchCommit(upstreamRepo, upstreamCommit, "upstream");
    let commonAncestor = true;
    try { git(["merge-base", forkCommit, upstreamCommit], { cwd: path }); } catch { commonAncestor = false; }
    const [ahead, behind] = run(["rev-list", "--left-right", "--count", `${forkCommit}...${upstreamCommit}`], { cwd: path }).trim().split(/\s+/).map(Number);
    return { ahead: ahead!, behind: behind!, commonAncestor };
  } finally { rmSync(path, { recursive: true, force: true }); }
}
