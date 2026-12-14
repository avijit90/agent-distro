import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { install } from "../src/native.ts";
import { serializeLock } from "../src/config.ts";
import { makeRepo, ROOT } from "./helpers.ts";

test("Codex rejects an untrusted project before creating installer state", () => {
  const dir = mkdtempSync(join(tmpdir(), "distro-trust-")); const prior = process.env.CODEX_HOME;
  process.env.CODEX_HOME = join(dir, "home");
  try {
    assert.throws(() => install({ dir, target: "codex", scope: "project", project: dir, name: "anything" }), /not persistently trusted/);
    assert.equal(existsSync(join(dir, "home")), false);
  } finally { if (prior === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prior; rmSync(dir, { recursive: true, force: true }); }
});

test("native clients isolate pins, detect drift and uninstall", { skip: process.env.DISTRO_NATIVE_TESTS !== "1", timeout: 120000 }, () => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "distro-native-")));
  const repo = makeRepo({ ".claude-plugin/marketplace.json": JSON.stringify({ name: "fixture", owner: { name: "test" }, plugins: [{ name: "fixture", source: "./" }] }), ".claude-plugin/plugin.json": JSON.stringify({ name: "fixture", version: "1.0.0" }), "skills/example/SKILL.md": "---\nname: example\ndescription: Example\n---\nHello\n" });
  const first = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo.dir, encoding: "utf8" }).trim();
  const second = repo.commit("second", { ".claude-plugin/plugin.json": JSON.stringify({ name: "fixture", version: "2.0.0" }) });
  const config = join(temp, "catalog"); const project = join(temp, "project"); const projectB = join(temp, "project-b"); const codex = join(temp, "codex"); const claude = join(temp, "claude");
  for (const p of [config, project, projectB, codex, claude]) mkdirSync(p, { recursive: true });
  execFileSync("git", ["init", "-q", project]);
  mkdirSync(join(project, ".codex"));
  writeFileSync(join(project, ".codex", "config.toml"), '# project note\nmodel = "kept"\n');
  writeFileSync(join(config, "sources.yaml"), JSON.stringify({ version: 1, sources: [{ id: "fixture", repo: repo.dir, kind: "claude-marketplace", refs: ["new", "old"] }] }));
  writeFileSync(join(config, "sources.lock"), serializeLock({ version: 1, locked: [{ source: "fixture", repo: repo.dir, ref: "new", refKind: "branch", commit: second }, { source: "fixture", repo: repo.dir, ref: "old", refKind: "branch", commit: first }] }));
  writeFileSync(join(codex, "config.toml"), `# retained\nmodel = "example"\n[projects.${JSON.stringify(project)}]\ntrust_level = "trusted"\n[projects.${JSON.stringify(projectB)}]\ntrust_level = "trusted"\n`);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: temp, CODEX_HOME: codex, CLAUDE_CONFIG_DIR: claude, DISTRO_CACHE_DIR: join(temp, "cache") };
  function run(target: string, command: string, scope: string, ref = "new", fails = false, folder = project): any {
    const args = [join(ROOT, "src/cli.ts"), command, "fixture", "--dir", config, "--source", "fixture", "--ref", ref, "--target", target, "--scope", scope, "--project", folder, "--json"];
    try { const data = JSON.parse(execFileSync(process.execPath, args, { env, cwd: folder, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })); if (fails) assert.fail("expected command to fail"); return data; }
    catch (e) { if (!fails) throw e; const stdout = (e as { stdout?: string }).stdout ?? ""; return JSON.parse(stdout); }
  }
  try {
    for (const target of ["claude-code", "codex"]) {
      const installed = run(target, "install", "user").result.receipt;
      assert.equal(installed.version, "2.0.0");
      // Simulate a pre-existing shared receipt: a conflicting change must stop
      // before touching its marketplace, build, or native configuration.
      const statePath = join(target === "codex" ? codex : claude, "agent-distro", "state.json");
      const stateBefore = readFileSync(statePath, "utf8");
      const legacyState = JSON.parse(stateBefore);
      legacyState.receipts.push({ ...installed, scope: "project", project });
      const sharedState = JSON.stringify(legacyState, null, 2) + "\n";
      writeFileSync(statePath, sharedState);
      assert.match(run(target, "install", "user", "old", true).error.message, /pinned by another scope/);
      assert.equal(readFileSync(statePath, "utf8"), sharedState);
      assert.equal(existsSync(installed.build), true);
      writeFileSync(statePath, stateBefore);
      const manifest = join(installed.build, ".claude-plugin", "marketplace.json");
      const unchanged = readFileSync(manifest, "utf8"); writeFileSync(manifest, unchanged + " ");
      assert.match(run(target, "uninstall", "user", "new", true).error.message, /owned build was edited/);
      writeFileSync(manifest, unchanged);
      const projectReceipt = run(target, "install", "project").result.receipt;
      assert.notEqual(projectReceipt.id, installed.id);
      const b = run(target, "install", "project", "old", false, projectB).result.receipt;
      assert.notEqual(b.id, projectReceipt.id);
      assert.equal(b.version, "1.0.0");
      if (target === "codex") {
        const file = join(project, ".codex", "config.toml");
        const original = readFileSync(file, "utf8");
        writeFileSync(file, original.replace("enabled = true\n", ""));
        const drift = run(target, "status", "project").result.receipts[0];
        assert.equal(drift.effectiveActive, false);
        assert.equal(drift.active, false, "effective activation cannot mask missing project ownership");
        assert.match(run(target, "install", "project", "new", true).error.message, /native state drift|owned project setting/);
        writeFileSync(file, original);
      }
      assert.equal(run(target, "install", "project", "old").result.receipt.version, "1.0.0");
      assert.equal(run(target, "status", "project", "old", false, projectB).result.receipts[0].active, true);
      assert.equal(run(target, "status", "user").result.receipts[0].active, true);
      assert.equal(run(target, "uninstall", "project").ok, true);
      assert.equal(run(target, "status", "project", "old", false, projectB).result.receipts[0].active, true);
      assert.equal(run(target, "uninstall", "project", "old", false, projectB).ok, true);
      assert.equal(run(target, "install", "user", "old").result.receipt.version, "1.0.0");
      assert.equal(run(target, "status", "user", "old").result.receipts[0].active, true);
      assert.equal(run(target, "uninstall", "user", "old").ok, true);
      assert.equal(run(target, "status", "user", "old").result.receipts.length, 0);
      assert.equal(run(target, "install", "project").ok, true);
      assert.equal(run(target, "status", "project").result.receipts[0].active, true);
      if (target === "codex") {
        const outside = JSON.parse(execFileSync("codex", ["plugin", "list", "--json"], { env, cwd: codex, encoding: "utf8" }));
        assert.equal(outside.installed[0].enabled, false);
      }
      assert.equal(run(target, "install", "user").ok, true);
      assert.equal(run(target, "uninstall", "user").ok, true);
      assert.equal(run(target, "status", "project").result.receipts[0].active, true);
      if (target === "codex") {
        const globalFile = join(codex, "config.toml");
        const global = readFileSync(globalFile, "utf8");
        writeFileSync(globalFile, global.replace("enabled = false", "enabled = true"));
        const drift = run(target, "status", "project").result.receipts[0];
        assert.equal(drift.effectiveActive, true);
        assert.equal(drift.active, false, "project-only receipt must detect user-wide activation drift");
        assert.match(run(target, "install", "project", "new", true).error.message, /user setting/);
        writeFileSync(globalFile, global);
        const nested = join(project, "nested");
        mkdirSync(join(nested, ".codex"), { recursive: true });
        writeFileSync(join(nested, ".codex", "config.toml"), `[plugins.${JSON.stringify(projectReceipt.id)}]\nenabled = true\n`);
        const projectConfig = join(project, ".codex", "config.toml");
        const projectText = readFileSync(projectConfig, "utf8");
        writeFileSync(projectConfig, projectText.replace("enabled = true", "enabled = false"));
        const nestedList = JSON.parse(execFileSync("codex", ["plugin", "list", "--json"], { env, cwd: nested, encoding: "utf8" }));
        const parentList = JSON.parse(execFileSync("codex", ["plugin", "list", "--json"], { env, cwd: project, encoding: "utf8" }));
        assert.equal(parentList.installed.find((p: any) => p.pluginId === projectReceipt.id).enabled, false);
        assert.equal(nestedList.installed.find((p: any) => p.pluginId === projectReceipt.id).enabled, true, "nested configuration inherits native trust without an explicit trust key");
        writeFileSync(projectConfig, projectText);
        assert.match(run(target, "uninstall", "project", "new", true).error.message, /unowned project.*nested/);
        assert.equal(run(target, "status", "project").result.receipts[0].active, true, "refused removal leaves the owned install intact");
        rmSync(nested, { recursive: true });
        const nongit = join(temp, "trusted-without-git"); mkdirSync(nongit);
        writeFileSync(globalFile, readFileSync(globalFile, "utf8") + `\n[projects.${JSON.stringify(nongit)}]\ntrust_level = "trusted"\n`);
        const bin = join(temp, "git-fault"); mkdirSync(bin);
        const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
        writeFileSync(join(bin, "git"), `#!/usr/bin/env node\nimport {execFileSync} from 'node:child_process';\nconst args=process.argv.slice(2);\nif(args.includes('worktree')&&args.includes('list')){console.error('injected worktree enumeration failure');process.exit(42);}\ntry{execFileSync(${JSON.stringify(realGit)},args,{stdio:'inherit'});}catch(e){process.exit(e.status||1);}\n`, { mode: 0o755 });
        const originalPath = env.PATH; env.PATH = `${bin}:${originalPath}`;
        assert.match(run(target, "uninstall", "project", "new", true).error.message, /cannot enumerate Git worktrees/);
        env.PATH = originalPath;
        assert.equal(run(target, "status", "project").result.receipts[0].active, true, "enumeration failure refuses deletion before mutating native state");
      }
      assert.equal(run(target, "uninstall", "project").ok, true);
    }
    assert.match(readFileSync(join(codex, "config.toml"), "utf8"), /# retained\nmodel = "example"/);
    assert.match(readFileSync(join(project, ".codex", "config.toml"), "utf8"), /# project note\nmodel = "kept"/);
  } finally { rmSync(temp, { recursive: true, force: true }); rmSync(repo.dir, { recursive: true, force: true }); }
});

