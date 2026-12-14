#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { addSource, bumpSource, outdatedSource, recoverSource, withSourceLock } from "./source-management.ts";
import { projectLock, syncProject } from "./project.ts";
import { buildFromDir, summarize } from "./catalog.ts";
import { ConfigError, loadLock, loadSources, serializeLock, writeLock } from "./config.ts";
import { GitError } from "./git.ts";
import { extraKindsIn, seedMissingKinds, validateExtras, validateKinds, writeExtras, toExtraFile, serializeExtra, extraCollisions, listExtraFiles } from "./kinds.ts";
import { buildLock, diffLock } from "./lock.ts";
import { CatalogError } from "./catalog.ts";
import { join } from "node:path";
import { INSTALLED_TARGETS, support, install, select, status, uninstall, type Options, type Scope, type Target } from "./native.ts";
import { startTui } from "./tui.ts";

interface Args {
  command?: string;
  flags: Map<string, string | true>;
  positionals: string[];
}

const VALUE_FLAGS = new Set(["dir", "source", "ref", "target", "scope", "project", "repo", "kind", "upstream", "upstream-ref", "upstream-version", "fork-revision"]);
const BOOL_FLAGS = new Set(["json", "check", "write", "help", "version", "allow-moved-tags", "dry-run"]);

export function parseArgs(argv: string[]): Args {
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a.startsWith("--")) {
      const [k, inline] = a.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
      if (VALUE_FLAGS.has(k)) {
        const v = inline ?? argv[++i];
        if (v === undefined || v.startsWith("--")) throw new UsageError(`--${k} needs a value`);
        flags.set(k, v);
      } else if (BOOL_FLAGS.has(k)) {
        if (inline !== undefined) throw new UsageError(`--${k} does not accept a value`);
        flags.set(k, true);
      }
      else throw new UsageError(`unknown flag --${k}`);
    } else positionals.push(a);
  }
  return { command: positionals.shift(), flags, positionals };
}

class UsageError extends Error {}

const HELP = `distro: one marketplace and installer for coding-agent extensions

Usage: distro <command> [flags]

Commands:
  source recover  Restore files after an interrupted source update
  source add <id> --repo <repo> --kind <kind> --ref <ref> [--upstream <repo> --upstream-ref <ref>]
             [--upstream-version <semver> --fork-revision <n>]
  source bump <id> --ref <ref> [--fork-revision <n>]  Update default pin (moved tags require --allow-moved-tags)
  source outdated <id>  Compare the locked fork commit with its upstream ref
  project-lock  Pin project installs from the catalog
  sync       Apply project installs.lock (--dry-run to preview)
  tui        Browse and manage packages interactively
  list       List locked packages and target capabilities
  show       Show one package (--source and --ref select its source)
  install    Install a package for Claude Code, Codex, OpenCode or Pi
  uninstall  Uninstall an owned package at the selected scope
  status     Compare ownership receipts with native plugin listings
  lock       Resolve every ref in sources.yaml to a commit and write sources.lock
               --check   resolve again and fail if sources.lock would change
               --allow-moved-tags   explicitly accept a changed release tag
  catalog    Normalize the locked sources into core types and extras
               --source <id>  --ref <ref>  limit what is read
               --write        also write extras/<kind>/<name>/extra.yaml and seed missing kinds/<kind>.yaml
               --check        fail if extras/ or kinds/ differ from what the locked sources produce
  validate   Check sources.yaml, sources.lock, kinds/*.yaml and extras/**/extra.yaml against their schemas

Global flags:
  --dir <path>   folder holding sources.yaml (default: current directory)
  --target <claude-code|codex|opencode|pi>  client for install, uninstall and status
  --scope <user|project>        activation scope (default: user)
  --project <path>              project directory (default: current directory)
  --json         machine-readable output on stdout; every command supports it
  --help, --version
`;

type Out = { ok: boolean; [k: string]: unknown };

function emit(json: boolean, out: Out, human: string[]): void {
  if (json) process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  else process.stdout.write(`${human.join("\n")}\n`);
}

