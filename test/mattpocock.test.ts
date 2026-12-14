import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildCatalog } from "../src/catalog.ts";
import { buildLock } from "../src/lock.ts";
import { codes, isolateCache, snapshot } from "./helpers.ts";
import { sourcesFileSchema } from "../src/schemas/sources.ts";
import { catalogSchema } from "../src/schemas/catalog.ts";
import { openTree } from "../src/git.ts";
import { type Snapshot, record } from "../src/snapshot.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./helpers.ts";
import { parse } from "yaml";

/** The release tags in scope, with the commit each tag resolves to (checked against GitHub when DISTRO_LIVE=1). */
const TAGS = [
  { tag: "v1.2.3", commit: "6acc160e4e0cd062dbbbd7a1b26ae92855edf07e", skills: 25 },
  { tag: "v1.3.0", commit: "984a2c023c9fb42bb6ea40c70a652284a109dc05", skills: 27 },
  { tag: "v1.3.1", commit: "24fe0ef7737efae15c87225755e9f6f5965e4888", skills: 27 },
  { tag: "v1.3.2", commit: "d1478fcb140db0b93c0c8df17bcfd311844749d0", skills: 27 },
] as const;

const V123 = [
  "engineering/ask-matt", "engineering/diagnosing-bugs", "engineering/grill-with-docs", "engineering/triage",
  "engineering/improve-codebase-architecture", "engineering/setup-matt-pocock-skills", "engineering/tdd", "engineering/to-spec",
  "engineering/to-tickets", "engineering/wayfinder", "engineering/implement", "engineering/prototype", "engineering/research",
  "engineering/domain-modeling", "engineering/codebase-design", "engineering/code-review", "engineering/resolving-merge-conflicts",
  "engineering/wizard", "productivity/grill-me", "productivity/grilling", "productivity/handoff", "productivity/teach",
  "productivity/to-questionnaire", "productivity/wait-what", "productivity/writing-for-agents",
];
const V132 = V123.filter((s) => s !== "engineering/resolving-merge-conflicts")
  .flatMap((s) => (s === "engineering/implement" ? [s, "engineering/implement-spec"] : [s]))
  .flatMap((s) => (s === "engineering/code-review" ? [s, "engineering/pr", "engineering/retro"] : [s]));

const sourcesDoc = sourcesFileSchema.parse(parse(readFileSync(join(ROOT, "sources.yaml"), "utf8")));
const source = sourcesDoc.sources.find((s) => s.id === "mattpocock-skills")!;

function catalogFor(tag: string, commit: string) {
  const lock = { version: 1 as const, locked: [{ source: source.id, repo: source.repo, ref: tag, refKind: "tag" as const, commit, tagObject: undefined }] };
  const one = { ...source, ref: tag, refs: undefined };
  delete (one as { refs?: unknown }).refs;
  return buildCatalog({ version: 1, sources: [one] }, lock, { trees: () => snapshot(`mattpocock-skills-${tag}`) });
}

