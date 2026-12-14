#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { planTags } from "../src/release-plan.ts";

// This planner writes Git objects only. It never creates refs, pushes, or dispatches workflows.
const [releasePath, ...extra] = process.argv.slice(2);
if (!releasePath || extra.length) throw new Error("Usage: npm run release:plan -- <release-output-dir>");
const root = resolve(releasePath);
const data = JSON.parse(readFileSync(join(root, "release.json"), "utf8")) as { packages: { path: string; tag: string }[] };
if (!Array.isArray(data.packages)) throw new Error("invalid release manifest");
const temp = mkdtempSync(join(tmpdir(), "distro-release-index-"));
const env = { ...process.env, GIT_INDEX_FILE: join(temp, "index"), GIT_AUTHOR_NAME: "agent-distro", GIT_AUTHOR_EMAIL: "release@agent-distro.invalid", GIT_COMMITTER_NAME: "agent-distro", GIT_COMMITTER_EMAIL: "release@agent-distro.invalid", GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
function git(args: string[], input?: string) { return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { env, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim(); }
try {
  const desired: Record<string, string> = Object.create(null);
  for (const pkg of data.packages) {
    if (typeof pkg.path !== "string" || !/^packages\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/[0-9a-f]{40}$/.test(pkg.path) || typeof pkg.tag !== "string") throw new Error("invalid package identity");
    const packageRoot = resolve(root, pkg.path);
    if (!packageRoot.startsWith(root + sep)) throw new Error("invalid package path");
    rmSync(env.GIT_INDEX_FILE, { force: true });
    git(["--work-tree", packageRoot, "add", "-f", "--all"]);
    const tree = git(["write-tree"]);
    const commit = git(["commit-tree", tree], `agent-distro package ${pkg.tag}\n`);
    const ref = `refs/tags/${pkg.tag}`;
    if (desired[ref] && desired[ref] !== commit) throw new Error(`duplicate tag: ${ref}`);
    desired[ref] = commit;
  }
  const existing: Record<string, string> = Object.create(null);
  for (const line of git(["ls-remote", "--refs", "origin", "refs/tags/package/*"]).split("\n").filter(Boolean)) {
    const [oid, ref] = line.split(/\s+/); if (oid && ref) existing[ref] = oid;
  }
  process.stdout.write(`${JSON.stringify({ ok: true, ...planTags(desired, existing) }, null, 2)}\n`);
} finally { rmSync(temp, { recursive: true, force: true }); }
