import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { codes, memTree, readPlugin, skillMd } from "./helpers.ts";

const manifest = (o: object): string => JSON.stringify({ name: "demo", ...o });

describe("Claude plugin reader: skills", () => {
  it("reads custom skill paths declared in plugin.json and ignores undeclared skill folders", () => {
    const t = memTree({
      ".claude-plugin/plugin.json": manifest({ version: "2.0.0", skills: ["./skills/eng/tdd", "./skills/prod/handoff"] }),
      "skills/eng/tdd/SKILL.md": skillMd("tdd"),
      "skills/eng/tdd/notes.md": "n",
      "skills/prod/handoff/SKILL.md": skillMd("handoff"),
      "skills/misc/frozen/SKILL.md": skillMd("frozen"),
    });
    const r = readPlugin(t);
    assert.deepEqual(r.components.skills.map((s) => s.name), ["handoff", "tdd"]);
    assert.equal(r.components.skills.find((s) => s.name === "tdd")?.fileCount, 2);
    assert.equal(r.version, "2.0.0");
    assert.ok(r.diagnostics.some((d) => d.code === "undeclared-skills" && d.message.includes("skills/misc/frozen")));
    assert.deepEqual(codes(r.diagnostics, "error"), []);
  });

  it("scans the default skills/ folder one level deep and still honours declared paths (they add to it)", () => {
    const t = memTree({
      ".claude-plugin/plugin.json": manifest({ skills: ["./extra"] }),
      "skills/a/SKILL.md": skillMd("a"),
      "extra/b/SKILL.md": skillMd("b"),
      "extra/c/SKILL.md": skillMd("c"),
    });
    assert.deepEqual(readPlugin(t).components.skills.map((s) => s.name), ["a", "b", "c"]);
  });

  it("a declared folder that holds only a README (the deprecated-skills case) warns and does not fail", () => {
    const t = memTree({
      ".claude-plugin/plugin.json": manifest({ skills: ["./skills/real", "./skills/deprecated"] }),
      "skills/real/SKILL.md": skillMd("real"),
      "skills/deprecated/README.md": "These skills are retired.",
    });
    const r = readPlugin(t);
    assert.deepEqual(r.components.skills.map((s) => s.name), ["real"]);
    const w = r.diagnostics.filter((d) => d.code === "no-skills-found");
    assert.equal(w.length, 1);
    assert.equal(w[0]?.severity, "warning");
    assert.equal(w[0]?.path, "skills/deprecated");
    assert.deepEqual(codes(r.diagnostics, "error"), []);
  });

  it("an undeclared skills/deprecated folder with only a README is ignored", () => {
    const t = memTree({
      ".claude-plugin/plugin.json": manifest({ skills: ["./skills/real"] }),
      "skills/real/SKILL.md": skillMd("real"),
      "skills/deprecated/README.md": "retired",
    });
    const r = readPlugin(t);
    assert.deepEqual(r.components.skills.map((s) => s.name), ["real"]);
    assert.deepEqual(codes(r.diagnostics, "error").concat(codes(r.diagnostics, "warning")), []);
  });

  it("a declared container folder yields each <name>/SKILL.md child; a declared folder with SKILL.md is one skill; '.' is the plugin root", () => {
    const t = memTree({
      ".claude-plugin/plugin.json": manifest({ skills: ["./groups", "."] }),
      "groups/one/SKILL.md": skillMd("one"),
      "groups/two/SKILL.md": skillMd("two"),
      "groups/two/refs/x.md": "x",
      "SKILL.md": skillMd("rootskill"),
    });
    const names = readPlugin(t).components.skills.map((s) => s.name);
    assert.deepEqual(names, ["one", "rootskill", "two"]);
  });

  it("a plugin with SKILL.md at its root, no skills/ and no skills key loads as one skill", () => {
    const r = readPlugin(memTree({ "SKILL.md": skillMd("solo") }));
    assert.deepEqual(r.components.skills.map((s) => s.name), ["solo"]);
  });

  it("rejects declared paths that are missing, traverse, are not ./-relative or escape the plugin", () => {
    const t = memTree({
      ".claude-plugin/plugin.json": manifest({ skills: ["./nope", "../outside", "no-dot-slash", "/abs", "./a/../../x"] }),
    });
    const errs = readPlugin(t).diagnostics.filter((d) => d.severity === "error").map((d) => d.code).sort();
    // "../outside", "no-dot-slash" and "/abs" all fail the "must start with ./" rule; the last one also contains ".."
    assert.deepEqual(errs, ["path-not-found", "path-not-relative", "path-not-relative", "path-not-relative", "path-traversal"]);
  });

  it("for a plugin at the marketplace root, an entry that lists skills stops the default skills/ scan", () => {
    const files = {
      "skills/a/SKILL.md": skillMd("a"),
      "listed/b/SKILL.md": skillMd("b"),
    };
    const entry = { name: "demo", source: "./", skills: ["./listed/b"] };
    const atRoot = readPlugin(memTree(files), { entry, atMarketplaceRoot: true });
    assert.deepEqual(atRoot.components.skills.map((s) => s.name), ["b"]);
    const sub = readPlugin(memTree(files), { entry, atMarketplaceRoot: false });
    assert.deepEqual(sub.components.skills.map((s) => s.name), ["a", "b"]);
  });

  it("two skills with the same real folder are one skill", () => {
    const t = memTree({
      ".claude-plugin/plugin.json": manifest({ skills: ["./skills/a", "./skills/a/"] }),
      "skills/a/SKILL.md": skillMd("a"),
    });
    assert.equal(readPlugin(t).components.skills.length, 1);
  });
});

