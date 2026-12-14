import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installOpenCode, requireOpenCodePermissionVersion, statusOpenCode, uninstallOpenCode, type OpenCodeOptions } from "../src/opencode-native.ts";
import { support } from "../src/native.ts";
import type { Package, SourceResult } from "../src/schemas/catalog.ts";
import { isolateCache, makeRepo, tmp, withFakeOpenCode } from "./helpers.ts";

function fixture() {
  isolateCache();
  const repo = makeRepo({ "skill/SKILL.md": "first", "rule/r.md": "rule" });
  const commit = repo.commit("second", {});
  const component = (name: string, path: string, entry: string) => ({ name, path, realPath: path, entry, linked: false, fileCount: 1, digest: "a".repeat(64) });
  const pkg: Package = { type: "plugin", name: "example", format: "toolbox", root: "", version: null, versionSource: "commit", builtVersion: "v1", components: {
    skills: [{ type: "skill", ...component("example", "skill", "skill/SKILL.md") }], agents: [], rules: [{ type: "rule", ...component("r", "rule", "rule/r.md") }], hooks: [{ type: "hook", events: [], ...component("hook", "missing", "missing/file") }], outputStyles: [], mcp: [] }, extras: [], preserved: [], tokens: [], symlinks: [], requiresPlugins: [], diagnostics: [] };
  const source: SourceResult = { id: "source", repo: repo.url, kind: "toolbox", ref: "main", refKind: "branch", commit, packages: [pkg], external: [], diagnostics: [] };
  const project = realpathSync(tmp()); const o: OpenCodeOptions = { dir: project, project, scope: "project", name: "example" };
  return { repo, pkg, source, project, o, root: join(project, ".opencode") };
}
test("install, status, update and uninstall preserve unrelated JSONC", () => {
  const f = fixture(); mkdirSync(f.root); const config = join(f.root, "opencode.jsonc");
  writeFileSync(config, '{\n  // keep this\n  "theme": "dark",\n  "instructions": ["mine"],\n  "mcp": { "servers": { "other": { "type": "remote", "url": "https://example.com" } } }\n}\n');
  const first = installOpenCode(f.o, f); assert.deepEqual(first.unsupported, ["unsupported hook:hook"]);
  assert.equal(statusOpenCode(f.o).receipts[0]?.active, true);
  assert.deepEqual(installOpenCode(f.o, f).receipt, first.receipt);
  f.source.commit = f.repo.commit("update", { "skill/SKILL.md": "second" }); f.pkg.builtVersion = "v2";
  installOpenCode(f.o, f); assert.equal(readFileSync(join(f.root, "skills/example/SKILL.md"), "utf8"), "second");
  uninstallOpenCode(f.o); const result = readFileSync(config, "utf8"); assert.match(result, /\/\/ keep this/); assert.match(result, /"mine"/); assert.match(result, /"other"/); assert.equal(statusOpenCode(f.o).receipts.length, 0);
});
test("refuses unknown and edited files before mutation", () => {
  const f = fixture(); mkdirSync(join(f.root, "skills/example"), { recursive: true }); const path = join(f.root, "skills/example/SKILL.md"); writeFileSync(path, "unknown");
  assert.throws(() => installOpenCode(f.o, f), /already exists/); writeFileSync(path, "unknown");
  // Remove the unowned file so the install can claim it.
  requireRemove(path); installOpenCode(f.o, f); writeFileSync(path, "edited");
  assert.equal(statusOpenCode(f.o).receipts[0]?.active, false); assert.throws(() => uninstallOpenCode(f.o), /edited/); assert.equal(readFileSync(path, "utf8"), "edited");
});
import { rmSync as requireRemove } from "node:fs";

