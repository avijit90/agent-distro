import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { buildCatalog } from "../src/catalog.ts";
import { openTree } from "../src/git.ts";
import { realpath } from "../src/tree.ts";
import { readToolbox } from "../src/readers/toolbox.ts";
import { catalogSchema } from "../src/schemas/catalog.ts";
import { sourcesFileSchema } from "../src/schemas/sources.ts";
import { type Snapshot, record } from "../src/snapshot.ts";
import { ROOT, codes, isolateCache, memTree, skillMd, snapshot } from "./helpers.ts";
import { normalizeSource } from "../src/normalize.ts";
import type { Source } from "../src/schemas/sources.ts";

const COMMIT = "9e2a81dffabde655f5b69aca3c649e9bfe8e2306";
const CONVERTED = "f5e42baa7dbe4f8c049e90b3cfb6d37f6440e21f";
const source = { ...sourcesFileSchema.parse(parse(readFileSync(join(ROOT, "sources.yaml"), "utf8"))).sources.find((s) => s.id === "agent-toolbox")!, ref: COMMIT };

function toolboxCatalog() {
  const lock = { version: 1 as const, locked: [{ source: "agent-toolbox", repo: source.repo, ref: COMMIT, refKind: "commit" as const, commit: COMMIT }] };
  return buildCatalog({ version: 1, sources: [source] }, lock, { trees: () => snapshot("agent-toolbox-9e2a81d") });
}
const pkg = (name: string) => toolboxCatalog().sources[0]!.packages.find((p) => p.name === name)!;