describe("Claude plugin reader: in-repo symlinks and boundaries", () => {
  const shared = {
    "components/skills/shared/SKILL.md": skillMd("shared"),
    "components/skills/shared/references/r.md": "r",
  };

  it("follows a skill folder that is a symlink to elsewhere in the repo and records both locations", () => {
    const t = memTree({
      ...shared,
      "adapters/p/.claude-plugin/plugin.json": manifest({}),
      "adapters/p/skills/shared": { link: "../../../components/skills/shared" },
    });
    const r = readPlugin(t, { root: "adapters/p" });
    const s = r.components.skills[0];
    assert.equal(s?.path, "adapters/p/skills/shared");
    assert.equal(s?.realPath, "components/skills/shared");
    assert.equal(s?.linked, true);
    assert.equal(s?.fileCount, 2);
    assert.deepEqual(codes(r.diagnostics, "error"), []);
  });

  it("a symlinked skill folder and the real folder have the same digest", () => {
    const direct = readPlugin(memTree({ ...shared, "p/.claude-plugin/plugin.json": manifest({ skills: ["./components/skills/shared"] }), "p/components/skills/shared": { link: "../../../components/skills/shared" } }), { root: "p" });
    const viaDefault = readPlugin(memTree({ ...shared, "p/.claude-plugin/plugin.json": manifest({}), "p/skills/shared": { link: "../../components/skills/shared" } }), { root: "p" });
    assert.equal(direct.components.skills[0]?.digest, viaDefault.components.skills[0]?.digest);
  });

  it("refuses a skill folder whose symlink leaves the repository", () => {
    const t = memTree({
      "p/.claude-plugin/plugin.json": manifest({}),
      "p/skills/evil": { link: "../../../../etc" },
      "p/skills/ok/SKILL.md": skillMd("ok"),
    });
    const r = readPlugin(t, { root: "p" });
    assert.deepEqual(r.components.skills.map((s) => s.name), ["ok"]);
    assert.ok(r.diagnostics.some((d) => d.severity === "error" && d.code === "symlink-escapes-root"));
    assert.ok(r.symlinks.some((s) => s.path === "p/skills/evil" && s.status === "escapes-root"));
  });

  it("refuses a declared path that goes through an escaping or absolute link", () => {
    const t = memTree({
      ".claude-plugin/plugin.json": manifest({ skills: ["./via-escape", "./via-abs"] }),
      "via-escape": { link: "../../x" },
      "via-abs": { link: "/tmp" },
    });
    const errs = readPlugin(t).diagnostics.filter((d) => d.severity === "error").map((d) => d.code).sort();
    assert.ok(errs.includes("symlink-escapes-root"));
    assert.ok(errs.includes("symlink-absolute-link"));
  });

  it("an escaping link inside a skill is an error and its target is never read", () => {
    const t = memTree({
      "skills/s/SKILL.md": skillMd("s"),
      "skills/s/leak": { link: "../../../secret" },
      "skills/s/AGENTS.md": { link: "../../README.md" },
      "README.md": "root readme",
    });
    const r = readPlugin(t);
    assert.equal(r.components.skills[0]?.fileCount, 2, "SKILL.md and the in-repo link, but not the escaping one");
    assert.ok(r.diagnostics.some((d) => d.code === "symlink-escapes-root" && d.severity === "error"));
  });

  it("a link to a directory that contains the link itself does not loop forever", () => {
    const t = memTree({
      "skills/s/SKILL.md": skillMd("s"),
      "skills/s/self": { link: ".." },
    });
    const r = readPlugin(t);
    assert.equal(r.components.skills.length, 1);
    assert.ok(r.diagnostics.some((d) => d.code === "loop"));
  });

  it("lists dangling links as warnings, not errors", () => {
    const t = memTree({ "skills/s/SKILL.md": skillMd("s"), "skills/s/gone": { link: "missing" } });
    const r = readPlugin(t);
    assert.ok(r.diagnostics.some((d) => d.code === "dangling-symlink" && d.severity === "warning"));
    assert.deepEqual(codes(r.diagnostics, "error"), []);
  });
});

