import { mkdirSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { parse } from "yaml";
import { materialize } from "./materialize.ts";
import { realpath, type SourceTree } from "./tree.ts";
import type { Package } from "./schemas/catalog.ts";

interface Hook { name: string; root: string; entry: string }
/** Reject contracts that need policy context or would override existing native hooks. */
export function nativeHookPlan(tree: SourceTree, pkg: Package, nativeRoot: string, target: "claude-code" | "codex"): Hook[] {
  if (!pkg.components.hooks.length) return [];
  const at = (p: string) => nativeRoot ? `${nativeRoot}/${p}` : p;
  if (tree.entry(at("hooks/hooks.json")) || tree.entry(at(".distro-hooks"))) throw new Error("native hook configuration already exists");
  for (const manifest of [".claude-plugin/plugin.json", ...(target === "codex" ? [".codex-plugin/plugin.json"] : [])]) {
    const entry = realpath(tree, at(manifest));
    if (entry.ok && entry.entry.type === "file") {
      const value = JSON.parse(tree.read(entry.path).toString("utf8")) as Record<string, unknown>;
      if (value.hooks !== undefined) throw new Error("native hook configuration already exists");
    }
  }
  if (target === "codex") {
    const portableManifest = realpath(tree, at("plugin.json"));
    if (portableManifest.ok && portableManifest.entry.type === "file") {
      const value = JSON.parse(tree.read(portableManifest.path).toString("utf8")) as { extensions?: { "com.openai"?: { hooks?: unknown } } };
      if (value.extensions?.["com.openai"]?.hooks !== undefined) throw new Error("native hook configuration already exists");
    }
  }
  const seen = new Set<string>();
  return pkg.components.hooks.map((hook) => {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(hook.name) || seen.has(hook.name)) throw new Error(`unsafe or duplicate hook name: ${hook.name}`);
    seen.add(hook.name);
    const root = realpath(tree, hook.path);
    const manifest = hook.entry && realpath(tree, hook.entry);
    if (!root.ok || root.entry.type !== "dir" || !manifest || !manifest.ok || manifest.entry.type !== "file" || !manifest.path.startsWith(root.path + "/")) throw new Error(`unsupported hook:${hook.name}`);
    const doc = parse(tree.read(manifest.path).toString("utf8")) as Record<string, unknown> | null;
    if (!doc || typeof doc !== "object" || doc.contract !== "distro-deny-pass-v1" || (doc.requirements !== undefined && (!Array.isArray(doc.requirements) || doc.requirements.length))) throw new Error(`unsupported hook:${hook.name}`);
    if (doc.event !== "before-tool-call" || doc.runtime !== "node" || typeof doc.entrypoint !== "string") throw new Error(`invalid portable hook manifest: ${hook.name}`);
    const entry = doc.entrypoint.replace(/^\.\//, "");
    if (!entry || entry.split("/").some((x) => !/^[a-zA-Z0-9_.-]+$/.test(x) || x === "." || x === "..") || !/\.(?:cjs|mjs|js)$/.test(entry)) throw new Error(`invalid portable hook entrypoint: ${hook.name}`);
    const file = realpath(tree, `${root.path}/${entry}`);
    if (!file.ok || file.entry.type !== "file" || !file.path.startsWith(root.path + "/")) throw new Error(`portable hook entrypoint escapes component: ${hook.name}`);
    return { name: hook.name, root: root.path, entry };
  });
}

export function writeNativeHooks(tree: SourceTree, plan: Hook[], plugin: string, target: "claude-code" | "codex"): void {
  if (!plan.length) return;
  const dest = join(plugin, ".distro-hooks"); mkdirSync(dest);
  for (const hook of plan) materialize(tree, hook.root, join(dest, hook.name));
  const wrapper = `const fs = require("node:fs");\nconst { execFileSync } = require("node:child_process");\nconst path = require("node:path");\nconst deny = (reason) => console.log(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:reason}}));\ntry {\n const data = JSON.parse(fs.readFileSync(0,"utf8"));\n if (!data || typeof data.tool_name !== "string" || !data.tool_input || typeof data.tool_input !== "object" || Array.isArray(data.tool_input)) throw Error("invalid input");\n const script = path.join(__dirname, process.argv[2], process.argv[3]);\n const output = execFileSync("node",[script],{input:JSON.stringify({tool:data.tool_name,input:data.tool_input}),encoding:"utf8",timeout:3000,maxBuffer:65536,stdio:["pipe","pipe","pipe"]});\n const result = JSON.parse(output);\n if (!result || typeof result !== "object" || Array.isArray(result) || !["pass","deny"].includes(result.decision) || (result.reason !== undefined && typeof result.reason !== "string")) throw Error("invalid response");\n if (result.decision === "deny") deny(result.reason || "Blocked by portable hook");\n} catch { deny("Portable hook failed or returned invalid output"); }\n`;
  writeFileSync(join(dest, "run.cjs"), wrapper, { flag: "wx" });
  const rootVariable = target === "claude-code" ? "CLAUDE_PLUGIN_ROOT" : "PLUGIN_ROOT";
  const hooks = plan.map((hook) => ({ type: "command", command: `node "\${${rootVariable}}/.distro-hooks/run.cjs" ${JSON.stringify(hook.name)} ${JSON.stringify(hook.entry)}`, timeout: 5 }));
  mkdirSync(join(plugin, "hooks"), { recursive: true });
  writeFileSync(join(plugin, "hooks/hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks }] } }, null, 2) + "\n", { flag: "wx" });
}
