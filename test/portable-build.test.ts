import { test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "yaml";
import { planPortable } from "../src/portable-build.ts";
import { MemoryTree } from "../src/tree.ts";
import type { Package, SourceResult } from "../src/schemas/catalog.ts";

const commit = "1".repeat(40);
const base = (name: string, path: string, entry: string) => ({ name, path, realPath: path, entry, linked: false, fileCount: 1, digest: "a".repeat(64) });
function fixture() {
  const tree = new MemoryTree(commit)
    .addFile("components/skills/example/SKILL.md", "---\nname: example\ndescription: demo\n---\n")
    .addFile("components/skills/example/scripts/run", "#!/bin/sh\n", { mode: "100755" })
    .addFile("components/skills/example/adapters/claude/build.py", "${CLAUDE_PLUGIN_ROOT}/literal")
    .addFile("components/agents/reviewer/agent.md", "---\nname: reviewer\ndescription: Reviews\ndepends_on: components/skills/example\n---\nSee [skill](../../skills/example/SKILL.md).\n")
    .addFile("components/rules/r/rules.md", "Rule text\n");
  const pkg: Package = { type: "plugin", name: "example", format: "toolbox", root: "components/plugins/example", version: null, versionSource: "commit", builtVersion: "0.0.0+g1111111", components: {
    skills: [{ type: "skill", ...base("example", "components/skills/example", "components/skills/example/SKILL.md") }],
    agents: [{ type: "agent", ...base("reviewer", "components/agents/reviewer", "components/agents/reviewer/agent.md"), dependsOn: ["components/skills/example"] }],
    rules: [{ type: "rule", ...base("r", "components/rules/r", "components/rules/r/rules.md") }],
    hooks: [], outputStyles: [], mcp: [] }, extras: [], preserved: [], tokens: [], symlinks: [], requiresPlugins: [], diagnostics: [] };
  const source: SourceResult = { id: "source", repo: "none", kind: "toolbox", ref: commit, refKind: "commit", commit, packages: [pkg], external: [], diagnostics: [] };
  return { tree, pkg, source };
}

test("copies entire skills with modes and translates agent links and metadata", () => {
  const { tree, pkg, source } = fixture();
  const plan = planPortable(source, pkg, "opencode", "/tmp/target", tree);
  assert.equal(plan.files.find((f) => f.path.endsWith("scripts/run"))?.mode, 0o755);
  assert.equal(plan.files.find((f) => f.path.endsWith("build.py"))?.content.toString(), "${CLAUDE_PLUGIN_ROOT}/literal");
  const agent = plan.files.find((f) => f.path === "agents/reviewer.md")!.content.toString();
  const metadata = parse(agent.split("---")[1]!);
  assert.deepEqual(metadata, { description: "Reviews", mode: "subagent" });
  assert.match(agent, /\]\(\/tmp\/target\/skills\/example\/SKILL.md\)/);
  assert.deepEqual(plan.configuration.instructions, ["/tmp/target/rules/r.md"]);
});

test("emits Pi manifest and reports unavailable components", () => {
  const { tree, pkg, source } = fixture();
  const plan = planPortable(source, pkg, "pi", "/tmp/target", tree);
  assert.deepEqual(JSON.parse(plan.files.find((f) => f.path === "package.json")!.content.toString()).pi, { skills: ["./skills"] });
  assert.ok(plan.unsupported.includes("unsupported agent:reviewer"));
  assert.ok(plan.unsupported.includes("unsupported rule:r"));
});

test("reuses opaque specialist packaging only when the procedure matches the portable source", () => {
  const { tree, pkg, source } = fixture();
  const native = "adapters/codex/plugins/example/skills/example";
  tree.addFile("components/skills/example/upstream/specialist/SKILL.md", "nested vendor procedure");
  tree.addFile(`${native}/SKILL.md`, tree.read("components/skills/example/SKILL.md"));
  tree.addFile(`${native}/upstream.zip`, "opaque source-backed archive");
  tree.addFile(`${native}/prepare.py`, "checksum-verifying extraction wrapper");
  for (const target of ["pi", "opencode"] as const) {
    const plan = planPortable(source, pkg, target, "/tmp/target", tree);
    assert.ok(plan.files.some((f) => f.path === "skills/example/upstream.zip"));
    assert.ok(!plan.files.some((f) => f.path.includes("/upstream/") && f.path.endsWith("SKILL.md")));
    assert.equal(plan.files.find((f) => f.path.endsWith("prepare.py"))?.content.toString(), "checksum-verifying extraction wrapper");
  }
  tree.addFile(`${native}/SKILL.md`, "different instructions");
  assert.ok(!planPortable(source, pkg, "pi", "/tmp/target", tree).files.some((f) => f.path.endsWith("upstream.zip")), "a different procedure is not substituted");
});