describe("Claude plugin reader: other component types", () => {
  it("reads agents, output styles, hooks, MCP servers; commands become extras", () => {
    const t = memTree({
      ".claude-plugin/plugin.json": manifest({
        version: "1.0.0",
        commands: { about: { content: "inline", description: "about it" }, status: { source: "./cmds/status.md" } },
        mcpServers: { inline: { command: "node", args: ["x.js"] } },
        hooks: { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "echo" }] }] },
      }),
      "cmds/status.md": "---\ndescription: status\n---\nbody",
      "agents/reviewer.md": "---\nname: reviewer\ndescription: reviews\n---\n",
      "agents/sub/deep.md": "---\ndescription: deep\n---\n",
      "output-styles/terse.md": "---\nname: Terse\ndescription: short\n---\n",
      "hooks/hooks.json": JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "a" }, { type: "command", command: "b" }] }] } }),
      ".mcp.json": JSON.stringify({ mcpServers: { files: { type: "http", url: "https://x" }, db: { command: "db" } } }),
      "themes/dark.json": "{}",
      "bin/tool": "#!/bin/sh",
      ".lsp.json": JSON.stringify({ go: { command: "gopls", extensionToLanguage: { ".go": "go" } } }),
      "monitors/monitors.json": JSON.stringify([{ name: "deploy", command: "poll", description: "d" }]),
    });
    const r = readPlugin(t);
    assert.deepEqual(r.components.agents.map((a) => a.name), ["reviewer", "sub:deep"]);
    assert.deepEqual(r.components.outputStyles.map((a) => a.name), ["Terse"]);
    assert.deepEqual(r.components.hooks.map((h) => [h.name, h.events, h.handlers]), [["hooks", ["PreToolUse"], 2], ["inline-1", ["PostToolUse"], 1]]);
    assert.deepEqual(r.components.mcp.map((m) => [m.name, m.transport]), [["db", "stdio"], ["files", "http"], ["inline", "stdio"]]);
    assert.deepEqual(r.extras.map((e) => `${e.kind}/${e.name}`), ["command/about", "command/status", "executable/tool", "lsp-server/go", "monitor/deploy", "theme/dark"]);
    assert.equal(r.extras.find((e) => e.name === "about")?.inline, true);
    assert.equal(r.extras.find((e) => e.name === "status")?.purpose, "status");
    assert.deepEqual(codes(r.diagnostics, "error"), []);
  });

  it("has no commands core type: even the default commands/ folder is extras only", () => {
    const r = readPlugin(memTree({ "commands/go.md": "---\ndescription: go\n---\n" }));
    assert.deepEqual(Object.keys(r.components).sort(), ["agents", "hooks", "mcp", "outputStyles", "rules", "skills"]);
    assert.deepEqual(r.extras.map((e) => e.kind), ["command"]);
  });

  it("a manifest key replaces its default folder", () => {
    const t = memTree({
      ".claude-plugin/plugin.json": manifest({ commands: ["./cmds/one.md"], agents: ["./ag/a.md"] }),
      "cmds/one.md": "x", "commands/ignored.md": "x", "ag/a.md": "---\nname: a\n---\n", "agents/ignored.md": "x",
    });
    const r = readPlugin(t);
    assert.deepEqual(r.extras.map((e) => e.name), ["one"]);
    assert.deepEqual(r.components.agents.map((a) => a.name), ["a"]);
    assert.ok(r.diagnostics.some((d) => d.code === "default-folder-ignored"));
  });

  it("rejects a command that sets both or neither of source/content, and agents given as directories", () => {
    const t = memTree({
      ".claude-plugin/plugin.json": manifest({ commands: { bad: { source: "./a.md", content: "x" }, worse: {} }, agents: ["./ag"] }),
      "a.md": "x", "ag/x.md": "x",
    });
    const errs = codes(readPlugin(t).diagnostics, "error");
    assert.deepEqual(errs, ["agents-directory", "command-invalid", "command-invalid"]);
  });

  it("records MCP bundles as unsupported instead of dropping them silently", () => {
    const t = memTree({ ".claude-plugin/plugin.json": manifest({ mcpServers: "./b.mcpb" }), "b.mcpb": "zip" });
    const r = readPlugin(t);
    assert.ok(r.diagnostics.some((d) => d.code === "mcp-bundle-unsupported"));
    assert.equal(r.preserved[0]?.path, "b.mcpb");
  });

  it("reports an invalid manifest as an error rather than throwing", () => {
    const r = readPlugin(memTree({ ".claude-plugin/plugin.json": "{nope" }));
    assert.ok(r.diagnostics.some((d) => d.code === "manifest-invalid"));
  });
});

