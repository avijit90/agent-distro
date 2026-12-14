import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildRelease } from "../src/release.ts";
import { normalizeSource } from "../src/normalize.ts";
import { memTree } from "./helpers.ts";

const commit = "1".repeat(40);
function fixture() {
  const tree = memTree({ ".claude-plugin/plugin.json": '{"name":"demo","version":"1.0.0"}', "skills/hello/SKILL.md": "---\nname: hello\ndescription: hello\n---\nHello\n" }, commit);
  const source = normalizeSource({ id: "demo", repo: "fixture", kind: "claude-plugin", ref: commit }, { source: "demo", repo: "fixture", ref: commit, refKind: "commit", commit }, tree);
  return { tree, catalog: { schema: 1 as const, ok: true, sources: [source] } };
}
function contents(dir: string, prefix = ""): Record<string, string> {
  return Object.fromEntries(readdirSync(dir).sort().flatMap((name): [string, string][] => {
    const path = join(dir, name), rel = prefix ? `${prefix}/${name}` : name;
    return statSync(path).isDirectory() ? Object.entries(contents(path, rel)) : [[rel, readFileSync(path).toString("base64")]];
  }));
}

test("release trees are deterministic and use immutable package identities", () => {
  const tmp = mkdtempSync(join(tmpdir(), "distro-release-"));
  try {
    const { tree, catalog } = fixture();
    const one = join(tmp, "one"), two = join(tmp, "two");
    const entries = buildRelease(catalog, one, () => tree);
    buildRelease(catalog, two, () => tree);
    assert.deepEqual(contents(one), contents(two));
    assert.equal(entries.length, 1);
    assert.match(String(entries[0]!.tag), /^package\/demo\/demo\/1\.0\.0\+g1111111\/1{40}$/);
    assert.equal(JSON.parse(readFileSync(join(one, `packages/demo/demo/${commit}/pi/package.json`), "utf8")).version, "1.0.0+g1111111");
    assert.throws(() => buildRelease(catalog, one, () => tree), /already exists/);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("bad identities and bad catalogs fail before producing artifacts", () => {
  const tmp = mkdtempSync(join(tmpdir(), "distro-release-"));
  try {
    const { tree, catalog } = fixture();
    catalog.sources[0]!.packages[0]!.name = "../escape";
    assert.throws(() => buildRelease(catalog, join(tmp, "out"), () => tree), /unsafe/);
    assert.deepEqual(readdirSync(tmp), []);
    catalog.ok = false;
    assert.throws(() => buildRelease(catalog, join(tmp, "out"), () => tree), /errors/);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});
