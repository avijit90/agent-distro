#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { planTags } from "../src/release-plan.ts";

// This planner writes Git objects only. It never creates refs, pushes, or dispatches workflows.
const [releasePath, ...extra] = process.argv.slice(2);
const execute = extra.length === 1 && extra[0] === "--execute";
if (!releasePath || (extra.length && !execute)) throw new Error("Usage: npm run release:plan -- <release-output-dir> [--execute]");
if (execute && process.env.DISTRO_RELEASE_PUBLISH !== "1") throw new Error("publication requires DISTRO_RELEASE_PUBLISH=1");
const root = resolve(releasePath);
const data = JSON.parse(readFileSync(join(root, "release.json"), "utf8")) as { packages: { path: string; tag: string; targets: Record<string, { available: boolean; path?: string }> }[] };
if (!Array.isArray(data.packages)) throw new Error("invalid release manifest");
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))), GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "agent-distro", GIT_AUTHOR_EMAIL: "release@agent-distro.invalid", GIT_COMMITTER_NAME: "agent-distro", GIT_COMMITTER_EMAIL: "release@agent-distro.invalid", GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
function git(args: string[], input?: string | Buffer) { return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { env, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim(); }
// Raw blob and tree plumbing bypasses attributes, clean filters, autocrlf and index settings.
function treeAt(dir: string): string {
  const entries: Buffer[] = [];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name), stat = lstatSync(path);
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw new Error(`invalid release file: ${path}`);
    const type = stat.isDirectory() ? "tree" : "blob";
    const oid = stat.isDirectory() ? treeAt(path) : git(["hash-object", "-w", "--stdin"], readFileSync(path));
    const mode = stat.isDirectory() ? "040000" : stat.mode & 0o111 ? "100755" : "100644";
    entries.push(Buffer.from(`${mode} ${type} ${oid}\t${name}\0`));
  }
  return git(["mktree", "-z"], Buffer.concat(entries));
}
{
  const desired: Record<string, string> = Object.create(null);
  for (const pkg of data.packages) {
    if (typeof pkg.path !== "string" || !/^packages\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/[0-9a-f]{40}$/.test(pkg.path) || typeof pkg.tag !== "string") throw new Error("invalid package identity");
    if (!pkg.targets || typeof pkg.targets !== "object") throw new Error("missing targets");
    for (const target of ["claude-code", "codex", "opencode", "pi"]) {
      const info = pkg.targets[target];
      if (!info?.available) continue;
      if (info.path !== target) throw new Error("invalid target path");
      const packageRoot = resolve(root, pkg.path, target);
      if (!packageRoot.startsWith(root + sep)) throw new Error("invalid package path");
      const tree = treeAt(packageRoot);
      const tag = `${pkg.tag}/${target}/${tree}`;
      const commit = git(["commit-tree", tree], `agent-distro package ${tag}\n`);
      const ref = `refs/tags/${tag}`;
      if (desired[ref] && desired[ref] !== commit) throw new Error(`duplicate tag: ${ref}`);
      desired[ref] = commit;
    }
  }
  const existing: Record<string, string> = Object.create(null);
  for (const line of git(["ls-remote", "--refs", "origin", "refs/tags/package/*"]).split("\n").filter(Boolean)) {
    const [oid, ref] = line.split(/\s+/); if (oid && ref) existing[ref] = oid;
  }
  const tags = planTags(desired, existing);
  const branchRef = "refs/heads/releases";
  const remoteBranch = git(["ls-remote", "--refs", "origin", branchRef]).split(/\s+/)[0] || "";
  if (remoteBranch && !/^[0-9a-f]{40}$/.test(remoteBranch)) throw new Error("invalid remote release branch");
  if (remoteBranch) git(["fetch", "--no-tags", "origin", remoteBranch]);
  const tree = treeAt(root);
  const previousTree = remoteBranch ? git(["rev-parse", `${remoteBranch}^{tree}`]) : "";
  const branchCommit = tree === previousTree ? remoteBranch : git(["commit-tree", tree, ...(remoteBranch ? ["-p", remoteBranch] : [])], "agent-distro generated release tree\n");
  const branchChanged = branchCommit !== remoteBranch;
  // A single atomic push prevents a partial branch/tag publication. The lease
  // refuses a concurrent branch update; immutable tag creation is non-forced.
  if (execute && (branchChanged || tags.create.length)) {
    const refspecs = [...(branchChanged ? [`${branchCommit}:${branchRef}`] : []), ...tags.create.map(({ ref, commit }) => `${commit}:${ref}`)];
    git(["push", "--atomic", ...(branchChanged ? [`--force-with-lease=${branchRef}:${remoteBranch}`] : []), "origin", ...refspecs]);
  }
  process.stdout.write(`${JSON.stringify({ ok: true, mode: execute ? "published" : "preview", branch: { ref: branchRef, previous: remoteBranch || null, commit: branchCommit, changed: branchChanged }, ...tags }, null, 2)}\n`);
}
