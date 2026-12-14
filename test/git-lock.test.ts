import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { buildCatalog } from "../src/catalog.ts";
import { serializeLock } from "../src/config.ts";
import { GitError, normalizeRepoUrl, openTree, resolveRef } from "../src/git.ts";
import { buildLock, diffLock } from "../src/lock.ts";
import { sourcesFileSchema } from "../src/schemas/sources.ts";
import { lockFileSchema } from "../src/schemas/lock.ts";
import { git, isolateCache, makeRepo, skillMd } from "./helpers.ts";

before(() => {
  isolateCache();
});

describe("repository URLs", () => {
  it("expands owner/repo shorthand to https GitHub and leaves URLs and paths alone", () => {
    assert.equal(normalizeRepoUrl("mattpocock/skills"), "https://github.com/mattpocock/skills.git");
    assert.equal(normalizeRepoUrl("github:avijit90/agent-toolbox"), "https://github.com/avijit90/agent-toolbox.git");
    assert.equal(normalizeRepoUrl("https://example.com/x/y.git"), "https://example.com/x/y.git");
    assert.equal(normalizeRepoUrl("file:///tmp/x"), "file:///tmp/x");
    assert.equal(normalizeRepoUrl("/abs/path/repo"), "/abs/path/repo");
  });
});

describe("ref resolution against a real git remote", () => {
  const repo = makeRepo({ "README.md": "one" });
  const first = git(repo.dir, "rev-parse", "HEAD");
  git(repo.dir, "tag", "light");
  git(repo.dir, "tag", "-a", "v1.0.0", "-m", "release one");
  const second = repo.commit("second", { "README.md": "two" });
  git(repo.dir, "branch", "dev");

  it("resolves an annotated tag to the commit it points at and keeps the tag object id", () => {
    const r = resolveRef(repo.url, "v1.0.0");
    assert.equal(r.commit, first);
    assert.equal(r.refKind, "tag");
    assert.equal(r.tagObject, git(repo.dir, "rev-parse", "v1.0.0"));
    assert.notEqual(r.tagObject, r.commit);
  });
  it("resolves a lightweight tag with no tag object", () => {
    const r = resolveRef(repo.url, "light");
    assert.deepEqual(r, { commit: first, refKind: "tag" });
  });
  it("resolves a branch to its tip", () => {
    assert.deepEqual(resolveRef(repo.url, "main"), { commit: second, refKind: "branch" });
    assert.equal(resolveRef(repo.url, "dev").commit, second);
  });
  it("passes a full commit id through and refuses an abbreviated one", () => {
    assert.deepEqual(resolveRef(repo.url, first), { commit: first, refKind: "commit" });
    assert.throws(() => resolveRef(repo.url, first.slice(0, 10)), (e: unknown) => e instanceof GitError && /abbreviated/.test(e.message));
  });
  it("accepts numeric or hex-looking tags but refuses a nonexistent full commit", () => {
    git(repo.dir, "tag", "20261214");
    git(repo.dir, "tag", "deadbeef");
    assert.equal(resolveRef(repo.url, "20261214").refKind, "tag");
    assert.equal(resolveRef(repo.url, "deadbeef").refKind, "tag");
    assert.throws(() => resolveRef(repo.url, "d".repeat(40)), GitError);
  });
  it("reports a missing ref, and refuses a name that is both a tag and a branch unless fully qualified", () => {
    assert.throws(() => resolveRef(repo.url, "nope"), /not found/);
    git(repo.dir, "branch", "both");
    git(repo.dir, "tag", "both");
    assert.throws(() => resolveRef(repo.url, "both"), /ambiguous/);
    assert.equal(resolveRef(repo.url, "refs/tags/both").refKind, "tag");
    assert.equal(resolveRef(repo.url, "refs/heads/both").refKind, "branch");
  });
  it("reports an unreachable repository as a GitError", () => {
    assert.throws(() => resolveRef("file:///definitely/not/here", "main"), GitError);
  });
});