test("translates MCP configurations and rejects collisions", () => {
  const { tree, pkg, source } = fixture();
  pkg.components.mcp.push({ type: "mcp", ...base("server", "components/mcp/server", "components/mcp/server/mcp.yaml"), config: { command: "node", args: ["server.js"], env: { KEY: "${KEY}" } } });
  assert.deepEqual(JSON.parse(JSON.stringify(planPortable(source, pkg, "opencode", "/tmp/target", tree).configuration.mcp)), { servers: { server: { type: "local", command: ["node", "server.js"], environment: { KEY: "${KEY}" } } } });
  assert.equal((planPortable(source, pkg, "pi", "/tmp/target", tree).configuration.mcpServers as Record<string, unknown>).server !== undefined, true);
  pkg.components.mcp.push({ ...pkg.components.mcp[0]! });
  assert.throws(() => planPortable(source, pkg, "pi", "/tmp/target", tree), /collision/);
});

test("rejects duplicate skills, missing dependencies, unsafe paths and unsafe links", () => {
  const { tree, pkg, source } = fixture();
  pkg.components.skills.push({ ...pkg.components.skills[0]!, legacy: "workflow" });
  assert.throws(() => planPortable(source, pkg, "pi", "/tmp/target", tree), /collision/);
  pkg.components.skills.pop();
  pkg.components.agents[0]!.dependsOn = ["components/skills/missing"];
  assert.throws(() => planPortable(source, pkg, "pi", "/tmp/target", tree), /missing dependency/);
  pkg.components.agents[0]!.dependsOn = [];
  pkg.components.skills[0]!.name = "../escape";
  assert.throws(() => planPortable(source, pkg, "pi", "/tmp/target", tree), /unsafe/);
  pkg.components.skills[0]!.name = "example";
  tree.addSymlink("components/skills/example/escape", "../../../../outside");
  assert.throws(() => planPortable(source, pkg, "pi", "/tmp/target", tree), /unsafe source/);
});

test("maps plain commands to native prompts and refuses target-specific syntax", () => {
  const { tree, pkg, source } = fixture();
  tree.addFile("commands/go.md", "---\ndescription: Go\n---\nReview $ARGUMENTS\n");
  tree.addFile("commands/indexed.md", "Review $ARGUMENTS[0]\n");
  tree.addFile("commands/unsafe.md", "Read ${CLAUDE_PLUGIN_ROOT}/file\n");
  pkg.extras.push(...["go", "unsafe", "indexed"].map((n) => ({ kind: "command", name: n, origin: "claude-code", purpose: "prompt", files: [`commands/${n}.md`], entry: `commands/${n}.md`, requires: [] })));
  const opencode = planPortable(source, pkg, "opencode", "/tmp/target", tree);
  assert.match(opencode.files.find((f) => f.path === "commands/go.md")!.content.toString(), /Review \$ARGUMENTS/);
  assert.ok(opencode.unsupported.includes("undecided command:unsafe"));
  assert.ok(opencode.unsupported.includes("undecided command:indexed"));
  const pi = planPortable(source, pkg, "pi", "/tmp/target", tree);
  assert.match(pi.files.find((f) => f.path === "prompts/go.md")!.content.toString(), /Review \$@/);
  assert.deepEqual(JSON.parse(pi.files.find((f) => f.path === "package.json")!.content.toString()).pi.prompts, ["./prompts"]);
  assert.ok(pi.unsupported.includes("undecided command:unsafe"));
  assert.ok(pi.unsupported.includes("undecided command:indexed"));
});