describe("agent-toolbox at the locked snapshot 9e2a81d", () => {
  it("normalizes into exactly the three marketplace plugins", () => {
    const cat = toolboxCatalog();
    catalogSchema.parse(cat);
    assert.equal(cat.ok, true);
    assert.deepEqual(cat.sources[0]!.packages.map((p) => p.name), ["authoring-kit", "standard-docs", "workspace-kit"]);
    assert.ok(cat.sources[0]!.packages.every((p) => p.format === "toolbox"));
  });

  it("the manifests carry no version, so the version is derived from the commit and never invented upstream", () => {
    for (const p of toolboxCatalog().sources[0]!.packages) {
      assert.equal(p.version, null);
      assert.equal(p.versionSource, "commit");
      assert.equal(p.builtVersion, "0.0.0+g9e2a81d");
      assert.equal(p.passthrough?.version, undefined);
    }
  });

  it("component counts match each plugin.yaml, with the retired workflows read as skills", () => {
    const snap = snapshot("agent-toolbox-9e2a81d");
    for (const name of ["authoring-kit", "standard-docs", "workspace-kit"]) {
      const listed: string[] = parse(snap.read(`components/plugins/${name}/plugin.yaml`).toString()).components;
      const byDir = (d: string) => listed.filter((c) => c.startsWith(`components/${d}/`)).length;
      const p = pkg(name);
      assert.equal(p.components.skills.length, byDir("skills") + byDir("workflows"), `${name} skills + workflows-as-skills`);
      assert.equal(p.components.agents.length, byDir("agents"), `${name} agents`);
      assert.equal(p.extras.length, byDir("commands"), `${name} commands as extras`);
      assert.equal(p.components.skills.length + p.components.agents.length + p.extras.length, listed.length, `${name} lists nothing that was dropped`);
    }
    assert.deepEqual([pkg("authoring-kit"), pkg("standard-docs"), pkg("workspace-kit")].map((p) => p.components.skills.length), [2, 2, 13]);
  });

  it("workspace-kit: three agents, and its three commands are extras of kind command (there is no commands type)", () => {
    const p = pkg("workspace-kit");
    assert.deepEqual(p.components.agents.map((a) => a.name), ["workspace-creator", "workspace-explorer", "workspace-maintainer"]);
    assert.deepEqual(p.extras.map((e) => `${e.kind}/${e.name}`), ["command/workspace-creator", "command/workspace-explorer", "command/workspace-maintainer"]);
    assert.ok(p.extras.every((e) => e.origin === "portable" && e.files.length > 0 && e.entry?.endsWith("/command.md")));
    assert.deepEqual(p.extras[0]!.dependsOn, ["components/agents/workspace-creator"]);
  });

  it("workflows are skills, not extras and not a bare supporting folder", () => {
    for (const p of toolboxCatalog().sources[0]!.packages) {
      assert.ok(!p.extras.some((e) => e.kind === "workflow"));
      assert.ok(!p.passthrough?.preserved.some((x) => x.reason === "non-component-dir" && !x.path.endsWith("/workflows")) );
    }
    const wf = pkg("workspace-kit").components.skills.find((s) => s.legacy === "workflow")!;
    assert.equal(wf.name, "workspace-lifecycle");
    assert.equal(wf.entry, "components/workflows/workspace-lifecycle/workflow.md");
    assert.equal(wf.dependsOn?.length, 12);
    const sd = pkg("standard-docs").components.skills;
    assert.deepEqual(sd.map((s) => s.legacy), [undefined, "workflow"]);
    assert.ok(sd[1]!.fileCount > 30, "the bundled upstream material travels with the converted skill");
    assert.ok(pkg("standard-docs").diagnostics.some((d) => d.code === "legacy-workflow-name-collision"));
  });

  it("every depends_on is satisfied inside the plugin's own component list (dependency closure preserved)", () => {
    for (const p of toolboxCatalog().sources[0]!.packages) {
      assert.deepEqual(p.diagnostics.filter((d) => d.code.startsWith("dependency")), [], p.name);
      const inPlugin = new Set([...p.components.skills, ...p.components.agents].map((c) => c.path));
      for (const c of [...p.components.skills, ...p.components.agents]) for (const d of c.dependsOn ?? []) assert.ok(inPlugin.has(d), `${p.name}: ${c.path} -> ${d}`);
    }
  });

  it("portable components carry no host tokens outside their adapters/ folders", () => {
    for (const p of toolboxCatalog().sources[0]!.packages) {
      assert.deepEqual(p.diagnostics.filter((d) => d.code === "native-token-in-portable-component"), []);
      assert.ok(p.tokens.every((t) => t.file.split("/").includes("adapters")), p.name);
    }
  });

  it("the Claude adapter is kept for passthrough and agrees with the portable source", () => {
    for (const p of toolboxCatalog().sources[0]!.packages) {
      assert.equal(p.passthrough?.target, "claude-code");
      assert.equal(p.passthrough?.root, `adapters/claude/plugins/${p.name}`);
      assert.deepEqual(p.diagnostics.filter((d) => d.code.includes("drift")), [], p.name);
    }
    const c = pkg("workspace-kit").passthrough!.counts;
    assert.deepEqual([c.skills, c.agents, c.commands], [12, 3, 3]);
    assert.equal(pkg("authoring-kit").passthrough!.counts.skills, 2);
  });

  it("adapter skills are symlinks into components/; the real location and linkage are recorded", () => {
    const snap = snapshot("agent-toolbox-9e2a81d");
    assert.equal(snap.entry("adapters/claude/plugins/standard-docs/skills/standard-docs")?.type, "symlink");
    const adapterOnly = readToolbox({ tree: snap, root: "" }).packages.find((p) => p.name === "standard-docs")!;
    assert.ok(adapterOnly.passthrough);
    // read the adapter directly through the Claude reader to see the link
    return import("../src/readers/claude.ts").then(({ readClaudePlugin }) => {
      const r = readClaudePlugin({ tree: snap, root: "adapters/claude/plugins/standard-docs", fallbackName: "standard-docs", atMarketplaceRoot: false });
      const s = r.components.skills[0]!;
      assert.equal(s.path, "adapters/claude/plugins/standard-docs/skills/standard-docs");
      assert.equal(s.realPath, "components/skills/standard-docs");
      assert.equal(s.linked, true);
      assert.deepEqual(codes(r.diagnostics, "error"), []);
    });
  });

  it("records every ${CLAUDE_PLUGIN_ROOT} reference in the workspace-kit adapter and keeps the workflows/ folder they point at", () => {
    const pt = pkg("workspace-kit").passthrough!;
    assert.equal(pt.tokens.length, 90);
    assert.ok(pt.tokens.every((t) => t.token === "CLAUDE_PLUGIN_ROOT" && t.form === "braced"));
    const files = new Set(pt.tokens.map((t) => t.file));
    assert.deepEqual([...files].sort(), [
      ...["agents", "commands"].flatMap((d) => ["workspace-creator", "workspace-explorer", "workspace-maintainer"].map((n) => `adapters/claude/plugins/workspace-kit/${d}/${n}.md`)),
    ].sort());
    assert.ok(pt.tokens.some((t) => t.suffix === "/workflows/workspace-lifecycle/workflow.md"));
    const kept = pt.preserved.find((x) => x.path === "adapters/claude/plugins/workspace-kit/workflows")!;
    assert.equal(kept.reason, "token-reference");
    assert.ok(kept.fileCount >= 16);
    assert.ok(kept.referencedBy.includes("agent:workspace-creator"));
    // every reference names a path that exists at the plugin root (through the in-repo links the adapter uses)
    const snap = snapshot("agent-toolbox-9e2a81d");
    for (const t of pt.tokens) {
      if (!t.suffix || !/\.(md|json|py)$/.test(t.suffix)) continue;
      const r = realpath(snap, `adapters/claude/plugins/workspace-kit${t.suffix}`);
      assert.ok(r.ok, `${t.suffix} resolves`);
    }
  });

  it("standard-docs keeps its workflows/ folder even though nothing there is referenced by a path variable", () => {
    const pt = pkg("standard-docs").passthrough!;
    assert.deepEqual(pt.preserved.map((p) => [p.path, p.reason]), [["adapters/claude/plugins/standard-docs/workflows", "non-component-dir"]]);
    assert.ok(pt.preserved[0]!.fileCount > 30);
  });

  it("is reproducible: reading the same commit twice gives identical output", () => {
    assert.equal(JSON.stringify(toolboxCatalog()), JSON.stringify(toolboxCatalog()));
  });

  it("plugins outside the configured list (lgtm, telegram-tower, principal-engineer-eval) are not catalogued", () => {
    const snap = snapshot("agent-toolbox-9e2a81d");
    assert.ok(snap.entry("components/plugins/lgtm/plugin.yaml"));
    assert.ok(!toolboxCatalog().sources[0]!.packages.some((p) => ["lgtm", "telegram-tower", "principal-engineer-eval"].includes(p.name)));
    const all = readToolbox({ tree: snap, root: "" });
    assert.ok(all.packages.length >= 6);
    const lgtm = all.packages.find((p) => p.name === "lgtm")!;
    assert.equal(lgtm.components.hooks.length, 1);
    assert.deepEqual(lgtm.components.hooks[0]!.events, ["before-tool-call"]);
    const style = all.packages.find((p) => p.name === "principal-engineer-eval")!;
    assert.equal(style.components.outputStyles.length, 2, "output styles stay a core type; whether a target can use them is a placement question");
  });

  it("asking for a plugin that does not exist is an error", () => {
    const src: Source = { ...source, plugins: ["standard-docs", "nope"] };
    const r = normalizeSource(src, { source: "agent-toolbox", repo: "x", ref: COMMIT, refKind: "commit", commit: COMMIT }, snapshot("agent-toolbox-9e2a81d"));
    assert.ok(r.diagnostics.some((d) => d.code === "plugin-not-found" && d.severity === "error"));
  });
});