export function run(argv: string[]): number {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    if (argv.includes("--json")) emit(true, { ok: false, error: { code: "usage", message: (e as Error).message } }, []);
    else process.stderr.write(`${(e as Error).message}\n\n${HELP}`);
    return 2;
  }
  const json = args.flags.has("json");
  if (args.flags.has("version")) {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    emit(json, { ok: true, version: pkg.version }, [pkg.version]);
    return 0;
  }
  if (!args.command || args.flags.has("help") || args.command === "help") {
    const ok = Boolean(args.command || args.flags.has("help"));
    if (json) emit(true, { ok, commands: ["source", "lock", "catalog", "validate", "list", "show", "install", "uninstall", "status", "project-lock", "sync", "tui"], ...(!ok ? { error: { code: "usage", message: "a command is required" } } : {}) }, []);
    else process.stdout.write(HELP);
    return args.command || args.flags.has("help") ? 0 : 2;
  }
  const dir = resolve(String(args.flags.get("dir") ?? "."));
  try {
    if (args.positionals.length && !["show", "install", "uninstall", "status", "source"].includes(args.command)) throw new UsageError(`unexpected argument "${args.positionals[0]}"`);
    switch (args.command) {
      case "source": return cmdSource(dir, args, json);
      case "project-lock": { const result = projectLock(dir, resolve(String(args.flags.get("project") ?? "."))); emit(json, { ok: true, command: args.command, result }, [JSON.stringify(result)]); return 0; }
      case "sync": { const result = syncProject(resolve(String(args.flags.get("project") ?? ".")), args.flags.has("dry-run")); emit(json, { command: args.command, ...result }, [JSON.stringify(result, null, 2)]); return result.ok ? 0 : 1; }
      case "tui":
        if (json) throw new UsageError("tui requires an interactive terminal and does not support --json");
        startTui(dir); return 0;
      case "list": return cmdList(dir, args, json);
      case "show": case "install": case "uninstall": case "status": return cmdNative(dir, args, json);
      case "lock": return cmdLock(dir, args, json);
      case "catalog": return cmdCatalog(dir, args, json);
      case "validate": return cmdValidate(dir, json);
      default:
        throw new UsageError(`unknown command "${args.command}"`);
    }
  } catch (e) {
    const code = e instanceof UsageError ? "usage" : e instanceof ConfigError ? "config" : e instanceof GitError ? "git" : e instanceof CatalogError ? "catalog" : "internal";
    const issues = e instanceof ConfigError ? e.issues : [];
    if (json) process.stdout.write(`${JSON.stringify({ ok: false, command: args.command, error: { code, message: (e as Error).message, issues } }, null, 2)}\n`);
    else process.stderr.write(`error (${code}): ${(e as Error).message}\n`);
    return e instanceof UsageError ? 2 : 1;
  }
}


function cmdSource(dir: string, args: Args, json: boolean): number {
  const [action, id, ...rest] = args.positionals;
  if (action === "recover" && !id) { recoverSource(dir); emit(json, { ok: true, command: "source", action }, ["restored source files"]); return 0; }
  if (!id || rest.length || !["add", "bump", "outdated"].includes(action ?? "")) throw new UsageError("source requires add, bump, or outdated followed by one source id");
  const flag = (key: string): string | undefined => args.flags.get(key) as string | undefined;
  let result: unknown;
  if (action === "add") {
    if (!flag("repo") || !flag("kind") || !flag("ref")) throw new UsageError("source add requires --repo, --kind and --ref");
    if (flag("upstream-ref") && !flag("upstream")) throw new UsageError("--upstream-ref requires --upstream");
    if (!!flag("upstream-version") !== !!flag("fork-revision")) throw new UsageError("--upstream-version and --fork-revision must be supplied together");
    result = addSource(dir, { id, ...(flag("upstream-version") ? { fork: { upstreamVersion: flag("upstream-version"), revision: Number(flag("fork-revision")) } } : {}), repo: flag("repo"), kind: flag("kind"), ref: flag("ref"), ...(flag("upstream") ? { upstream: { repo: flag("upstream"), ...(flag("upstream-ref") ? { ref: flag("upstream-ref") } : {}) } } : {}) });
  } else if (action === "bump") {
    if (!flag("ref")) throw new UsageError("source bump requires --ref");
    result = bumpSource(dir, id, flag("ref")!, args.flags.has("allow-moved-tags"), flag("fork-revision") === undefined ? undefined : Number(flag("fork-revision")));
  } else result = outdatedSource(dir, id);
  emit(json, { ok: true, command: "source", action, result }, [JSON.stringify(result, null, 2)]);
  return 0;
}

