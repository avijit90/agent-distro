import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

it("refuses concurrent source edits during Git resolution and preserves file modes", () => {
  const repo = makeRepo({ file: "base" });
  const dir = tmp("distro-concurrent-");
  const file = join(dir, "sources.yaml");
  writeFileSync(file, "version: 1\nsources: []\n", { mode: 0o640 });
  const bin = tmp("distro-git-wrapper-");
  const realGit = process.env.PATH!.split(":").map((p) => join(p, "git")).find((p) => { try { return lstatSync(p).isFile(); } catch { return false; } })!;
  writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '# concurrent edit\\n' >> "$DISTRO_TEST_EDIT"\nexec "$DISTRO_TEST_GIT" "$@"\n`, { mode: 0o755 });
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `import {addSource} from "./src/source-management.ts"; addSource(process.env.TEST_DIR, {id:"one",repo:process.env.TEST_REPO,ref:"main",kind:"claude-plugin"});`], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, DISTRO_TEST_EDIT: file, DISTRO_TEST_GIT: realGit, TEST_DIR: dir, TEST_REPO: repo.url } });
  assert.notEqual(child.status, 0);
  assert.match(child.stderr, /changed concurrently/);
  assert.match(readFileSync(file, "utf8"), /# concurrent edit/);
  assert.equal(lstatSync(file).mode & 0o777, 0o640);
});

it("versions a fork explicitly and requires a new revision for changed commits", async () => {
  const { buildFromDir } = await import("../src/catalog.ts");
  const repo = makeRepo({ ".claude-plugin/plugin.json": JSON.stringify({ name: "demo", version: "1.3.2" }) });
  const dir = tmp("distro-fork-version-");
  writeFileSync(join(dir, "sources.yaml"), "version: 1\nsources: []\n");
  addSource(dir, { id: "my-fork", repo: repo.url, kind: "claude-plugin", ref: "main", upstream: { repo: repo.url, ref: "main" }, fork: { upstreamVersion: "1.3.2", revision: 1 } });
  let result = buildFromDir(dir).sources[0]!;
  assert.equal(result.packages[0]!.version, "1.3.2");
  assert.equal(result.packages[0]!.builtVersion, "1.3.2+my-fork.1");
  repo.commit("override", { extra: "fork" });
  assert.throws(() => bumpSource(dir, "my-fork", "main"), /fork-revision/);
  bumpSource(dir, "my-fork", "main", false, 2);
  result = buildFromDir(dir).sources[0]!;
  assert.equal(result.packages[0]!.builtVersion, "1.3.2+my-fork.2");
  assert.equal(result.fork!.revision, 2);
});


it("refuses recovery while a source operation owns the lock", async () => {
  const { recoverSource } = await import("../src/source-management.ts");
  const dir = tmp("distro-recovery-lock-");
  mkdirSync(join(dir, ".distro-source-operation.lock"));
  writeFileSync(join(dir, ".distro-source-recovery.json"), "{}");
  assert.throws(() => recoverSource(dir), /operation lock exists/);
  assert.equal(readFileSync(join(dir, ".distro-source-recovery.json"), "utf8"), "{}");
});

it("rejects fork IDs that cannot form semver build identifiers", async () => {
  const { sourceSchema } = await import("../src/schemas/sources.ts");
  const base = { repo: "/tmp/repo", ref: "main", kind: "claude-plugin", upstream: { repo: "/tmp/upstream" }, fork: { upstreamVersion: "1.3.2", revision: 1 } };
  for (const id of ["bad_id", "bad..id", "bad."]) assert.equal(sourceSchema.safeParse({ ...base, id }).success, false, id);
  assert.equal(sourceSchema.safeParse({ ...base, id: "good.fork-1" }).success, true);
});

it("validates fork upstream prereleases as semantic versions", async () => {
  const { sourceSchema } = await import("../src/schemas/sources.ts");
  const base = { id: "fork", repo: "/tmp/repo", ref: "main", kind: "claude-plugin", upstream: { repo: "/tmp/upstream" } };
  for (const upstreamVersion of ["1.2.3-..", "1.2.3-01", "1.2.3-a..b", "1.2.3-", "01.2.3"]) assert.equal(sourceSchema.safeParse({ ...base, fork: { upstreamVersion, revision: 1 } }).success, false, upstreamVersion);
  for (const upstreamVersion of ["1.2.3", "1.2.3-rc.1", "1.2.3-0", "1.2.3-01a"]) assert.equal(sourceSchema.safeParse({ ...base, fork: { upstreamVersion, revision: 1 } }).success, true, upstreamVersion);
});
