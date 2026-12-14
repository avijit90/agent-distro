import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readClaudePlugin, type ClaudeInput } from "../src/readers/claude.ts";
import { type Snapshot, load } from "../src/snapshot.ts";
import { MemoryTree } from "../src/tree.ts";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export function tmp(prefix = "distro-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function snapshot(name: string): MemoryTree {
  return load(JSON.parse(readFileSync(join(ROOT, "test/fixtures/snapshots", `${name}.json`), "utf8")) as Snapshot) as MemoryTree;
}

/** Build an in-memory tree from `{ path: body }`; a value `{ link: target }` is a symlink. */
export function memTree(files: Record<string, string | { link: string }>, commit = "1".repeat(40)): MemoryTree {
  const t = new MemoryTree(commit);
  for (const [p, v] of Object.entries(files)) {
    if (typeof v === "string") t.addFile(p, v);
    else t.addSymlink(p, v.link);
  }
  return t;
}

export function skillMd(name: string, description = `${name} description`): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;
}

export function readPlugin(tree: MemoryTree, over: Partial<ClaudeInput> = {}) {
  return readClaudePlugin({ tree, root: "", fallbackName: "fixture", atMarketplaceRoot: false, ...over });
}

export function codes(diags: { code: string; severity: string }[], severity?: string): string[] {
  return diags.filter((d) => !severity || d.severity === severity).map((d) => d.code).sort();
}

// ---- real git repositories -------------------------------------------------------------------

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
};

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export interface Repo {
  dir: string;
  url: string;
  commit(message: string, files?: Record<string, string | { link: string }>): string;
}

/** A throwaway local git repository addressed by file:// URL, so the real fetch path is exercised offline. */
export function makeRepo(files: Record<string, string | { link: string }> = {}): Repo {
  const dir = tmp("distro-repo-");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "config", "tag.gpgsign", "false");
  const repo: Repo = {
    dir,
    url: `file://${dir}`,
    commit(message, more = {}) {
      for (const [p, v] of Object.entries(more)) {
        const full = join(dir, p);
        mkdirSync(dirname(full), { recursive: true });
        if (typeof v === "string") writeFileSync(full, v);
        else {
          if (existsSync(full)) execFileSync("rm", ["-f", full]);
          symlinkSync(v.link, full);
        }
      }
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "--allow-empty", "-m", message);
      return git(dir, "rev-parse", "HEAD");
    },
  };
  if (Object.keys(files).length) repo.commit("initial", files);
  return repo;
}

/** Point the object cache at a fresh directory for the current test file. */
export function isolateCache(): string {
  const d = tmp("distro-cache-");
  process.env.DISTRO_CACHE_DIR = d;
  return d;
}

/** Use an isolated fake executable for OpenCode version-gate fixtures. */
export function withFakeOpenCode<T>(version: string, fn: () => T): T {
  const bin = tmp("distro-fake-opencode-");
  const path = process.env.PATH;
  writeFileSync(join(bin, "opencode"), `#!/bin/sh\nprintf '%s\\n' '${version.replaceAll("'", "")}'\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${path ?? ""}`;
  try { return fn(); } finally { if (path === undefined) delete process.env.PATH; else process.env.PATH = path; rmSync(bin, { recursive: true, force: true }); }
}
