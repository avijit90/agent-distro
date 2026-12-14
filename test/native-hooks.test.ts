import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { nativeHookPlan, writeNativeHooks } from "../src/native-hooks.ts";
import { normalizeSource } from "../src/normalize.ts";
import { memTree } from "./helpers.ts";
const commit = "1".repeat(40);
function fixture() {
  const tree = memTree({ ".claude-plugin/plugin.json": '{"name":"example"}', "components/hooks/guard/hook.yaml": "contract: distro-deny-pass-v1\nevent: before-tool-call\nruntime: node\nentrypoint: check.cjs\n", "components/hooks/guard/check.cjs": "const x=JSON.parse(require('fs').readFileSync(0,'utf8')); if(x.input.command==='bad') console.log(JSON.stringify({decision:'deny',reason:'no'})); else if(x.input.command==='error') process.exit(1); else if(x.input.command==='malformed') console.log('bad'); else console.log(JSON.stringify({decision:'pass'}));" }, commit);
  const source = normalizeSource({ id:"test", repo:"fixture", kind:"claude-plugin", ref:commit }, { source:"test", repo:"fixture", ref:commit, refKind:"commit", commit }, tree);
  const pkg = source.packages[0]!;
  pkg.components.hooks.push({ type:"hook", name:"guard", path:"components/hooks/guard", realPath:"components/hooks/guard", entry:"components/hooks/guard/hook.yaml", linked:false, fileCount:2, digest:"a".repeat(64), events:["before-tool-call"] });
  return { tree, pkg };
}
test("native wrappers deny, pass, and fail closed on invalid input or hook errors", () => {
  for (const target of ["claude-code", "codex"] as const) {
    const { tree, pkg } = fixture(); const dir = mkdtempSync(join(tmpdir(),"distro-native-hooks-"));
    try {
      const plugin = join(dir,"plugin"); mkdirSync(plugin);
      writeNativeHooks(tree, nativeHookPlan(tree, pkg, "", target), plugin, target);
      const config = JSON.parse(readFileSync(join(plugin,"hooks/hooks.json"),"utf8"));
      assert.match(config.hooks.PreToolUse[0].hooks[0].command, target === "codex" ? /\$\{PLUGIN_ROOT\}/ : /\$\{CLAUDE_PLUGIN_ROOT\}/);
      const run = (input: string) => execFileSync(process.execPath, [join(plugin,".distro-hooks/run.cjs"), "guard", "check.cjs"], { input, encoding:"utf8" }).trim();
      const invoke = (command: string) => run(JSON.stringify({ tool_name:"Bash", tool_input:{ command } }));
      assert.equal(invoke("ok"), "");
      assert.equal(JSON.parse(invoke("bad")).hookSpecificOutput.permissionDecisionReason, "no");
      for (const response of [invoke("error"), invoke("malformed"), run("bad input")]) assert.equal(JSON.parse(response).hookSpecificOutput.permissionDecision, "deny");
    } finally { rmSync(dir,{recursive:true,force:true}); }
  }
});
test("unsupported contracts, invalid paths and existing native hooks are refused", () => {
  const { tree, pkg } = fixture();
  tree.addFile("components/hooks/guard/hook.yaml", "contract: lgtm\nrequirements: [resolved-deny-rule-snapshot]\n");
  assert.throws(() => nativeHookPlan(tree,pkg,"","codex"), /unsupported hook/);
  tree.addFile("components/hooks/guard/hook.yaml", "contract: distro-deny-pass-v1\nevent: before-tool-call\nruntime: node\nentrypoint: ../other.cjs\n");
  assert.throws(() => nativeHookPlan(tree,pkg,"","codex"), /invalid portable hook entrypoint/);
  tree.addFile("components/hooks/guard/hook.yaml", "contract: distro-deny-pass-v1\nevent: before-tool-call\nruntime: node\nentrypoint: $(touch-unsafe).cjs\n");
  assert.throws(() => nativeHookPlan(tree,pkg,"","codex"), /invalid portable hook entrypoint/);
  tree.addFile("hooks/hooks.json", "{}");
  assert.throws(() => nativeHookPlan(tree,pkg,"","claude-code"), /already exists/);
});


test("Codex refuses a portable manifest with explicit OpenAI hook configuration", () => {
  const { tree, pkg } = fixture();
  tree.addFile("plugin.json", JSON.stringify({ name: "example", extensions: { "com.openai": { hooks: "./custom.json" } } }));
  assert.throws(() => nativeHookPlan(tree, pkg, "", "codex"), /already exists/);
  assert.equal(nativeHookPlan(tree, pkg, "", "claude-code").length, 1);
});