test("remediated toolbox standard-docs adapters install in both clients", { skip: process.env.DISTRO_NATIVE_TESTS !== "1" || !process.env.DISTRO_TOOLBOX_REPO, timeout: 120000 }, () => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "distro-toolbox-"))); const repo = process.env.DISTRO_TOOLBOX_REPO!;
  const commit = "2c82ae1fee2f99e364e6c97964f1746173b453db";
  const config = join(temp, "catalog"), project = join(temp, "project"), codex = join(temp, "codex"), claude = join(temp, "claude");
  for (const p of [config, project, codex, claude]) mkdirSync(p, { recursive: true });
  writeFileSync(join(config, "sources.yaml"), JSON.stringify({ version: 1, sources: [{ id: "toolbox", repo, kind: "toolbox", ref: commit, plugins: ["standard-docs"] }] }));
  writeFileSync(join(config, "sources.lock"), serializeLock({ version: 1, locked: [{ source: "toolbox", repo, ref: commit, refKind: "commit", commit }] }));
  const env = { ...process.env, HOME: temp, CODEX_HOME: codex, CLAUDE_CONFIG_DIR: claude, DISTRO_CACHE_DIR: join(temp, "cache") };
  const run = (target: string, command: string) => JSON.parse(execFileSync(process.execPath, [join(ROOT, "src/cli.ts"), command, "standard-docs", "--dir", config, "--target", target, "--json"], { env, cwd: project, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  try {
    for (const target of ["claude-code", "codex"]) {
      const receipt = run(target, "install").result.receipt;
      assert.equal(run(target, "status").result.receipts[0].active, true);
      if (target === "codex") {
        const listing = JSON.parse(execFileSync("codex", ["plugin", "list", "--json"], { env, cwd: project, encoding: "utf8" }));
        const installed = listing.installed.find((p: { pluginId: string }) => p.pluginId === receipt.id);
        assert.ok(installed);
        const skill = join(codex, "plugins", "cache", receipt.marketplace, "standard-docs", receipt.version, "skills", "standard-docs");
        const out = execFileSync("python3", [join(skill, "prepare.py"), "--check"], { env, cwd: project, encoding: "utf8" });
        assert.ok(out.length > 0);
      }
      assert.equal(run(target, "uninstall").ok, true);
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("native mutation failure leaves recovery information and no successful receipt; status exposes drift", () => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "distro-failure-")));
  const repo = makeRepo({ ".claude-plugin/marketplace.json": JSON.stringify({ name: "fixture", plugins: [{ name: "fixture", source: "./" }] }), ".claude-plugin/plugin.json": JSON.stringify({ name: "fixture", version: "1.0.0" }) });
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo.dir, encoding: "utf8" }).trim();
  const config = join(temp, "catalog"), home = join(temp, "claude"), bin = join(temp, "bin");
  for (const p of [config, home, bin]) mkdirSync(p, { recursive: true });
  writeFileSync(join(config, "sources.yaml"), JSON.stringify({ version: 1, sources: [{ id: "fixture", repo: repo.dir, kind: "claude-marketplace", ref: commit }] }));
  writeFileSync(join(config, "sources.lock"), serializeLock({ version: 1, locked: [{ source: "fixture", repo: repo.dir, ref: commit, refKind: "commit", commit }] }));
  writeFileSync(join(bin, "claude"), '#!/usr/bin/env node\nif (process.argv.includes("list")) { console.log("[]"); } else { console.error("injected failure"); process.exit(1); }\n', { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: home, DISTRO_CACHE_DIR: join(temp, "cache") };
  const cmd = (command: string) => execFileSync(process.execPath, [join(ROOT, "src/cli.ts"), command, "fixture", "--dir", config, "--json"], { env, cwd: temp, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  try {
    const show = JSON.parse(cmd("show"));
    assert.equal(show.result.source.commit, commit);
    assert.equal(show.result.pkg.version, "1.0.0");
    assert.equal(show.result.support.codex.supported, true);
    const list = JSON.parse(execFileSync(process.execPath, [join(ROOT, "src/cli.ts"), "list", "--dir", config, "--json"], { env, cwd: temp, encoding: "utf8" }));
    assert.equal(list.packages[0].commit, commit);
    assert.throws(() => cmd("install"), (e: any) => /injected failure/.test(e.stdout));
    assert.equal(existsSync(join(home, "agent-distro", "state.json")), false);
    const recovery = JSON.parse(readFileSync(join(home, "agent-distro", "recovery.json"), "utf8"));
    assert.equal(recovery.operation, "install");
    assert.match(recovery.stage, /plugin marketplace add.*:pending$/);
    assert.deepEqual(recovery.completed, []);
    writeFileSync(join(home, "agent-distro", "state.json"), JSON.stringify({ version: 1, receipts: [{ source: "fixture", name: "fixture", marketplace: "test", id: "fixture@test", ref: commit, commit, version: "1.0.0", scope: "user", build: "/missing" }] }));
    assert.equal(JSON.parse(cmd("status")).result.receipts[0].active, false);
  } finally { rmSync(temp, { recursive: true, force: true }); rmSync(repo.dir, { recursive: true, force: true }); }
});