function cmdList(dir: string, args: Args, json: boolean): number {
  const catalog = buildFromDir(dir, { source: args.flags.get("source") as string | undefined, ref: args.flags.get("ref") as string | undefined });
  const packages = catalog.sources.flatMap((source) => source.packages.map((pkg) => ({ source: source.id, ref: source.ref, commit: source.commit, name: pkg.name, version: pkg.version, builtVersion: pkg.builtVersion, support: Object.fromEntries(INSTALLED_TARGETS.map((target) => [target, support(source, pkg, target)])) })));
  emit(json, { ok: catalog.ok, command: "list", packages }, packages.map((p) => `${p.source}/${p.name}@${p.ref} ${p.version ?? p.builtVersion} ${p.commit}`));
  return catalog.ok ? 0 : 1;
}

function cmdNative(dir: string, args: Args, json: boolean): number {
  if (args.positionals.length !== 1) throw new UsageError(`${args.command} requires one package name`);
  const target = args.flags.get("target") ?? "claude-code";
  const scope = args.flags.get("scope") ?? "user";
  if (!(INSTALLED_TARGETS as readonly string[]).includes(String(target))) throw new UsageError(`--target must be ${INSTALLED_TARGETS.join(", ")}`);
  if (scope !== "user" && scope !== "project") throw new UsageError("--scope must be user or project");
  const o: Options = { dir, name: args.positionals[0]!, target: target as Target, scope: scope as Scope, project: resolve(String(args.flags.get("project") ?? ".")), source: args.flags.get("source") as string | undefined, ref: args.flags.get("ref") as string | undefined };
  const result = args.command === "show" ? (() => { const selected = select(o); return { ...selected, support: Object.fromEntries(INSTALLED_TARGETS.map((client) => [client, support(selected.source, selected.pkg, client)])) }; })() : args.command === "install" ? install(o) : args.command === "uninstall" ? uninstall(o) : status(o);
  emit(json, { ok: true, command: args.command, result }, [JSON.stringify(result, null, 2)]);
  return 0;
}

function cmdLock(dir: string, args: Args, json: boolean): number {
  return withSourceLock(dir, () => cmdLockUnlocked(dir, args, json));
}
function cmdLockUnlocked(dir: string, args: Args, json: boolean): number {
  const sources = loadSources(dir);
  const fresh = buildLock(sources);
  if (args.flags.has("check")) {
    const existing = loadLock(dir);
    const diff = diffLock(existing, fresh);
    const textSame = existing ? serializeLock(existing) === serializeLock(fresh) : false;
    const ok = diff.length === 0 && textSame;
    emit(json, { ok, command: "lock", mode: "check", entries: fresh.locked.length, differences: diff, formatting: ok || diff.length ? undefined : "sources.lock is not in canonical form" },
      ok ? [`sources.lock is up to date (${fresh.locked.length} entries)`] : ["sources.lock is out of date:", ...diff.map((d) => `  ${d.kind} ${d.source}@${d.ref} ${d.expected ?? ""} -> ${d.actual ?? ""}`), ...(!diff.length ? ["  not in canonical form"] : [])]);
    return ok ? 0 : 1;
  }
  const before = loadLock(dir);
  const diff = diffLock(before, fresh);
  const changedForks = fresh.locked.filter((f) => sources.sources.some((s) => s.id === f.source && s.fork) && before?.locked.some((e) => e.source === f.source && e.ref === f.ref && e.repo === f.repo && e.commit !== f.commit));
  if (changedForks.length) throw new ConfigError(`fork commit changed: ${changedForks.map((e) => `${e.source}@${e.ref}`).join(", ")}; use source bump with a higher --fork-revision`);
  const moved = fresh.locked.filter((f) => before?.locked.some((e) => e.source === f.source && e.ref === f.ref && e.repo === f.repo && e.refKind === "tag" && f.refKind === "tag" && (e.commit !== f.commit || e.tagObject !== f.tagObject)));
  if (moved.length && !args.flags.has("allow-moved-tags")) throw new ConfigError(`release tag changed: ${moved.map((e) => `${e.source}@${e.ref}`).join(", ")}; inspect the change and use --allow-moved-tags to accept it`);
  writeLock(dir, fresh);
  emit(json, { ok: true, command: "lock", mode: "write", entries: fresh.locked.length, changed: diff, lock: fresh },
    [`wrote sources.lock (${fresh.locked.length} entries${diff.length ? `, ${diff.length} changed` : ", unchanged"})`, ...fresh.locked.map((e) => `  ${e.source}@${e.ref} ${e.commit.slice(0, 12)} (${e.refKind})`)]);
  return 0;
}