// ---- the layout after workflows become skills --------------------------------------------------------

function futureToolbox(extra: Record<string, string | { link: string }> = {}) {
  return memTree({
    ".claude-plugin/marketplace.json": JSON.stringify({ name: "tb", plugins: [{ name: "docs", source: "./adapters/claude/plugins/docs" }] }),
    "components/plugins/docs/plugin.yaml": "name: docs\ndescription: Docs\ncomponents:\n  - components/skills/docs-writer\n  - components/skills/docs-flow\n  - components/agents/reviewer\n  - components/commands/go\n",
    "components/skills/docs-writer/SKILL.md": skillMd("docs-writer"),
    "components/skills/docs-flow/SKILL.md": "---\nname: docs-flow\ndescription: the former workflow\ndepends_on:\n  - components/skills/docs-writer\n---\n",
    "components/skills/docs-flow/references/step.md": "step",
    "components/agents/reviewer/agent.md": "---\nname: reviewer\ndescription: r\ndepends_on: components/skills/docs-flow\n---\n",
    "components/commands/go/command.md": "---\nname: go\ndescription: run it\ndepends_on: components/skills/docs-flow\n---\n",
    "adapters/claude/plugins/docs/.claude-plugin/plugin.json": JSON.stringify({ name: "docs" }),
    "adapters/claude/plugins/docs/skills/docs-writer": { link: "../../../../../components/skills/docs-writer" },
    "adapters/claude/plugins/docs/skills/docs-flow": { link: "../../../../../components/skills/docs-flow" },
    "adapters/claude/plugins/docs/agents/reviewer.md": "---\nname: reviewer\n---\nUse skill docs-flow.\n",
    "adapters/claude/plugins/docs/commands/go.md": "---\ndescription: run it\n---\n",
    ...extra,
  });
}

