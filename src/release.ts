import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { buildFromDir } from "./catalog.ts";
import { openTree } from "./git.ts";
import { materialize } from "./materialize.ts";
import { hasOpenCodePermissionHooks, OPENCODE_PERMISSION_VERSION } from "./opencode-native.ts";
import { capabilities } from "./native.ts";
import { nativeHookPlan, writeNativeHooks } from "./native-hooks.ts";
import { planPortable } from "./portable-build.ts";
import type { Catalog } from "./schemas/catalog.ts";
import type { SourceTree } from "./tree.ts";

const ROOT = "/__agent_distro_release_root__";
const json = (data: unknown) => `${JSON.stringify(data, null, 2)}\n`;
function name(s: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(s)) throw new Error(`unsafe release name: ${s}`);
  return s;
}
function write(path: string, data: string | Buffer, mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data, { flag: "wx" }); chmodSync(path, mode);
}

/** Build a new release tree only from locked commits. Never writes Git refs or pushes. */
export function buildRelease(catalog: Catalog, dest: string, trees: (repo: string, commit: string) => SourceTree = openTree) {
  if (!catalog.ok) throw new Error("catalog contains errors");
  if (existsSync(dest)) throw new Error(`release destination already exists: ${dest}`);
  const entries: Record<string, unknown>[] = [];
  const identities = new Map<string, { entry: Record<string, unknown>; signature: string }>();
  mkdirSync(dest);
  try {
    const sorted = catalog.sources.flatMap((source) => source.packages.map((pkg) => ({ source, pkg })))
      .sort((a, b) => `${a.source.id}/${a.pkg.name}/${a.source.commit}`.localeCompare(`${b.source.id}/${b.pkg.name}/${b.source.commit}`, "en"));
    for (const { source, pkg } of sorted) {
      if (!/^[0-9a-f]{40}$/.test(source.commit)) throw new Error("invalid locked commit");
      if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(pkg.builtVersion)) throw new Error(`unsafe built version: ${pkg.builtVersion}`);
      const identity = `${name(source.id)}/${name(pkg.name)}/${source.commit}`;
      const signature = JSON.stringify({ repo: source.repo, pkg });
      const existing = identities.get(identity);
      if (existing) {
        if (existing.signature !== signature) throw new Error(`conflicting package metadata for ${identity}`);
        const refs = existing.entry.refs as string[];
        if (!refs.includes(source.ref)) refs.push(source.ref);
        refs.sort();
        continue;
      }
      const tree = trees(source.repo, source.commit);
      const base = join(dest, "packages", identity);
      mkdirSync(base, { recursive: true });
      const targets: Record<string, unknown> = {};
      for (const target of ["claude-code", "codex"] as const) {
        const unsupported = capabilities(pkg, target);
        if (pkg.requiresPlugins.length) { targets[target] = { available: false, reason: `unresolved plugin dependencies: ${pkg.requiresPlugins.join(", ")}`, unsupported }; continue; }
        const root = pkg.format === "toolbox" ? (target === "codex" ? `adapters/codex/plugins/${pkg.name}` : pkg.passthrough?.root) : pkg.root;
        if (root === undefined || !tree.entry(root)) { targets[target] = { available: false, reason: "native adapter missing", unsupported }; continue; }
        if (target === "codex" && pkg.format === "claude" && pkg.tokens.length) {
          targets[target] = { available: false, reason: "native installer does not support this package", unsupported }; continue;
        }
        let hooks: ReturnType<typeof nativeHookPlan>;
        try { hooks = nativeHookPlan(tree, pkg, root, target); }
        catch (error) { targets[target] = { available: false, reason: (error as Error).message, unsupported }; continue; }
        for (const hook of hooks) { const index = unsupported.indexOf(`unsupported hook:${hook.name}`); if (index >= 0) unsupported.splice(index, 1); }
        const targetRoot = join(base, target);
        mkdirSync(targetRoot);
        materialize(tree, root, join(targetRoot, "plugin"));
        writeNativeHooks(tree, hooks, join(targetRoot, "plugin"), target);
        const manifest = target === "codex" && existsSync(join(targetRoot, "plugin/.codex-plugin/plugin.json")) ? ".codex-plugin/plugin.json" : ".claude-plugin/plugin.json";
        const manifestPath = join(targetRoot, "plugin", manifest);
        const data = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown> : { name: pkg.name };
        data.version = pkg.builtVersion;
        mkdirSync(dirname(manifestPath), { recursive: true });
        writeFileSync(manifestPath, json(data));
        const market = { name: `distro-${source.id}-${pkg.name}`, owner: { name: "agent-distro" }, plugins: [{ name: pkg.name, source: "./plugin" }] };
        write(join(targetRoot, target === "codex" ? ".agents/plugins/marketplace.json" : ".claude-plugin/marketplace.json"), json(market));
        const metadata = { unsupported, ...(target === "codex" && hooks.length ? { hookTrustRequired: true } : {}) };
        write(join(targetRoot, ".agent-distro-release.json"), json(metadata));
        targets[target] = { available: true, path: target, ...metadata };
      }
      for (const target of ["opencode", "pi"] as const) {
        if (pkg.requiresPlugins.length) { targets[target] = { available: false, reason: `unresolved plugin dependencies: ${pkg.requiresPlugins.join(", ")}`, unsupported: capabilities(pkg, target) }; continue; }
        const plan = planPortable(source, pkg, target, ROOT, tree);
        const targetRoot = join(base, target);
        for (const file of plan.files) {
          // Agent links use paths relative to their generated file; no build-machine path is retained.
          const relativeRoot = posix.relative(posix.dirname(file.path), ".") || ".";
          const isAgent = target === "opencode" && /^agents\/[^/]+\.md$/.test(file.path);
          const content = isAgent ? Buffer.from(file.content.toString("utf8").replaceAll(`${ROOT}/`, `${relativeRoot}/`)) : file.content;
          write(join(targetRoot, file.path), content, file.mode);
        }
        const metadata = { unsupported: plan.unsupported, configuration: plan.configuration, configurationRootToken: ROOT, ...(target === "opencode" && hasOpenCodePermissionHooks(plan.files.map((file) => file.path)) ? { runtimeRequirements: { opencode: { version: OPENCODE_PERMISSION_VERSION, api: "permission-v2" } } } : {}) };
        write(join(targetRoot, ".agent-distro-release.json"), json(metadata));
        targets[target] = { available: true, path: target, ...metadata };
      }
      // Hex encoding makes every legal catalog slug and version a safe Git ref component.
      const encode = (value: string) => Buffer.from(value, "utf8").toString("hex");
      const entry = { source: source.id, name: pkg.name, refs: [source.ref], commit: source.commit, version: pkg.builtVersion, path: `packages/${identity}`, tag: `package/${encode(source.id)}/${encode(pkg.name)}/${encode(pkg.builtVersion)}/${source.commit}`, targets };
      entries.push(entry);
      identities.set(identity, { entry, signature });
    }
    write(join(dest, "release.json"), json({ schema: 1, packages: entries }));
    return entries;
  } catch (error) { rmSync(dest, { recursive: true, force: true }); throw error; }
}

export function buildReleaseFromDir(dir: string, dest: string) { return buildRelease(buildFromDir(dir), dest); }