function cmdCatalog(dir: string, args: Args, json: boolean): number {
  const catalog = buildFromDir(dir, { source: args.flags.get("source") as string | undefined, ref: args.flags.get("ref") as string | undefined });
  const extra: Record<string, unknown> = {};
  const human = summarize(catalog);
  let ok = catalog.ok;
  const planned = args.flags.has("write") || args.flags.has("check") ? toExtraFile(catalog) : [];
  const collisions = extraCollisions(planned);
  if (collisions.length) {
    ok = false;
    extra.collisions = collisions;
    human.push(...collisions);
  }
  if (args.flags.has("write") && ok) {
    const kinds = seedMissingKinds(dir, catalog);
    const ex = writeExtras(dir, catalog);
    extra.written = { kinds, extras: ex.written };
    if (ex.collisions.length) {
      ok = false;
      extra.collisions = ex.collisions;
    }
    human.push(`wrote ${ex.written.length} extra(s); seeded ${kinds.length} kind file(s)`);
  }
  if (args.flags.has("check")) {
    const problems: string[] = [...collisions];
    const expected = new Set(planned.map((e) => e.path));
    for (const path of listExtraFiles(dir)) if (!expected.has(path)) problems.push(`${path} is not produced by the selected locked sources`);
    for (const { path, data } of planned) {
      const full = join(dir, path);
      if (!existsSync(full)) problems.push(`${path} is missing`);
      else if (readFileSync(full, "utf8") !== serializeExtra(data)) problems.push(`${path} differs from the locked sources`);
    }
    const kinds = validateKinds(dir, extraKindsIn(catalog).keys());
    for (const i of kinds.issues) problems.push(`${i.file}: ${i.message}`);
    extra.problems = problems;
    if (problems.length) {
      ok = false;
      human.push(...problems.map((p) => `problem: ${p}`));
    } else human.push("extras/ and kinds/ match the locked sources");
  }
  emit(json, { ok, command: "catalog", ...extra, catalog: json ? catalog : undefined }, human);
  return ok ? 0 : 1;
}

function cmdValidate(dir: string, json: boolean): number {
  const problems: { file: string; message: string }[] = [];
  let sources;
  try {
    sources = loadSources(dir);
  } catch (e) {
    problems.push({ file: "sources.yaml", message: (e as Error).message });
  }
  let lock;
  try {
    lock = loadLock(dir);
    if (!lock) problems.push({ file: "sources.lock", message: "not found" });
  } catch (e) {
    problems.push({ file: "sources.lock", message: (e as Error).message });
  }
  if (sources && lock) {
    for (const s of sources.sources) {
      for (const ref of s.refs ?? (s.ref ? [s.ref] : [])) {
        if (!lock.locked.some((l) => l.source === s.id && l.ref === ref)) problems.push({ file: "sources.lock", message: `no entry for ${s.id}@${ref}` });
      }
    }
    for (const l of lock.locked) {
      const s = sources.sources.find((x) => x.id === l.source);
      if (!s) problems.push({ file: "sources.lock", message: `entry for unknown source ${l.source}` });
      else if (s.repo !== l.repo) problems.push({ file: "sources.lock", message: `repository changed for ${l.source}; run distro lock` });
      else if (!(s.refs ?? [s.ref]).includes(l.ref)) problems.push({ file: "sources.lock", message: `entry ${l.source}@${l.ref} is not in sources.yaml` });
    }
  }
  const ex = validateExtras(dir);
  const kinds = validateKinds(dir, new Set(ex.extras.map((e) => e.kind)));
  problems.push(...ex.issues, ...kinds.issues);
  const ok = problems.length === 0;
  emit(json, { ok, command: "validate", sources: sources?.sources.length ?? 0, locked: lock?.locked.length ?? 0, kinds: kinds.kinds.length, extras: ex.extras.length, problems },
    ok ? [`ok: ${sources?.sources.length} sources, ${lock?.locked.length} locked refs, ${kinds.kinds.length} kinds, ${ex.extras.length} extras`] : problems.map((p) => `${p.file}: ${p.message}`));
  return ok ? 0 : 1;
}

// run when executed directly (also through an npm bin symlink), not when imported
const entry = process.argv[1] ? realpathSync(process.argv[1]) : "";
if (entry === fileURLToPath(import.meta.url)) process.exitCode = run(process.argv.slice(2));
