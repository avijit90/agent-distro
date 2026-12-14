import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildCatalog } from "../src/catalog.ts";
import { loadLock, loadSources, serializeLock } from "../src/config.ts";
import { extraKindsIn, serializeExtra, toExtraFile, validateExtras, validateKinds } from "../src/kinds.ts";
import { TARGETS } from "../src/schemas/common.ts";
import { ROOT, snapshot } from "./helpers.ts";
import { refsOf } from "../src/schemas/sources.ts";

const SNAPSHOT_BY_COMMIT: Record<string, string> = {
  d1478fcb140db0b93c0c8df17bcfd311844749d0: "mattpocock-skills-v1.3.2",
  "24fe0ef7737efae15c87225755e9f6f5965e4888": "mattpocock-skills-v1.3.1",
  "984a2c023c9fb42bb6ea40c70a652284a109dc05": "mattpocock-skills-v1.3.0",
  "6acc160e4e0cd062dbbbd7a1b26ae92855edf07e": "mattpocock-skills-v1.2.3",
  "9e2a81dffabde655f5b69aca3c649e9bfe8e2306": "agent-toolbox-9e2a81d",
  "2c82ae1fee2f99e364e6c97964f1746173b453db": "agent-toolbox-2c82ae1",
};

describe("the committed catalog configuration", () => {
  const sources = loadSources(ROOT);
  const lock = loadLock(ROOT)!;

  it("lists mattpocock/skills (all four tags) and agent-toolbox, and the lock has a commit for each ref", () => {
    assert.deepEqual(sources.sources.map((s) => s.id), ["mattpocock-skills", "agent-toolbox"]);
    assert.ok(lock, "sources.lock exists");
    for (const s of sources.sources) {
      for (const ref of refsOf(s)) assert.ok(lock.locked.some((l) => l.source === s.id && l.ref === ref && /^[0-9a-f]{40}$/.test(l.commit)), `${s.id}@${ref}`);
    }
    assert.equal(lock.locked.length, 5);
    for (const l of lock.locked) assert.ok(SNAPSHOT_BY_COMMIT[l.commit], `${l.source}@${l.ref} has a recorded snapshot`);
  });

  it("sources.lock is in canonical form (what `distro lock` would write)", () => {
    assert.equal(readFileSync(join(ROOT, "sources.lock"), "utf8"), serializeLock(lock));
  });

  it("the toolbox is pinned to a commit, so the lock cannot drift while its manifests stay versionless", () => {
    const tb = lock.locked.find((l) => l.source === "agent-toolbox")!;
    assert.equal(tb.refKind, "commit");
    assert.equal(tb.ref, tb.commit);
  });
});

describe("kinds/ registry and extras/ match the locked sources", () => {
  const sources = loadSources(ROOT);
  const lock = loadLock(ROOT)!;
  const catalog = buildCatalog(sources, lock, { trees: (_repo, commit) => snapshot(SNAPSHOT_BY_COMMIT[commit]!) });

  it("every extra kind found has a registry file with a valid placement for each of the six targets", () => {
    const found = [...extraKindsIn(catalog).keys()];
    assert.deepEqual(found, ["command"]);
    const { kinds, issues } = validateKinds(ROOT, found);
    assert.deepEqual(issues, []);
    for (const k of kinds) assert.deepEqual(Object.keys(k.placements).sort(), [...TARGETS].sort());
  });

  it("no registry file exists for a kind that does not occur (no commands core type, no workflow extras)", () => {
    assert.ok(!existsSync(join(ROOT, "kinds/workflow.yaml")));
    assert.ok(!existsSync(join(ROOT, "kinds/skill.yaml")));
  });

  it("extras/ holds exactly the extras the locked sources produce, byte for byte", () => {
    const expected = toExtraFile(catalog);
    assert.equal(expected.length, 3);
    for (const { path, data } of expected) assert.equal(readFileSync(join(ROOT, path), "utf8"), serializeExtra(data), path);
    const { extras, issues } = validateExtras(ROOT);
    assert.deepEqual(issues, []);
    assert.equal(extras.length, expected.length);
  });

  it("all extras are commands from workspace-kit; workflows are not among them", () => {
    assert.deepEqual(catalog.sources.flatMap((s) => s.packages.flatMap((p) => p.extras.map((e) => `${p.name}:${e.kind}:${e.name}`))), [
      "workspace-kit:command:workspace-creator", "workspace-kit:command:workspace-explorer", "workspace-kit:command:workspace-maintainer",
    ]);
  });
});