describe("agent-toolbox layout after workflows are converted to skills", () => {
  it("reads the actual committed migration, including the single merged standard-docs skill", () => {
    const src = { ...source, ref: CONVERTED };
    const lock = { version: 1 as const, locked: [{ source: src.id, repo: src.repo, ref: CONVERTED, refKind: "commit" as const, commit: CONVERTED }] };
    const cat = buildCatalog({ version: 1, sources: [src] }, lock, { trees: () => snapshot("agent-toolbox-f5e42ba") });
    catalogSchema.parse(cat);
    assert.equal(cat.ok, true);
    assert.deepEqual(cat.sources[0]!.packages.map((p) => [p.name, p.components.skills.length]), [["authoring-kit", 2], ["standard-docs", 1], ["workspace-kit", 13]]);
    for (const p of cat.sources[0]!.packages) {
      assert.ok(p.components.skills.every((s) => !s.legacy && s.entry?.endsWith("SKILL.md")));
      assert.ok(!p.extras.some((e) => e.kind === "workflow"));
      assert.ok(!p.diagnostics.some((d) => d.code === "duplicate-component" || d.code.includes("drift")));
    }
  });
  it("needs no workflows/ support: former workflows are ordinary skills, nothing is preserved or flagged legacy", () => {
    const r = readToolbox({ tree: futureToolbox(), root: "" });
    assert.deepEqual(r.diagnostics, []);
    const p = r.packages[0]!;
    assert.deepEqual(p.components.skills.map((s) => [s.name, s.legacy]), [["docs-flow", undefined], ["docs-writer", undefined]]);
    assert.equal(p.components.skills[0]!.dependsOn?.[0], "components/skills/docs-writer");
    assert.deepEqual(p.extras.map((e) => e.kind), ["command"]);
    assert.deepEqual(p.diagnostics, []);
    assert.deepEqual(p.passthrough?.preserved, []);
    assert.deepEqual(p.passthrough?.counts, { skills: 2, agents: 1, hooks: 0, mcp: 0, outputStyles: 0, commands: 1, preserved: 0 });
  });

  it("a dependency that plugin.yaml does not list is flagged; one that does not exist is an error", () => {
    const t = futureToolbox({
      "components/plugins/docs/plugin.yaml": "name: docs\ncomponents:\n  - components/skills/docs-flow\n",
    });
    const p = readToolbox({ tree: t, root: "" }).packages[0]!;
    assert.ok(p.diagnostics.some((d) => d.code === "dependency-not-in-plugin" && d.severity === "error"));
    const t2 = futureToolbox({ "components/skills/docs-flow/SKILL.md": "---\nname: docs-flow\ndepends_on: components/skills/ghost\n---\n" });
    assert.ok(readToolbox({ tree: t2, root: "" }).packages[0]!.diagnostics.some((d) => d.code === "dependency-missing" && d.severity === "error"));
  });

  it("flags adapter drift when the generated adapter no longer matches plugin.yaml", () => {
    const t = futureToolbox();
    // the adapter forgets the docs-flow skill
    const files: Record<string, string | { link: string }> = {};
    for (const e of t.entries()) {
      if (e.path === "adapters/claude/plugins/docs/skills/docs-flow") continue;
      if (e.type === "file") files[e.path] = t.read(e.path).toString();
      else if (e.type === "symlink") files[e.path] = { link: e.target! };
    }
    const p = readToolbox({ tree: memTree(files), root: "" }).packages[0]!;
    assert.ok(p.diagnostics.some((d) => d.code === "adapter-drift" && /docs-flow/.test(d.message)));
  });

  it("diagnoses malformed YAML entry metadata without losing the remaining components", () => {
    const t = futureToolbox({
      "components/plugins/docs/plugin.yaml": "name: docs\ncomponents:\n  - components/hooks/broken\n  - components/skills/docs-writer\n",
      "components/hooks/broken/hook.yaml": "event: [unclosed",
    });
    const p = readToolbox({ tree: t, root: "" }).packages[0]!;
    assert.equal(p.components.hooks.length, 0);
    assert.equal(p.components.skills[0]!.name, "docs-writer");
    assert.ok(p.diagnostics.some((d) => d.code === "entry-invalid" && d.severity === "error"));
  });

  it("refuses duplicate component paths, including two paths to the same in-repo target", () => {
    for (const second of ["./components/skills/docs-writer", "components/skills/alias"]) {
      const t = futureToolbox({
        "components/plugins/docs/plugin.yaml": `name: docs\ncomponents:\n  - components/skills/docs-writer\n  - ${second}\n`,
        "components/skills/alias": { link: "docs-writer" },
      });
      const p = readToolbox({ tree: t, root: "" }).packages[0]!;
      assert.equal(p.components.skills.length, 1);
      assert.ok(p.diagnostics.some((d) => d.code === "duplicate-component" && d.severity === "error"));
    }
  });

  it("rejects component entries in plugin.yaml that escape the repo, leave components/, or point at nothing", () => {
    const t = futureToolbox({
      "components/plugins/docs/plugin.yaml": "name: docs\ncomponents:\n  - ../outside/skills/x\n  - src/other/thing\n  - components/skills/ghost\n  - components/skills/docs-writer\n",
    });
    const p = readToolbox({ tree: t, root: "" }).packages[0]!;
    assert.deepEqual(codes(p.diagnostics, "error"), ["component-missing", "component-path-invalid", "escapes-root"]);
    assert.equal(p.components.skills.length, 1);
  });

  it("refuses a component folder that is a symlink out of the repository", () => {
    const t = futureToolbox({ "components/skills/docs-writer": { link: "../../../../elsewhere" } });
    const p = readToolbox({ tree: t, root: "" }).packages[0]!;
    assert.ok(p.diagnostics.some((d) => d.severity === "error" && /component-missing/.test(d.code)));
    assert.ok(!p.components.skills.some((s) => s.name === "docs-writer"));
  });

  it("a symlink inside a component that escapes the repo is an error and is excluded", () => {
    const t = futureToolbox({ "components/skills/docs-flow/leak": { link: "../../../../../../etc/passwd" } });
    const p = readToolbox({ tree: t, root: "" }).packages[0]!;
    assert.ok(p.diagnostics.some((d) => d.severity === "error" && d.code.includes("symlink")));
    assert.ok(p.symlinks.some((s) => s.status === "escapes-root"));
    assert.equal(p.components.skills.find((s) => s.name === "docs-flow")!.fileCount, 2);
  });

  it("unknown component folders become extras of a kind named after the folder, with a warning", () => {
    const t = futureToolbox({
      "components/plugins/docs/plugin.yaml": "name: docs\ncomponents:\n  - components/skills/docs-writer\n  - components/themes/dark\n",
      "components/themes/dark/theme.json": "{}",
    });
    const p = readToolbox({ tree: t, root: "" }).packages[0]!;
    assert.deepEqual(p.extras.map((e) => `${e.kind}/${e.name}`), ["theme/dark"]);
    assert.ok(p.diagnostics.some((d) => d.code === "unknown-component-type"));
  });
});

describe("agent-toolbox over real git (DISTRO_LIVE=1)", { skip: process.env.DISTRO_LIVE !== "1" }, () => {
  isolateCache();
  it("the committed snapshot matches the real tree at 9e2a81d, and normalizing the real tree equals normalizing the snapshot", () => {
    const real = record(openTree(source.repo, COMMIT), source.repo);
    const saved = JSON.parse(readFileSync(join(ROOT, "test/fixtures/snapshots/agent-toolbox-9e2a81d.json"), "utf8")) as Snapshot;
    assert.deepEqual(real, saved);
    const lock = { version: 1 as const, locked: [{ source: "agent-toolbox", repo: source.repo, ref: COMMIT, refKind: "commit" as const, commit: COMMIT }] };
    assert.deepEqual(buildCatalog({ version: 1, sources: [source] }, lock), toolboxCatalog());
  });
  it("the real converted toolbox commit matches its recorded migration fixture", () => {
    const saved = JSON.parse(readFileSync(join(ROOT, "test/fixtures/snapshots/agent-toolbox-f5e42ba.json"), "utf8")) as Snapshot;
    assert.deepEqual(record(openTree(source.repo, CONVERTED), source.repo), saved);
  });
});