test("Pi portable deny/pass wrapper enforces decisions and fails closed", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { dirname, join } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const { tree, pkg, source } = fixture();
  tree.addFile("components/hooks/guard/hook.yaml", "name: guard\ncontract: distro-deny-pass-v1\nevent: before-tool-call\nruntime: node\nentrypoint: check.cjs\n");
  tree.addFile("components/hooks/guard/check.cjs", "const x=JSON.parse(require('fs').readFileSync(0,'utf8')); if(x.input.command==='bad') console.log(JSON.stringify({decision:'deny',reason:'no'})); else if(x.input.command==='malformed') console.log('bad'); else if(x.input.command==='error') process.exit(1); else console.log(JSON.stringify({decision:'pass'}));");
  pkg.components.hooks.push({ type: "hook", ...base("guard", "components/hooks/guard", "components/hooks/guard/hook.yaml"), events: ["before-tool-call"] });
  const dir = mkdtempSync(join(tmpdir(), "distro-hook-test-"));
  try {
    const plan = planPortable(source, pkg, "pi", "/nonexistent/release-builder-path", tree);
    assert.ok(!plan.unsupported.includes("unsupported hook:guard"));
    for (const f of plan.files) { const path = join(dir, f.path); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, f.content); chmodSync(path, f.mode); }
    const manifest = JSON.parse(plan.files.find((f) => f.path === "package.json")!.content.toString());
    assert.deepEqual(manifest.pi.extensions, ["./extensions/guard.ts"]);
    let handler: ((event: unknown) => Promise<unknown>) | undefined;
    const extension = await import(pathToFileURL(join(dir, "extensions/guard.ts")).href);
    extension.default({ on: (_event: string, fn: typeof handler) => { handler = fn; } });
    assert.deepEqual(await handler!({ toolName: "bash", input: { command: "bad" } }), { block: true, reason: "no" });
    assert.equal(await handler!({ toolName: "bash", input: { command: "ok" } }), undefined);
    for (const command of ["malformed", "error"]) assert.deepEqual(await handler!({ toolName: "bash", input: { command } }), { block: true, reason: "Portable hook failed or returned invalid output" });
    assert.ok(planPortable(source, pkg, "opencode", dir, tree).unsupported.includes("unsupported hook:guard"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("other hook contracts remain unsupported and unsafe portable entries are refused", () => {
  const { tree, pkg, source } = fixture();
  tree.addFile("components/hooks/lgtm/hook.yaml", "name: lgtm\nevent: before-tool-call\nrequirements: [resolved-deny-rule-snapshot]\nentrypoint: check.cjs\n");
  tree.addFile("components/hooks/lgtm/check.cjs", "");
  pkg.components.hooks.push({ type: "hook", ...base("lgtm", "components/hooks/lgtm", "components/hooks/lgtm/hook.yaml"), events: ["before-tool-call"] });
  assert.ok(planPortable(source, pkg, "pi", "/tmp/target", tree).unsupported.includes("unsupported hook:lgtm"));
  tree.addFile("components/hooks/lgtm/hook.yaml", "name: lgtm\ncontract: distro-deny-pass-v1\nevent: before-tool-call\nruntime: node\nentrypoint: ../../outside.cjs\n");
  assert.throws(() => planPortable(source, pkg, "pi", "/tmp/target", tree), /unsafe path/);
});

test("OpenCode permission-v2 hook preserves existing decisions and denies errors", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { dirname, join } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const { tree, pkg, source } = fixture();
  const root = "components/hooks/guard";
  tree.addFile(`${root}/hook.yaml`, "name: guard\ncontract: distro-deny-pass-v1\nevent: before-tool-call\nruntime: node\nentrypoint: check.cjs\nopencode: permission-v2\n");
  tree.addFile(`${root}/check.cjs`, "const x=JSON.parse(require('fs').readFileSync(0,'utf8'));const r=x.input.resources[0];if(r==='bad')console.log(JSON.stringify({decision:'deny',reason:'blocked'}));else if(r==='error')process.exit(1);else if(r==='malformed')console.log('oops');else console.log(JSON.stringify({decision:'pass'}));");
  pkg.components.hooks.push({ type: "hook", ...base("guard", root, `${root}/hook.yaml`), events: ["before-tool-call"] });
  const dir = mkdtempSync(join(tmpdir(), "distro-oc-hook-"));
  try {
    const plan = planPortable(source, pkg, "opencode", "/nonexistent/build-path", tree);
    assert.ok(!plan.unsupported.includes("unsupported hook:guard"));
    for (const f of plan.files) { const path = join(dir, f.path); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, f.content); }
    const plugin = await import(pathToFileURL(join(dir, "plugins/distro-example-guard.js")).href);
    let handler: ((event: any) => Promise<void>) | undefined;
    await plugin.default.setup({ permission: { hook: async (_name: string, fn: typeof handler) => { handler = fn; } } });
    for (const effect of ["ask", "allow"]) { const e = { action: "shell", resources: ["ok"], effect, message: "existing" }; await handler!(e); assert.deepEqual(e, { action: "shell", resources: ["ok"], effect, message: "existing" }); }
    const denied = { action: "shell", resources: ["bad"], effect: "ask", message: "" }; await handler!(denied); assert.equal(denied.effect, "deny"); assert.equal(denied.message, "blocked");
    for (const resource of ["error", "malformed"]) { const e = { action: "shell", resources: [resource], effect: "ask", message: "" }; await handler!(e); assert.equal(e.effect, "deny"); assert.match(e.message, /failed/); }
    const malformed = { action: "shell", resources: "bad", effect: "ask", message: "" }; await handler!(malformed); assert.equal(malformed.effect, "deny");
    await assert.rejects(handler!(null), /cannot deny a missing event/);
    const preDenied = { action: "shell", resources: ["ok"], effect: "deny", message: "existing" }; await handler!(preDenied); assert.equal(preDenied.message, "existing");
    tree.addFile(`${root}/hook.yaml`, "name: guard\ncontract: distro-deny-pass-v1\nevent: before-tool-call\nruntime: node\nentrypoint: check.cjs\n");
    assert.ok(planPortable(source, pkg, "opencode", dir, tree).unsupported.includes("unsupported hook:guard"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