describe("Claude plugin reader: versions and metadata", () => {
  it("manifest version beats marketplace version; neither gives no version", () => {
    const t = memTree({ ".claude-plugin/plugin.json": manifest({ version: "3.0.0" }) });
    assert.equal(readPlugin(t, { entry: { name: "demo", version: "9.9.9" } }).versionSource, "manifest");
    assert.equal(readPlugin(t, { entry: { name: "demo", version: "9.9.9" } }).version, "3.0.0");
    const m = memTree({ ".claude-plugin/plugin.json": manifest({}) });
    assert.equal(readPlugin(m, { entry: { name: "demo", version: "9.9.9" } }).versionSource, "marketplace");
    const none = readPlugin(m);
    assert.equal(none.version, undefined);
    assert.equal(none.versionSource, "none");
  });

  it("works with no manifest at all (name from the marketplace entry or folder)", () => {
    const r = readPlugin(memTree({ "skills/a/SKILL.md": skillMd("a") }), { entry: { name: "from-entry" }, fallbackName: "folder" });
    assert.equal(r.name, "from-entry");
    assert.equal(r.manifest, undefined);
  });

  it("strict:false with its own plugin.json and component fields is a conflict", () => {
    const t = memTree({ ".claude-plugin/plugin.json": manifest({}) });
    const r = readPlugin(t, { entry: { name: "demo", strict: false, skills: ["./x"] } });
    assert.ok(r.diagnostics.some((d) => d.code === "conflicting-manifests"));
  });
});

