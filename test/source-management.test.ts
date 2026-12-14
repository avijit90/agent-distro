import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { addSource, bumpSource, outdatedSource } from "../src/source-management.ts";
import { loadLock, loadSources, writeLock } from "../src/config.ts";
import { buildLock } from "../src/lock.ts";
import { git, isolateCache, makeRepo, tmp } from "./helpers.ts";

isolateCache();

describe("source management", () => {
  it("compares a locked fork with its upstream and updates only the selected pin", () => {
    const upstream = makeRepo({ "file": "initial" });
    const base = git(upstream.dir, "rev-parse", "HEAD");
    const forkDir = tmp("distro-fork-");
    git(forkDir, "clone", "-q", upstream.url, ".");
    git(forkDir, "config", "user.name", "test");
    git(forkDir, "config", "user.email", "test@example.com");
    writeFileSync(join(forkDir, "fork"), "override");
    git(forkDir, "add", "fork"); git(forkDir, "commit", "-q", "-m", "override");
    const fork = git(forkDir, "rev-parse", "HEAD");
    upstream.commit("upstream update", { "new": "upstream" });
    const dir = tmp("distro-sources-");
    writeFileSync(join(dir, "sources.yaml"), "# keep this comment\nversion: 1\nsources: []\n");
    addSource(dir, { id: "fork", repo: forkDir, ref: "main", kind: "claude-plugin", upstream: { repo: upstream.url, ref: "main" } });
    const result = outdatedSource(dir, "fork");
    assert.deepEqual([result.locked, result.ahead, result.behind, result.commonAncestor], [fork, 1, 1, true]);
    assert.notEqual(base, fork);
    assert.match(readFileSync(join(dir, "sources.yaml"), "utf8"), /# keep this comment/);
    git(forkDir, "tag", "v1");
    bumpSource(dir, "fork", "v1");
    assert.equal(loadLock(dir)!.locked[0]!.commit, fork);
    writeFileSync(join(forkDir, "fork"), "changed"); git(forkDir, "add", "fork"); git(forkDir, "commit", "-q", "-m", "change"); git(forkDir, "tag", "-f", "v1");
    const before = readFileSync(join(dir, "sources.lock"), "utf8");
    assert.throws(() => bumpSource(dir, "fork", "v1"), /allow-moved-tags/);
    assert.equal(readFileSync(join(dir, "sources.lock"), "utf8"), before);
    bumpSource(dir, "fork", "v1", true);
    assert.notEqual(loadLock(dir)!.locked[0]!.commit, fork);
  });
});

it("recovers a partially written pair and refuses to overwrite independent edits", async () => {
  const { recoverSource } = await import("../src/source-management.ts");
  const { loadSources } = await import("../src/config.ts");
  const dir = tmp("distro-recovery-");
  const before = { sources: "version: 1\nsources: []\n", lock: null };
  const after = { sources: "version: 1\nsources: [broken]\n", lock: "new lock" };
  writeFileSync(join(dir, "sources.yaml"), after.sources);
  writeFileSync(join(dir, ".distro-source-recovery.json"), JSON.stringify({ before, after }));
  assert.throws(() => loadSources(dir), /source recover/);
  writeFileSync(join(dir, "sources.yaml"), "user edit");
  assert.throws(() => recoverSource(dir), /changed since/);
  writeFileSync(join(dir, "sources.yaml"), after.sources);
  recoverSource(dir);
  assert.equal(readFileSync(join(dir, "sources.yaml"), "utf8"), before.sources);
  assert.equal(loadSources(dir).sources.length, 0);
});

it("promotes a secondary ref without leaving duplicate refs or stale lock entries", () => {
  const repo = makeRepo({ file: "base" });
  git(repo.dir, "tag", "v1");
  repo.commit("second", { file: "second" });
  git(repo.dir, "tag", "v2");
  const dir = tmp("distro-promote-");
  writeFileSync(join(dir, "sources.yaml"), `version: 1\nsources:\n  - id: demo\n    repo: ${repo.url}\n    kind: claude-plugin\n    refs: [v1, v2]\n`);
  writeLock(dir, buildLock(loadSources(dir)));
  bumpSource(dir, "demo", "v2");
  assert.deepEqual(loadSources(dir).sources[0]!.refs, ["v2"]);
  assert.deepEqual(loadLock(dir)!.locked.map((e) => e.ref), ["v2"]);
});