import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
test("concurrent OpenCode config edits survive install and uninstall", () => {
  for (const action of ["install", "uninstall"] as const) {
    const f = fixture(); mkdirSync(f.root);
    const config = join(f.root, "opencode.json");
    if (action === "uninstall") installOpenCode(f.o, f);
    const original = fs.writeFileSync;
    let injected = false;
    fs.writeFileSync = ((...args: any[]) => {
      (original as any)(...args);
      if (!injected && String(args[0]).startsWith(config + ".") && String(args[0]).endsWith(".tmp")) {
        injected = true;
        original(config, '{"theme":"concurrent-user-edit"}\n');
      }
    }) as typeof fs.writeFileSync;
    syncBuiltinESMExports();
    try {
      assert.throws(() => action === "install" ? installOpenCode(f.o, f) : uninstallOpenCode(f.o), /configuration changed concurrently/);
      assert.equal(injected, true);
      assert.match(readFileSync(config, "utf8"), /concurrent-user-edit/);
      assert.equal(fs.existsSync(join(f.root, ".distro/recovery.json")), true);
    } finally {
      fs.writeFileSync = original; syncBuiltinESMExports();
      requireRemove(f.project, { recursive: true, force: true }); requireRemove(f.repo.dir, { recursive: true, force: true });
    }
  }
});

test("permission hook files participate in OpenCode ownership lifecycle", () => withFakeOpenCode("opencode v2.4.1", () => {
  const f = fixture();
  f.source.commit = f.repo.commit("hook", { "guard/hook.yaml": "name: guard\ncontract: distro-deny-pass-v1\nevent: before-tool-call\nruntime: node\nentrypoint: check.cjs\nopencode: permission-v2\n", "guard/check.cjs": "console.log(JSON.stringify({decision:'pass'}));" });
  f.pkg.components.hooks = [{ type: "hook", name: "guard", path: "guard", realPath: "guard", entry: "guard/hook.yaml", linked: false, fileCount: 2, digest: "a".repeat(64), events: ["before-tool-call"] }];
  const install = installOpenCode(f.o, f);
  assert.deepEqual(install.unsupported, []);
  assert.equal(statusOpenCode(f.o).receipts[0]?.active, true);
  assert.match(readFileSync(join(f.root, "plugins/distro-example-guard.js"), "utf8"), /permission.hook/);
  uninstallOpenCode(f.o);
  assert.equal(fs.existsSync(join(f.root, "plugins/distro-example-guard.js")), false);
  assert.equal(statusOpenCode(f.o).receipts.length, 0);
}));


test("permission hooks require verified OpenCode 2.4.1 for support, install, and status", () => {
  const f = fixture();
  f.source.commit = f.repo.commit("hook version", { "guard/hook.yaml": "name: guard\ncontract: distro-deny-pass-v1\nevent: before-tool-call\nruntime: node\nentrypoint: check.cjs\nopencode: permission-v2\n", "guard/check.cjs": "console.log(JSON.stringify({decision:'pass'}));" });
  f.pkg.components.hooks = [{ type: "hook", name: "guard", path: "guard", realPath: "guard", entry: "guard/hook.yaml", linked: false, fileCount: 2, digest: "a".repeat(64), events: ["before-tool-call"] }];
  for (const version of ["opencode v1.19.5", "unknown", "opencode v3.0.0", "opencode v2.4.0", "opencode v2.5.0", "opencode v2.4.1-rc.1"]) withFakeOpenCode(version, () => {
    assert.equal(support(f.source, f.pkg, "opencode").supported, false);
    assert.throws(() => installOpenCode(f.o, f), /require OpenCode 2\.4\.1/);
  });
  const oldPath = process.env.PATH; process.env.PATH = tmp("distro-no-opencode-");
  try { assert.throws(() => requireOpenCodePermissionVersion(["plugins/distro-probe-guard.js"]), /version probe failed/); }
  finally { process.env.PATH = oldPath; }
  withFakeOpenCode("opencode v2.4.1", () => { installOpenCode(f.o, f); assert.equal(statusOpenCode(f.o).receipts[0]?.active, true); });
  withFakeOpenCode("opencode v1.19.5", () => { assert.equal(statusOpenCode(f.o).receipts[0]?.active, false); uninstallOpenCode(f.o); });
});