describe("Claude plugin reader: token references and dependency folders", () => {
  const files = {
    ".claude-plugin/plugin.json": manifest({}),
    "p/.claude-plugin/plugin.json": manifest({}),
    "p/agents/a.md": "---\nname: a\n---\nRead [flow](${CLAUDE_PLUGIN_ROOT}/workflows/flow/workflow.md) and `${CLAUDE_PLUGIN_ROOT}/scripts/run.sh`.\nData in $CLAUDE_PLUGIN_DATA and ${CLAUDE_PROJECT_DIR}/x.\n",
    "p/workflows/flow/workflow.md": "see ${CLAUDE_PLUGIN_ROOT}/lib/helper.md",
    "p/scripts/run.sh": "#!/bin/sh",
    "p/lib/helper.md": "helper",
    "p/unreferenced/readme.md": "x",
    "p/hooks/hooks.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "\"${CLAUDE_PLUGIN_ROOT}\"/scripts/run.sh" }] }] } }),
  };

  it("records every reference with file, line, form and the path it points at", () => {
    const r = readPlugin(memTree(files), { root: "p" });
    const t = r.tokens.filter((x) => x.file === "p/agents/a.md");
    assert.deepEqual(t.map((x) => [x.line, x.token, x.form, x.suffix]), [
      [4, "CLAUDE_PLUGIN_ROOT", "braced", "/workflows/flow/workflow.md"],
      [4, "CLAUDE_PLUGIN_ROOT", "braced", "/scripts/run.sh"],
      [5, "CLAUDE_PLUGIN_DATA", "bare", undefined],
      [5, "CLAUDE_PROJECT_DIR", "braced", "/x"],
    ].map((x) => x));
    assert.ok(r.tokens.some((x) => x.file === "p/hooks/hooks.json" && x.owner === "hook:hooks"));
  });

  it("keeps the folders those references need, follows references found inside them, and leaves others out", () => {
    const r = readPlugin(memTree(files), { root: "p" });
    const kept = r.preserved.map((p) => [p.path, p.reason]);
    assert.ok(kept.some(([p]) => p === "p/workflows"));
    assert.ok(kept.some(([p]) => p === "p/scripts"));
    assert.ok(kept.some(([p]) => p === "p/lib"), "lib/ is only referenced from inside workflows/");
    assert.equal(r.preserved.find((p) => p.path === "p/workflows")?.reason, "token-reference");
    assert.ok(r.tokens.some((x) => x.file === "p/workflows/flow/workflow.md" && x.owner === "preserved"));
  });

  it("a plugin in its own folder keeps non-component folders even without a reference; a repo-root plugin does not", () => {
    const own = readPlugin(memTree(files), { root: "p" });
    assert.ok(own.preserved.some((p) => p.path === "p/unreferenced" && p.reason === "non-component-dir"));
    const atRoot = readPlugin(memTree({ ".claude-plugin/plugin.json": manifest({}), "docs/x.md": "x", ".github/w.yml": "x" }));
    assert.deepEqual(atRoot.preserved, []);
  });

  it("a reference that climbs out of the plugin root is reported, not followed", () => {
    const t = memTree({ "p/agents/a.md": "---\nname: a\n---\n${CLAUDE_PLUGIN_ROOT}/../secret/x", "secret/x": "s" });
    const r = readPlugin(t, { root: "p" });
    assert.ok(r.diagnostics.some((d) => d.code === "token-path-escapes"));
    assert.ok(!r.preserved.some((p) => p.path.includes("secret")));
  });

  it("skips binary files and does not follow a reference in a file it cannot read as text", () => {
    const t = memTree({ "p/agents/a.md": "---\nname: a\n---\n", "p/agents/blob.md": "---\nname: blob\n---\n\0${CLAUDE_PLUGIN_ROOT}/hidden/x" , "p/hidden/x": "x" });
    const r = readPlugin(t, { root: "p" });
    assert.deepEqual(r.tokens, []);
  });

  it("preserves the existing directory prefix of a dynamically assembled token path", () => {
    const t = memTree({
      "agents/a.md": "---\nname: a\n---\n${CLAUDE_PLUGIN_ROOT}/dyn/${name}/x.md",
      "dyn/actual/x.md": "resource",
    });
    const r = readPlugin(t);
    assert.ok(r.preserved.some((p) => p.path === "dyn" && p.reason === "token-reference"));
    assert.ok(r.diagnostics.some((d) => d.code === "dynamic-token-path"));
  });

  it("changes the content digest when a bundled script gains its executable bit", () => {
    const t = memTree({ "skills/a/SKILL.md": "---\nname: a\n---\n", "skills/a/run.sh": "echo ok" });
    const before = readPlugin(t).components.skills[0]!.digest;
    t.addFile("skills/a/run.sh", "echo ok", { mode: "100755" });
    assert.notEqual(readPlugin(t).components.skills[0]!.digest, before);
  });

  it("is deterministic: the same tree always yields the same result", () => {
    const a = JSON.stringify(readPlugin(memTree(files), { root: "p" }));
    const b = JSON.stringify(readPlugin(memTree(files), { root: "p" }));
    assert.equal(a, b);
  });
});
