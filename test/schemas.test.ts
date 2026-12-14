import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { catalogSchema } from "../src/schemas/catalog.ts";
import { placement, TARGETS } from "../src/schemas/common.ts";
import { extraSchema } from "../src/schemas/extra.ts";
import { kindSchema } from "../src/schemas/kind.ts";
import { lockFileSchema } from "../src/schemas/lock.ts";
import { sourcesFileSchema } from "../src/schemas/sources.ts";
import { extraPath, seedKind } from "../src/kinds.ts";

const sha = "a".repeat(40);
const src = { id: "s", repo: "o/r", kind: "toolbox", ref: "main" };
const okPlacements = Object.fromEntries(TARGETS.map((t) => [t, "undecided"]));

describe("placements", () => {
  it("accepts native:<path>, map-to:<core type>, unsupported and undecided", () => {
    for (const v of ["native:commands/", "native:.lsp.json", "map-to:skill", "map-to:output-style", "unsupported", "undecided"]) assert.ok(placement.safeParse(v).success, v);
  });
  it("rejects everything else, including map-to a type that does not exist (there is no commands type)", () => {
    for (const v of ["native:", "native:/abs", "native:../x", "map-to:commands", "map-to:command", "map-to:", "maybe", "", "Undecided"]) assert.ok(!placement.safeParse(v).success, v);
  });
});

describe("sources.yaml schema", () => {
  it("refuses git options and credential-bearing locations before they can be persisted", () => {
    for (const repo of ["--version", "--upload-pack=anything", "https://token@example.com/r.git", "https://example.com/r?token=private", "ext::command"]) {
      assert.ok(!sourcesFileSchema.safeParse({ version: 1, sources: [{ ...src, repo }] }).success);
    }
    assert.ok(sourcesFileSchema.safeParse({ version: 1, sources: [{ ...src, repo: "ssh://git@example.com/r.git" }] }).success);
  });
  it("accepts ref or refs, forks with upstream, and a plugin filter", () => {
    assert.ok(sourcesFileSchema.safeParse({ version: 1, sources: [src, { ...src, id: "t", ref: undefined, refs: ["v1", "v2"], upstream: { repo: "up/r", ref: "main" }, plugins: ["a"] }] }).success);
  });
  it("requires exactly one of ref and refs", () => {
    assert.ok(!sourcesFileSchema.safeParse({ version: 1, sources: [{ ...src, ref: undefined }] }).success);
    assert.ok(!sourcesFileSchema.safeParse({ version: 1, sources: [{ ...src, refs: ["a"] }] }).success);
    assert.ok(!sourcesFileSchema.safeParse({ version: 1, sources: [{ ...src, ref: undefined, refs: [] }] }).success);
    assert.ok(!sourcesFileSchema.safeParse({ version: 1, sources: [{ ...src, ref: undefined, refs: ["a", "a"] }] }).success);
  });
  it("rejects duplicate ids, unknown kinds, unknown keys, bad ids and paths that leave the repo", () => {
    assert.ok(!sourcesFileSchema.safeParse({ version: 1, sources: [src, src] }).success);
    assert.ok(!sourcesFileSchema.safeParse({ version: 1, sources: [{ ...src, kind: "npm" }] }).success);
    assert.ok(!sourcesFileSchema.safeParse({ version: 1, sources: [{ ...src, extra: 1 }] }).success);
    assert.ok(!sourcesFileSchema.safeParse({ version: 1, sources: [{ ...src, id: "Bad Id" }] }).success);
    assert.ok(!sourcesFileSchema.safeParse({ version: 1, sources: [{ ...src, path: "../x" }] }).success);
    assert.ok(!sourcesFileSchema.safeParse({ version: 2, sources: [] }).success);
  });
});

describe("sources.lock schema", () => {
  const entry = { source: "s", repo: "o/r", ref: "v1", refKind: "tag", commit: sha };
  it("accepts full commit ids, optionally with an annotated tag object", () => {
    assert.ok(lockFileSchema.safeParse({ version: 1, locked: [entry, { ...entry, ref: "v2", tagObject: sha }] }).success);
  });
  it("rejects short or non-hex commits, duplicates and unknown ref kinds", () => {
    assert.ok(!lockFileSchema.safeParse({ version: 1, locked: [{ ...entry, commit: "abc1234" }] }).success);
    assert.ok(!lockFileSchema.safeParse({ version: 1, locked: [{ ...entry, commit: "Z".repeat(40) }] }).success);
    assert.ok(!lockFileSchema.safeParse({ version: 1, locked: [entry, entry] }).success);
    assert.ok(!lockFileSchema.safeParse({ version: 1, locked: [{ ...entry, refKind: "head" }] }).success);
  });
});

describe("kinds/<kind>.yaml schema", () => {
  const kind = { version: 1, kind: "command", description: "d", origin: "claude-code", placements: okPlacements };
  it("needs a placement for every one of the six targets", () => {
    assert.ok(kindSchema.safeParse(kind).success);
    for (const t of TARGETS) {
      const { [t]: _drop, ...rest } = okPlacements;
      assert.ok(!kindSchema.safeParse({ ...kind, placements: rest }).success, `missing ${t}`);
    }
    assert.ok(!kindSchema.safeParse({ ...kind, placements: { ...okPlacements, vim: "undecided" } }).success);
  });
  it("rejects an invalid placement value for a target", () => {
    assert.ok(!kindSchema.safeParse({ ...kind, placements: { ...okPlacements, pi: "somewhere" } }).success);
  });
  it("every seeded kind validates and leaves non-Claude targets undecided unless the matrix settles them", () => {
    for (const k of ["command", "policy", "theme", "monitor", "lsp-server", "executable", "workflow", "brand-new-kind"]) {
      const s = seedKind(k);
      assert.ok(kindSchema.safeParse(s).success, k);
      for (const t of TARGETS.filter((x) => x !== "claude-code")) assert.equal(s.placements[t], k === "workflow" ? "unsupported" : "undecided", `${k}/${t}`);
    }
    assert.equal(seedKind("command").placements["claude-code"], "native:commands/");
  });
});

describe("extra.yaml schema", () => {
  it("rejects dot-only names and unsafe kinds before constructing output paths", () => {
    for (const name of [".", "..", "...", "///"]) assert.throws(() => extraPath("command", name));
    assert.throws(() => extraPath("../command", "go"));
    assert.equal(extraPath("command", "a/b"), "extras/command/a-b/extra.yaml");
  });
  const extra = { version: 1, kind: "command", name: "go", origin: "portable", purpose: "", source: { id: "s", ref: "r", commit: sha, plugin: "p" }, files: ["a.md"], requires: [] };
  it("accepts a file-backed and an inline extra", () => {
    assert.ok(extraSchema.safeParse(extra).success);
    assert.ok(extraSchema.safeParse({ ...extra, files: [], inline: true }).success);
  });
  it("rejects a missing origin, bad commit and unknown keys", () => {
    assert.ok(!extraSchema.safeParse({ ...extra, origin: "" }).success);
    assert.ok(!extraSchema.safeParse({ ...extra, source: { ...extra.source, commit: "abc" } }).success);
    assert.ok(!extraSchema.safeParse({ ...extra, surprise: 1 }).success);
  });
});

describe("catalog output schema", () => {
  it("has no commands component list and exactly the seven core types", () => {
    const shape = Object.keys((catalogSchema.shape.sources.element.shape.packages.element.shape.components as unknown as { shape: object }).shape);
    assert.deepEqual(shape.sort(), ["agents", "hooks", "mcp", "outputStyles", "rules", "skills"]);
  });
});
