import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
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
    assert.equal(entries[0]!.tag, `package/64656d6f/64656d6f/312e302e302b6731313131313131/${commit}`);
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


test("valid dotted source IDs and aliases produce the same output independent of ref order", () => {
  const tmp = mkdtempSync(join(tmpdir(), "distro-release-"));
  try {
    const { tree, catalog } = fixture();
    const source = catalog.sources[0]!;
    source.id = "demo.source";
    source.ref = "z";
    catalog.sources.push({ ...source, ref: "a" });
    const a = join(tmp, "a"), b = join(tmp, "b");
    const entries = buildRelease(catalog, a, () => tree);
    catalog.sources.reverse();
    buildRelease(catalog, b, () => tree);
    assert.deepEqual(contents(a), contents(b));
    assert.deepEqual(entries[0]!.refs, ["a", "z"]);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("native release metadata discloses unsupported Codex components and commands", () => {
  const tmp = mkdtempSync(join(tmpdir(), "distro-release-"));
  try {
    const { tree, catalog } = fixture();
    const pkg = catalog.sources[0]!.packages[0]!;
    tree.addFile("agents/reviewer.md", "---\nname: reviewer\ndescription: Reviews\n---\nReview.\n");
    tree.addFile("commands/review.md", "Review.\n");
    const base = { name: "reviewer", path: "agents/reviewer.md", realPath: "agents/reviewer.md", entry: "agents/reviewer.md", linked: false, fileCount: 1, digest: "a".repeat(64) };
    pkg.components.agents.push({ type: "agent", ...base });
    pkg.extras.push({ kind: "command", name: "review", origin: "claude-code", purpose: "review", files: ["commands/review.md"], inline: false, requires: [] });
    const dest = join(tmp, "out");
    const entries = buildRelease(catalog, dest, () => tree);
    const targets = entries[0]!.targets as Record<string, { unsupported: string[] }>;
    assert.deepEqual(targets.codex!.unsupported, ["undecided command:review", "unsupported agent:reviewer"]);
    const metadata = JSON.parse(readFileSync(join(dest, `packages/demo/demo/${commit}/codex/.agent-distro-release.json`), "utf8"));
    assert.deepEqual(metadata.unsupported, targets.codex!.unsupported);
    const index = JSON.parse(readFileSync(join(dest, "release.json"), "utf8"));
    assert.deepEqual(index.packages[0].targets.codex.unsupported, targets.codex!.unsupported);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("unresolved plugin dependencies mark all targets unavailable without aborting other packages", () => {
  const tmp = mkdtempSync(join(tmpdir(), "distro-release-"));
  try {
    const { tree, catalog } = fixture();
    const source = catalog.sources[0]!;
    const dependent = structuredClone(source.packages[0]!);
    dependent.name = "dependent";
    dependent.requiresPlugins = ["other-plugin"];
    source.packages.push(dependent);
    const dest = join(tmp, "out");
    const entries = buildRelease(catalog, dest, () => tree);
    assert.equal(entries.length, 2);
    const result = entries.find((e) => e.name === "dependent")!;
    const targets = result.targets as Record<string, { available: boolean; reason?: string }>;
    for (const target of ["claude-code", "codex", "opencode", "pi"]) {
      assert.equal(targets[target]!.available, false);
      assert.match(targets[target]!.reason!, /unresolved plugin dependencies: other-plugin/);
    }
    const regular = entries.find((e) => e.name === "demo")!;
    assert.equal((regular.targets as Record<string, { available: boolean }>).pi!.available, true);
    assert.equal(JSON.parse(readFileSync(join(dest, "release.json"), "utf8")).packages.length, 2);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});


test("relocated release Pi hook executes its packaged script", async () => {
  const { pathToFileURL } = await import("node:url");
  const tmp = mkdtempSync(join(tmpdir(), "distro-release-hook-"));
  try {
    const { tree, catalog } = fixture();
    tree.addFile("hooks/guard/hook.yaml", 'name: guard\ncontract: distro-deny-pass-v1\nevent: before-tool-call\nruntime: node\nentrypoint: "check #.cjs"\n');
    tree.addFile("hooks/guard/check #.cjs", "console.log(JSON.stringify({decision:'deny',reason:'release hook'}));");
    catalog.sources[0]!.packages[0]!.components.hooks.push({ type: "hook", name: "guard", path: "hooks/guard", realPath: "hooks/guard", entry: "hooks/guard/hook.yaml", linked: false, fileCount: 2, digest: "a".repeat(64), events: ["before-tool-call"] });
    const out = join(tmp, "out"), relocated = join(tmp, "relocated");
    buildRelease(catalog, out, () => tree);
    cpSync(join(out, `packages/demo/demo/${commit}/pi`), relocated, { recursive: true });
    rmSync(out, { recursive: true });
    const extension = await import(pathToFileURL(join(relocated, "extensions/guard.ts")).href);
    let handler: ((event: unknown) => Promise<unknown>) | undefined;
    extension.default({ on: (_event: string, fn: typeof handler) => { handler = fn; } });
    assert.deepEqual(await handler!({ toolName: "bash", input: { command: "example" } }), { block: true, reason: "release hook" });
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("release previews package native deny hooks and report Codex trust requirement", () => {
  const tmp = mkdtempSync(join(tmpdir(), "distro-release-"));
  try {
    const { tree, catalog } = fixture();
    tree.addFile("components/hooks/guard/hook.yaml", "contract: distro-deny-pass-v1\nevent: before-tool-call\nruntime: node\nentrypoint: check.cjs\n");
    tree.addFile("components/hooks/guard/check.cjs", "console.log(JSON.stringify({decision:'pass'}));\n");
    const pkg = catalog.sources[0]!.packages[0]!;
    pkg.components.hooks.push({ type:"hook", name:"guard", path:"components/hooks/guard", realPath:"components/hooks/guard", entry:"components/hooks/guard/hook.yaml", linked:false, fileCount:2, digest:"a".repeat(64), events:["before-tool-call"] });
    const out = join(tmp, "out");
    const entries = buildRelease(catalog, out, () => tree);
    const targets = entries[0]!.targets as Record<string, { available: boolean; hookTrustRequired?: boolean; unsupported: string[] }>;
    for (const target of ["claude-code", "codex"]) {
      assert.equal(targets[target]!.available, true);
      assert.ok(!targets[target]!.unsupported.includes("unsupported hook:guard"));
      const root = join(out, `packages/demo/demo/${commit}`, target);
      const hookConfig = JSON.parse(readFileSync(join(root, "plugin/hooks/hooks.json"), "utf8"));
      assert.equal(hookConfig.hooks.PreToolUse.length, 1);
      const metadata = JSON.parse(readFileSync(join(root, ".agent-distro-release.json"), "utf8"));
      assert.equal(metadata.hookTrustRequired === true, target === "codex");
    }
    assert.equal(targets.codex!.hookTrustRequired, true);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("release preview refuses an unsupported native hook without affecting other packages", () => {
  const tmp = mkdtempSync(join(tmpdir(), "distro-release-"));
  try {
    const { tree, catalog } = fixture();
    tree.addFile("components/hooks/guard/hook.yaml", "contract: lgtm\nrequirements: [resolved-deny-rule-snapshot]\n");
    const pkg = catalog.sources[0]!.packages[0]!;
    pkg.components.hooks.push({ type:"hook", name:"guard", path:"components/hooks/guard", realPath:"components/hooks/guard", entry:"components/hooks/guard/hook.yaml", linked:false, fileCount:1, digest:"a".repeat(64), events:["before-tool-call"] });
    const targets = buildRelease(catalog, join(tmp,"out"), () => tree)[0]!.targets as Record<string, { available: boolean; reason?: string }>;
    for (const target of ["claude-code", "codex"]) { assert.equal(targets[target]!.available, false); assert.match(targets[target]!.reason!, /unsupported hook/); }
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("OpenCode hook releases disclose their qualified runtime and API", () => {
  const tmp = mkdtempSync(join(tmpdir(), "distro-oc-release-"));
  try {
    const { tree, catalog } = fixture();
    tree.addFile("hooks/guard/hook.yaml", "name: guard\ncontract: distro-deny-pass-v1\nevent: before-tool-call\nruntime: node\nentrypoint: check.cjs\nopencode: permission-v2\n");
    tree.addFile("hooks/guard/check.cjs", "console.log(JSON.stringify({decision:'pass'}));");
    catalog.sources[0]!.packages[0]!.components.hooks.push({ type: "hook", name: "guard", path: "hooks/guard", realPath: "hooks/guard", entry: "hooks/guard/hook.yaml", linked: false, fileCount: 2, digest: "a".repeat(64), events: ["before-tool-call"] });
    const out = join(tmp, "out"); const result = buildRelease(catalog, out, () => tree);
    const requirements = { opencode: { version: "2.4.1", api: "permission-v2" } };
    const metadata = JSON.parse(readFileSync(join(out, `packages/demo/demo/${commit}/opencode/.agent-distro-release.json`), "utf8"));
    assert.deepEqual(metadata.runtimeRequirements, requirements);
    const index = JSON.parse(readFileSync(join(out, "release.json"), "utf8"));
    assert.deepEqual(index.packages[0].targets.opencode.runtimeRequirements, requirements);
    assert.deepEqual((result[0]!.targets as any).opencode.runtimeRequirements, requirements);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});