describe("a locked commit is read from git objects only", () => {
  const repo = makeRepo({
    ".claude-plugin/marketplace.json": JSON.stringify({ name: "m", plugins: [{ name: "p", source: "./plugin" }] }),
    "plugin/.claude-plugin/plugin.json": JSON.stringify({ name: "p", version: "1.0.0" }),
    "plugin/skills/linked": { link: "../../shared/linked" },
    "plugin/skills/escape": { link: "../../../../outside" },
    "shared/linked/SKILL.md": skillMd("linked"),
    "shared/linked/rules/a.md": "a",
  });
  const commit = git(repo.dir, "rev-parse", "HEAD");
  const sources = sourcesFileSchema.parse({ version: 1, sources: [{ id: "fx", repo: repo.url, ref: "main", kind: "claude-marketplace" }] });

  it("sees git symlinks (mode 120000) as links, follows the in-repo one and refuses the one that escapes", () => {
    const tree = openTree(repo.url, commit);
    assert.equal(tree.entry("plugin/skills/linked")?.type, "symlink");
    assert.equal(tree.entry("plugin/skills/linked")?.target, "../../shared/linked");
    const cat = buildCatalog(sources, buildLock(sources));
    const p = cat.sources[0]!.packages[0]!;
    assert.deepEqual(p.components.skills.map((s) => [s.name, s.realPath, s.linked, s.fileCount]), [["linked", "shared/linked", true, 2]]);
    assert.ok(p.diagnostics.some((d) => d.code === "symlink-escapes-root" && d.severity === "error"));
    assert.equal(cat.ok, false, "an escaping link fails the catalog");
  });

  it("never touches a working tree: nothing was checked out and the symlink target outside the repo was not read", () => {
    const tree = openTree(repo.url, commit);
    assert.throws(() => tree.read("plugin/skills/escape"), GitError);
  });

  it("ignores later commits and moved branches: normalizing uses the locked commit", () => {
    const lock = buildLock(sources);
    repo.commit("later", { "shared/linked/rules/b.md": "b" });
    const cat = buildCatalog(sources, lock);
    assert.equal(cat.sources[0]!.commit, commit);
    assert.equal(cat.sources[0]!.packages[0]!.components.skills[0]!.fileCount, 2);
  });

  it("a submodule entry in the tree is reported and not followed", () => {
    const r = makeRepo({ "a.txt": "a" });
    git(r.dir, "update-index", "--add", "--cacheinfo", `160000,${"b".repeat(40)},vendor/lib`);
    git(r.dir, "-c", "user.name=t", "-c", "user.email=t@x", "commit", "-q", "-m", "gitlink");
    const tree = openTree(r.url, git(r.dir, "rev-parse", "HEAD"));
    assert.equal(tree.entry("vendor/lib")?.type, "submodule");
  });
});

describe("stable lock reproduction", () => {
  const repo = makeRepo({ "a": "1" });
  git(repo.dir, "tag", "-a", "v1", "-m", "v1");
  const sources = sourcesFileSchema.parse({
    version: 1,
    sources: [
      { id: "one", repo: repo.url, refs: ["v1", "main"], kind: "claude-plugin" },
      { id: "two", repo: repo.url, ref: git(repo.dir, "rev-parse", "HEAD"), kind: "claude-plugin" },
    ],
  });

  it("resolving the same refs twice yields byte-identical lock text that passes the lock schema", () => {
    const a = serializeLock(buildLock(sources));
    const b = serializeLock(buildLock(sources));
    assert.equal(a, b);
    assert.ok(a.startsWith("# Generated by"));
    assert.ok(lockFileSchema.safeParse(buildLock(sources)).success);
    assert.deepEqual(diffLock(buildLock(sources), buildLock(sources)), []);
  });

  it("entries keep the order of sources.yaml and refs, whatever the order the remote lists them in", () => {
    const lock = buildLock(sources);
    assert.deepEqual(lock.locked.map((e) => `${e.source}@${e.ref.slice(0, 7)}`), ["one@v1", "one@main", `two@${sources.sources[1]!.ref!.slice(0, 7)}`]);
  });

  it("detects a moved tag, a retagged annotated tag at the same commit, a new branch tip and a removed ref", () => {
    const before = buildLock(sources);
    const head = git(repo.dir, "rev-parse", "HEAD");
    // 1. annotated tag recreated on the same commit: only the tag object changes
    git(repo.dir, "tag", "-f", "-a", "v1", "-m", "again", head);
    const d1 = diffLock(before, buildLock(sources));
    assert.deepEqual(d1.map((d) => [d.kind, d.ref]), [["changed", "v1"]]);
    // 2. moved tag and branch
    repo.commit("next", { a: "2" });
    git(repo.dir, "tag", "-f", "-a", "v1", "-m", "moved");
    const moved = diffLock(before, buildLock(sources));
    assert.deepEqual(moved.map((d) => d.ref).sort(), ["main", "v1"]);
    // 3. a ref disappears: resolution fails loudly rather than dropping the entry
    git(repo.dir, "tag", "-d", "v1");
    assert.throws(() => buildLock(sources), /not found/);
  });

  it("lock diff reports missing, stale and changed entries", () => {
    const e = (ref: string, commit: string) => ({ source: "s", repo: "r", ref, refKind: "tag" as const, commit });
    const full = { version: 1 as const, locked: [e("a", "1".repeat(40)), e("b", "2".repeat(40)), e("c", "3".repeat(40))] };
    const partial = { version: 1 as const, locked: full.locked.slice(1) };
    assert.deepEqual(diffLock(partial, full).map((d) => d.kind), ["missing"]);
    assert.deepEqual(diffLock(full, partial).map((d) => d.kind), ["extra"]);
    assert.deepEqual(diffLock(undefined, full).map((d) => d.kind), ["missing", "missing", "missing"]);
    const changed = { version: 1 as const, locked: [e("a", "9".repeat(40)), ...full.locked.slice(1)] };
    assert.deepEqual(diffLock(full, changed).map((d) => [d.kind, d.ref]), [["changed", "a"]]);
  });
});