describe("mattpocock/skills, every tag v1.2.3 to v1.3.2", () => {
  it("sources.yaml lists exactly these tags for the source", () => {
    assert.deepEqual([...(source.refs ?? [])].sort(), TAGS.map((t) => t.tag).sort());
  });

  for (const { tag, commit, skills } of TAGS) {
    it(`${tag}: reports the upstream version, the commit-derived build version and ${skills} skills`, () => {
      const cat = catalogFor(tag, commit);
      assert.equal(cat.ok, true, JSON.stringify(cat.sources[0]?.diagnostics));
      catalogSchema.parse(cat);
      const [src] = cat.sources;
      assert.equal(src?.commit, commit);
      assert.equal(src?.packages.length, 1);
      const p = src!.packages[0]!;
      assert.equal(p.name, "mattpocock-skills");
      assert.equal(p.version, tag.slice(1), "upstream version comes from plugin.json");
      assert.equal(p.versionSource, "manifest");
      assert.equal(p.builtVersion, `${tag.slice(1)}+g${commit.slice(0, 7)}`);
      assert.equal(p.components.skills.length, skills);
      assert.equal(p.passthrough?.target, "claude-code");
    });

    it(`${tag}: every skill listed in plugin.json's custom paths is present, with its description, and nothing else is added`, () => {
      const snap = snapshot(`mattpocock-skills-${tag}`);
      const declared: string[] = JSON.parse(snap.read(".claude-plugin/plugin.json").toString()).skills;
      const p = catalogFor(tag, commit).sources[0]!.packages[0]!;
      assert.deepEqual(
        p.components.skills.map((s) => s.path).sort(),
        declared.map((d) => d.replace(/^\.\//, "")).sort(),
      );
      for (const s of p.components.skills) {
        assert.equal(s.entry, `${s.path}/SKILL.md`);
        assert.ok(s.description && s.description.length > 10, `${s.path} has a description`);
        assert.equal(s.linked, false);
        assert.ok(s.fileCount >= 1);
      }
      assert.equal(new Set(p.components.skills.map((s) => s.name)).size, p.components.skills.length, "names are unique");
    });

    it(`${tag}: normalizes to skills only: no agents, hooks, MCP, output styles, extras or commands`, () => {
      const p = catalogFor(tag, commit).sources[0]!.packages[0]!;
      assert.equal(p.components.agents.length + p.components.hooks.length + p.components.mcp.length + p.components.outputStyles.length + p.components.rules.length, 0);
      assert.deepEqual(p.extras, []);
      assert.deepEqual(p.preserved, []);
    });
  }

  it("v1.2.3 lists 25 skills and v1.3.2 lists the 27 skills of the spike, by path", () => {
    const first = catalogFor("v1.2.3", TAGS[0].commit).sources[0]!.packages[0]!;
    const last = catalogFor("v1.3.2", TAGS[3].commit).sources[0]!.packages[0]!;
    assert.deepEqual(first.components.skills.map((s) => s.path).sort(), V123.map((s) => `skills/${s}`).sort());
    assert.deepEqual(last.components.skills.map((s) => s.path).sort(), V132.map((s) => `skills/${s}`).sort());
    assert.equal(V132.length, 27);
  });

  it("v1.3.0 added implement-spec, pr and retro and dropped resolving-merge-conflicts; v1.3.1 and v1.3.2 kept the list", () => {
    const names = (t: (typeof TAGS)[number]) => new Set(catalogFor(t.tag, t.commit).sources[0]!.packages[0]!.components.skills.map((s) => s.name));
    const [a, b, c, d] = TAGS.map(names) as [Set<string>, Set<string>, Set<string>, Set<string>];
    assert.deepEqual([...b].filter((n) => !a.has(n)).sort(), ["implement-spec", "pr", "retro"]);
    assert.deepEqual([...a].filter((n) => !b.has(n)), ["resolving-merge-conflicts"]);
    assert.deepEqual([...b].sort(), [...c].sort());
    assert.deepEqual([...c].sort(), [...d].sort());
  });

  it("skills that upstream left out of plugin.json (misc, in-progress) are not loaded, and say so", () => {
    const p = catalogFor("v1.3.2", TAGS[3].commit).sources[0]!.packages[0]!;
    assert.ok(!p.components.skills.some((s) => s.path.startsWith("skills/misc") || s.path.startsWith("skills/in-progress")));
    const note = p.diagnostics.find((d) => d.code === "undeclared-skills");
    assert.ok(note && /skills\/misc\/setup-pre-commit/.test(note.message) && note.severity === "info");
  });

  it("skills/deprecated holds only a README at every tag and never causes a failure", () => {
    for (const t of TAGS) {
      const snap = snapshot(`mattpocock-skills-${t.tag}`);
      assert.ok(snap.entry("skills/deprecated/README.md"), `${t.tag} has skills/deprecated/README.md`);
      assert.equal(snap.entry("skills/deprecated/SKILL.md"), undefined);
      const p = catalogFor(t.tag, t.commit).sources[0]!.packages[0]!;
      assert.ok(!p.components.skills.some((s) => s.path.includes("deprecated")));
      assert.deepEqual(codes(p.diagnostics, "error"), []);
    }
  });

  it("the root AGENTS.md symlink (-> CLAUDE.md) stays inside the repo and breaks nothing", () => {
    const snap = snapshot("mattpocock-skills-v1.3.2");
    assert.equal(snap.entry("AGENTS.md")?.type, "symlink");
    const p = catalogFor("v1.3.2", TAGS[3].commit).sources[0]!.packages[0]!;
    assert.ok(p.symlinks.every((s) => s.status === "ok"));
  });

  it("digests differ between versions that differ and are stable across runs", () => {
    const d = (t: (typeof TAGS)[number]) => JSON.stringify(catalogFor(t.tag, t.commit));
    assert.equal(d(TAGS[3]), d(TAGS[3]));
    assert.notEqual(d(TAGS[2]), d(TAGS[3]));
  });
});

// Live check: record the real tag again and prove the committed snapshot still describes it exactly.
describe("mattpocock/skills over real git (DISTRO_LIVE=1)", { skip: process.env.DISTRO_LIVE !== "1" }, () => {
  isolateCache();
  for (const { tag, commit } of TAGS) {
    it(`${tag}: the tag resolves to the recorded commit and the snapshot matches the real tree`, async () => {
      const { resolveRef } = await import("../src/git.ts");
      const r = resolveRef(source.repo, tag);
      assert.equal(r.commit, commit);
      assert.equal(r.refKind, "tag");
      const real = record(openTree(source.repo, commit), source.repo);
      const saved = JSON.parse(readFileSync(join(ROOT, "test/fixtures/snapshots", `mattpocock-skills-${tag}.json`), "utf8")) as Snapshot;
      assert.deepEqual(real, saved);
      const lock = buildLock({ version: 1, sources: [{ ...source, ref: tag, refs: undefined }] });
      assert.equal(lock.locked[0]?.commit, commit);
      const live = buildCatalog({ version: 1, sources: [{ ...source, ref: tag, refs: undefined }] }, lock);
      assert.deepEqual(live, catalogFor(tag, commit));
    });
  }
});
