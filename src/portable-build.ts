import { isAbsolute, join as hostJoin, posix } from "node:path";
import { parse, stringify } from "yaml";
import { openTree } from "./git.ts";
import { realpath, walkFiles, type SourceTree } from "./tree.ts";
import { resolveWithin } from "./paths.ts";
import type { Package, SourceResult } from "./schemas/catalog.ts";

export interface PortablePlan { files: { path: string; content: Buffer; mode: number }[]; unsupported: string[]; configuration: Record<string, unknown> }

/** Pi's native installer contributes rules separately to AGENTS.md. */
export function installedUnsupported(plan: PortablePlan, pkg: Package, target: "opencode" | "pi"): string[] {
  return target === "pi" ? plan.unsupported.filter((item) => !pkg.components.rules.some((r) => item === `unsupported rule:${r.name}`)) : plan.unsupported;
}

function safePath(path: string): string {
  if (!path || path.split("/").some((s) => !s || s === "." || s === "..") || resolveWithin("", path) !== path) throw new Error(`unsafe path: ${path}`);
  return path;
}
function name(value: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value)) throw new Error(`unsafe component name: ${value}`);
  return value;
}
function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Plan files and configuration only. The caller owns all writes and native installation. */
export function planPortable(source: SourceResult, pkg: Package, target: "opencode" | "pi", installRoot: string, tree: SourceTree = openTree(source.repo, source.commit)): PortablePlan {
  if (!isAbsolute(installRoot)) throw new Error("installRoot must be absolute");
  if (pkg.requiresPlugins.length) throw new Error(`unresolved plugin dependencies: ${pkg.requiresPlugins.join(", ")}`);
  const files = new Map<string, { path: string; content: Buffer; mode: number }>();
  const unsupported: string[] = [];
  const configuration: Record<string, unknown> = {};
  const all = Object.values(pkg.components).flat();
  const roots = new Set(all.map((c) => safePath(c.path)));
  for (const c of all) for (const dep of c.dependsOn ?? []) {
    const p = safePath(dep.replace(/^\.\//, ""));
    if (!roots.has(p) || !realpath(tree, p).ok) throw new Error(`missing dependency ${dep} for ${c.name}`);
  }
  for (const e of pkg.extras) for (const dep of e.dependsOn ?? []) {
    const p = safePath(dep.replace(/^\.\//, ""));
    if (!roots.has(p) || !realpath(tree, p).ok) throw new Error(`missing dependency ${dep} for ${e.name}`);
  }
  function add(path: string, content: Buffer | string, mode = 0o644): void {
    safePath(path);
    if ([...files.keys()].some((p) => p === path || p.startsWith(path + "/") || path.startsWith(p + "/"))) throw new Error(`file collision: ${path}`);
    files.set(path, { path, content: Buffer.from(content), mode });
  }
  function copy(src: string, dest: string, renameEntry?: { from: string; to: string }): void {
    safePath(src); safePath(dest);
    const r = realpath(tree, src);
    if (!r.ok) throw new Error(`invalid source ${src}: ${r.message}`);
    if (r.entry.type === "file") { add(dest, tree.read(r.path), r.entry.mode === "100755" ? 0o755 : 0o644); return; }
    if (r.entry.type !== "dir") throw new Error(`invalid source ${src}`);
    const walked = walkFiles(tree, r.path);
    if (walked.issues.length) throw new Error(`unsafe source ${src}: ${walked.issues.map((i) => i.message).join("; ")}`);
    for (const f of walked.files) add(`${dest}/${renameEntry && f.rel === renameEntry.from ? renameEntry.to : f.rel}`, tree.read(f.real), tree.entry(f.real)?.mode === "100755" ? 0o755 : 0o644);
  }
  const skillNames = new Set<string>();
  for (const skill of pkg.components.skills) {
    name(skill.name);
    if (skillNames.has(skill.name)) throw new Error(`skill name collision: ${skill.name}`);
    skillNames.add(skill.name);
    const r = realpath(tree, safePath(skill.path));
    if (!r.ok || r.entry.type !== "dir" || !skill.entry) throw new Error(`invalid skill ${skill.name}`);
    const entry = safePath(skill.entry);
    const rel = posix.relative(r.path, entry);
    if (!rel || rel.startsWith("../") || rel.includes("/")) throw new Error(`invalid skill entry: ${entry}`);
    // Reuse the same commit's opaque resource packaging when its portable
    // procedure is byte-identical. Nested vendored SKILL.md files must not
    // become independent public skills on another recursively scanning host.
    const prefix = pkg.format === "toolbox" ? pkg.root.slice(0, pkg.root.lastIndexOf("components/plugins/")) : "";
    const archived = `${prefix}adapters/codex/plugins/${pkg.name}/skills/${skill.name}`;
    const archivedEntry = realpath(tree, `${archived}/SKILL.md`);
    const archivedZip = realpath(tree, `${archived}/upstream.zip`);
    if (pkg.format === "toolbox" && archivedEntry.ok && archivedEntry.entry.type === "file" && archivedZip.ok && tree.read(archivedEntry.path).equals(tree.read(entry))) copy(archived, `skills/${skill.name}`);
    else copy(skill.path, `skills/${skill.name}`, rel === "SKILL.md" ? undefined : { from: rel, to: "SKILL.md" });
  }
  const mappings = [
    ...pkg.components.skills.map((s) => ({ source: safePath(s.realPath), dest: `skills/${name(s.name)}` })),
    ...pkg.components.agents.map((a) => ({ source: safePath(a.realPath), dest: `resources/agents/${name(a.name)}` })),
  ];
  for (const agent of pkg.components.agents) {
    name(agent.name);
    if (target === "pi") { unsupported.push(`unsupported agent:${agent.name}`); continue; }
    if (!agent.entry) throw new Error(`missing agent entry: ${agent.name}`);
    const entry = realpath(tree, safePath(agent.entry));
    if (!entry.ok || entry.entry.type !== "file") throw new Error(`missing agent entry: ${agent.name}`);
    const text = tree.read(entry.path).toString("utf8");
    const match = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/.exec(text);
    if (!match) throw new Error(`agent frontmatter missing: ${agent.name}`);
    const fm = object(parse(match[1]!));
    if (!fm || typeof fm.description !== "string") throw new Error(`agent description missing: ${agent.name}`);
    const metadata: Record<string, unknown> = { description: fm.description, mode: "subagent" };
    if (typeof fm.model === "string" && fm.model !== "inherit") metadata.model = fm.model;
    for (const key of Object.keys(fm)) if (!["name", "description", "depends_on", "model"].includes(key)) unsupported.push(`unsupported agent-field:${agent.name}:${key}`);
    let body = text.slice(match[0].length);
    body = body.replace(/(\]\()([^\s)]+)(\))/g, (whole, before: string, link: string, after: string) => {
      if (/^(?:[a-z]+:|#|\/)/i.test(link)) return whole;
      const [path, fragment = ""] = link.split(/(?=#)/, 2);
      const resolved = posix.normalize(posix.join(posix.dirname(entry.path), path!));
      const mapping = mappings.find((m) => resolved === m.source || resolved.startsWith(m.source + "/"));
      return mapping ? `${before}${hostJoin(installRoot, mapping.dest, resolved.slice(mapping.source.length))}${fragment}${after}` : whole;
    });
    add(`agents/${agent.name}.md`, `---\n${stringify(metadata)}---\n${body}`);
    // Retain agent supporting files separately; the translated entry is the native agent.
    const root = realpath(tree, safePath(agent.path));
    if (root.ok && root.entry.type === "dir") {
      const walked = walkFiles(tree, root.path);
      if (walked.issues.length) throw new Error(`unsafe agent resources: ${agent.name}`);
      for (const f of walked.files) if (f.real !== entry.path) add(`resources/agents/${agent.name}/${f.rel}`, tree.read(f.real), tree.entry(f.real)?.mode === "100755" ? 0o755 : 0o644);
    }
  }
  const instructions: string[] = [];
  for (const rule of pkg.components.rules) {
    name(rule.name);
    if (!rule.entry) throw new Error(`missing rule entry: ${rule.name}`);
    const ruleEntry = realpath(tree, safePath(rule.entry));
    if (!ruleEntry.ok || ruleEntry.entry.type !== "file") throw new Error(`missing rule entry: ${rule.name}`);
    if (target === "pi") { unsupported.push(`unsupported rule:${rule.name}`); copy(rule.path, `resources/rules/${rule.name}`); continue; }
    copy(rule.entry, `rules/${rule.name}.md`);
    const ruleRoot = realpath(tree, safePath(rule.path));
    if (ruleRoot.ok && ruleRoot.entry.type === "dir") copy(rule.path, `resources/rules/${rule.name}`);
    instructions.push(hostJoin(installRoot, `rules/${rule.name}.md`));
  }
  if (instructions.length) configuration.instructions = instructions;
  const servers: Record<string, unknown> = Object.create(null);
  const serverNames = new Set<string>();
  for (const mcp of pkg.components.mcp) {
    name(mcp.name);
    if (realpath(tree, safePath(mcp.path)).ok) copy(mcp.path, `resources/mcp/${mcp.name}`);
    let cfg = object(mcp.config);
    if (!cfg && mcp.entry) {
      const entry = realpath(tree, safePath(mcp.entry));
      if (entry.ok && entry.entry.type === "file") {
        const doc = object(parse(tree.read(entry.path).toString("utf8")));
        cfg = object(doc?.config) ?? (doc && (doc.command || doc.url || doc.mcpServers) ? doc : undefined);
      }
    }
    if (!cfg) { unsupported.push(`undecided mcp:${mcp.name}`); continue; }
    const entries = object(cfg.mcpServers) ?? { [mcp.name]: cfg };
    for (const [server, raw] of Object.entries(entries)) {
      name(server); const identity = target === "pi" ? server.replaceAll("-", "_") : server;
      if (serverNames.has(identity)) throw new Error(`MCP configuration collision: ${server}`);
      serverNames.add(identity);
      const v = object(raw); if (!v) throw new Error(`invalid MCP configuration: ${server}`);
      if (target === "pi") { servers[server] = v; continue; }
      for (const key of Object.keys(v)) if (!["command", "args", "env", "url", "headers", "type"].includes(key)) unsupported.push(`unsupported mcp-field:${server}:${key}`);
      if (typeof v.command === "string") servers[server] = { type: "local", command: [v.command, ...(Array.isArray(v.args) ? v.args : [])], ...(v.env ? { environment: v.env } : {}) };
      else if (typeof v.url === "string") servers[server] = { type: "remote", url: v.url, ...(v.headers ? { headers: v.headers } : {}) };
      else { unsupported.push(`undecided mcp:${server}`); }
    }
  }
  if (Object.keys(servers).length) { if (target === "pi") configuration.mcpServers = servers; else configuration.mcp = { servers }; }
  for (const p of pkg.preserved) copy(safePath(p.path), `resources/preserved/${safePath(p.path)}`);
  let hasPrompts = false;
  for (const e of pkg.extras) {
    let mapped = false;
    if (e.kind === "command" && e.entry && !e.inline) {
      const entry = realpath(tree, safePath(e.entry));
      if (entry.ok && entry.entry.type === "file") {
        const text = tree.read(entry.path).toString("utf8");
        const match = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/.exec(text);
        const meta = match ? object(parse(match[1]!)) : {};
        let body = match ? text.slice(match[0].length) : text;
        // Only translate plain prompt text with compatible all-arguments expansion.
        // Claude-specific shell, paths, argument positions, metadata and file embeds
        // need target-specific semantics and stay explicitly unsupported.
        if (meta && Object.keys(meta).every((k) => k === "description") &&
            (meta.description === undefined || typeof meta.description === "string") &&
            !/(?:\$\{|\$[0-9@]|\$ARGUMENTS\[|!`|@[\w./-]|\]\([^#])/m.test(body)) {
          if (target === "pi") body = body.replaceAll("$ARGUMENTS", "$@");
          add(`${target === "pi" ? "prompts" : "commands"}/${name(e.name)}.md`, `${Object.keys(meta).length ? `---\n${stringify(meta)}---\n` : ""}${body}`);
          hasPrompts ||= target === "pi";
          mapped = true;
        }
      }
    }
    if (!mapped) { unsupported.push(`undecided ${e.kind}:${e.name}`); for (const p of e.files) copy(safePath(p), `resources/extras/${name(e.kind)}/${name(e.name)}/${safePath(p)}`); }
  }
  const extensions: string[] = [];
  for (const hook of pkg.components.hooks) {
    name(hook.name);
    const root = realpath(tree, safePath(hook.path));
    if (!root.ok || root.entry.type !== "dir") { unsupported.push(`unsupported hook:${hook.name}`); continue; }
    const dest = `resources/hooks/${hook.name}`;
    copy(hook.path, dest);
    const manifest = hook.entry ? realpath(tree, safePath(hook.entry)) : undefined;
    const doc = manifest?.ok && manifest.entry.type === "file" ? object(parse(tree.read(manifest.path).toString("utf8"))) : undefined;
    // Only an explicit contract opts into executing a hook. In particular, lgtm
    // has a different allow/deny/defer input and must never be treated as this one.
    if (!doc || doc.contract !== "distro-deny-pass-v1" || (target === "opencode" && doc.opencode !== "permission-v2")) { unsupported.push(`unsupported hook:${hook.name}`); continue; }
    if (doc.requirements !== undefined && (!Array.isArray(doc.requirements) || doc.requirements.length > 0)) { unsupported.push(`unsupported hook:${hook.name}`); continue; }
    if (doc.event !== "before-tool-call" || doc.runtime !== "node" || typeof doc.entrypoint !== "string") throw new Error(`invalid portable hook manifest: ${hook.name}`);
    const rel = safePath(doc.entrypoint.replace(/^\.\//, ""));
    if (!/\.(?:cjs|mjs|js)$/.test(rel)) throw new Error(`invalid portable hook entrypoint: ${hook.name}`);
    const script = realpath(tree, `${root.path}/${rel}`);
    if (!script.ok || script.entry.type !== "file" || !script.path.startsWith(root.path + "/")) throw new Error(`portable hook entrypoint escapes component: ${hook.name}`);
    if (target === "opencode") {
      const plugin = `plugins/distro-${name(pkg.name)}-${hook.name}.js`;
      const relativeHook = `../${dest}/${rel.split("/").map(encodeURIComponent).join("/")}`;
      add(plugin, `import { execFileSync } from "node:child_process";\nimport { fileURLToPath } from "node:url";\nconst hookPath = fileURLToPath(new URL(${JSON.stringify(relativeHook)}, import.meta.url));\nexport default {\n  id: ${JSON.stringify(`distro.${pkg.name}.${hook.name}`)},\n  async setup(ctx) {\n    await ctx.permission.hook("evaluate", async (event) => {\n      if (!event || typeof event !== "object" || Array.isArray(event)) throw new Error("invalid permission event: cannot deny a missing event");\n      if (event.effect === "deny") return;\n      try {\n        if (!["ask", "allow"].includes(event.effect) || typeof event.action !== "string" || !Array.isArray(event.resources) || !event.resources.every((r) => typeof r === "string")) throw new Error("invalid permission event");\n        const output = execFileSync("node", [hookPath], { input: JSON.stringify({ tool: event.action, input: { resources: event.resources, metadata: event.metadata ?? {} } }), encoding: "utf8", timeout: 3000, maxBuffer: 65536, stdio: ["pipe", "pipe", "pipe"] });\n        const result = JSON.parse(output);\n        if (!result || typeof result !== "object" || Array.isArray(result) || (result.decision !== "pass" && result.decision !== "deny") || (result.reason !== undefined && typeof result.reason !== "string")) throw new Error("invalid response");\n        if (result.decision === "deny") { event.effect = "deny"; event.message = result.reason || "Blocked by portable hook"; }\n      } catch { event.effect = "deny"; event.message = "Portable hook failed or returned invalid output"; }\n    });\n  },\n};\n`);
      continue;
    }
    const extension = `extensions/${hook.name}.ts`;
    const relativeHook = `../${dest}/${rel.split("/").map(encodeURIComponent).join("/")}`;
    add(extension, `import { execFileSync } from "node:child_process";\nimport { fileURLToPath } from "node:url";\nconst hookPath = fileURLToPath(new URL(${JSON.stringify(relativeHook)}, import.meta.url));\nexport default function (pi) {\n  pi.on("tool_call", async (event) => {\n    try {\n      if (!event || typeof event.toolName !== "string" || !event.input || typeof event.input !== "object" || Array.isArray(event.input)) throw new Error("invalid tool call");\n      const output = execFileSync("node", [hookPath], { input: JSON.stringify({ tool: event.toolName, input: event.input }), encoding: "utf8", timeout: 3000, maxBuffer: 65536, stdio: ["pipe", "pipe", "pipe"] });\n      const result = JSON.parse(output);\n      if (!result || typeof result !== "object" || Array.isArray(result) || (result.decision !== "pass" && result.decision !== "deny") || (result.reason !== undefined && typeof result.reason !== "string")) throw new Error("invalid response");\n      if (result.decision === "deny") return { block: true, reason: result.reason || "Blocked by portable hook" };\n    } catch { return { block: true, reason: "Portable hook failed or returned invalid output" }; }\n  });\n}\n`);
    extensions.push(`./${extension}`);
  }
  for (const style of pkg.components.outputStyles) { unsupported.push(`unsupported output-style:${style.name}`); if (realpath(tree, safePath(style.path)).ok) copy(style.path, `resources/output-styles/${name(style.name)}`); }
  if (target === "pi") add("package.json", JSON.stringify({ name: name(pkg.name), version: pkg.builtVersion, keywords: ["pi-package"], pi: { skills: ["./skills"], ...(hasPrompts ? { prompts: ["./prompts"] } : {}), ...(extensions.length ? { extensions } : {}) } }, null, 2) + "\n");
  return { files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)), unsupported, configuration };
}
