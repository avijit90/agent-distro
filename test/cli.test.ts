import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { catalogSchema } from "../src/schemas/catalog.ts";
import { ROOT, git, makeRepo, skillMd, tmp } from "./helpers.ts";

const cache = tmp("distro-cache-");

function distro(dir: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [join(ROOT, "src/cli.ts"), ...args, "--dir", dir], {
    encoding: "utf8",
    env: { ...process.env, DISTRO_CACHE_DIR: cache },
  });
  return { code: r.status, out: r.stdout, err: r.stderr, json: () => JSON.parse(r.stdout) as Record<string, any> };
}

function project() {
  const repo = makeRepo({
    ".claude-plugin/marketplace.json": JSON.stringify({ name: "m", plugins: [{ name: "p", source: "./p" }] }),
    "p/.claude-plugin/plugin.json": JSON.stringify({ name: "p", version: "1.2.0" }),
    "p/skills/one/SKILL.md": skillMd("one"),
    "p/commands/go.md": "---\ndescription: go\n---\n",
    "p/agents/a.md": "---\nname: a\n---\nSee ${CLAUDE_PLUGIN_ROOT}/tools/x.sh\n",
    "p/tools/x.sh": "#!/bin/sh",
  });
  git(repo.dir, "tag", "-a", "v1.2.0", "-m", "v1.2.0");
  const dir = tmp("distro-project-");
  writeFileSync(join(dir, "sources.yaml"), `version: 1\nsources:\n  - id: demo\n    repo: ${repo.url}\n    ref: v1.2.0\n    kind: claude-marketplace\n`);
  return { repo, dir };
}

describe("distro CLI", () => {
  it("reports four client targets and routes OpenCode project status without native inference", () => {
    const { dir } = project();
    assert.equal(distro(dir, "lock").code, 0);
    const packages = distro(dir, "list", "--json").json().packages;
    assert.deepEqual(Object.keys(packages[0].support), ["claude-code", "codex", "opencode", "pi"]);
    const state = distro(dir, "status", "p", "--target", "opencode", "--scope", "project", "--project", realpathSync(dir), "--json");
    assert.equal(state.code, 0, state.out);
    assert.deepEqual(state.json().result.receipts, []);
  });
  it("every command has --json and every JSON document carries ok and command", () => {
    const { dir } = project();
    for (const cmd of ["lock", "catalog", "validate"]) {
      if (cmd === "validate") distro(dir, "catalog", "--write");
      const r = distro(dir, cmd, "--json");
      const j = r.json();
      assert.equal(typeof j.ok, "boolean", cmd);
      assert.equal(j.command, cmd);
    }
    assert.equal(distro(dir, "--version", "--json").json().ok, true);
  });

  it("lock writes sources.lock, and a second lock changes nothing; lock --check passes then fails when the tag moves", () => {
    const { repo, dir } = project();
    const a = distro(dir, "lock", "--json");
    assert.equal(a.code, 0);
    const lock1 = readFileSync(join(dir, "sources.lock"), "utf8");
    assert.equal(a.json().lock.locked[0].refKind, "tag");
    const b = distro(dir, "lock", "--json");
    assert.deepEqual(b.json().changed, []);
    assert.equal(readFileSync(join(dir, "sources.lock"), "utf8"), lock1, "byte-identical after re-resolving");
    const ok = distro(dir, "lock", "--check", "--json");
    assert.equal(ok.code, 0);
    assert.equal(ok.json().ok, true);
    repo.commit("move", { "p/skills/two/SKILL.md": skillMd("two") });
    git(repo.dir, "tag", "-f", "-a", "v1.2.0", "-m", "moved");
    const stale = distro(dir, "lock", "--check", "--json");
    assert.equal(stale.code, 1);
    assert.equal(stale.json().differences[0].kind, "changed");
    assert.equal(readFileSync(join(dir, "sources.lock"), "utf8"), lock1, "--check never writes");
    const refused = distro(dir, "lock", "--json");
    assert.equal(refused.code, 1);
    assert.match(refused.json().error.message, /--allow-moved-tags/);
    assert.equal(readFileSync(join(dir, "sources.lock"), "utf8"), lock1, "write mode also requires an explicit tag change decision");
    assert.equal(distro(dir, "lock", "--allow-moved-tags", "--json").code, 0);
  });

  it("catalog --json is valid against the catalog schema and reads the locked commit, not the moved tag", () => {
    const { repo, dir } = project();
    distro(dir, "lock");
    const locked = git(repo.dir, "rev-parse", "v1.2.0^{commit}");
    repo.commit("move", { "p/skills/two/SKILL.md": skillMd("two") });
    git(repo.dir, "tag", "-f", "-a", "v1.2.0", "-m", "moved");
    const r = distro(dir, "catalog", "--json");
    assert.equal(r.code, 0, r.err);
    const cat = catalogSchema.parse(r.json().catalog);
    assert.equal(cat.sources[0]!.commit, locked);
    const p = cat.sources[0]!.packages[0]!;
    assert.equal(p.version, "1.2.0");
    assert.equal(p.components.skills.length, 1, "the skill added after the lock is not seen");
    assert.deepEqual(p.extras.map((e) => `${e.kind}/${e.name}`), ["command/go"]);
    assert.equal(p.tokens.length, 1);
    assert.equal(p.preserved[0]?.path, "p/tools");
  });

  it("catalog --write seeds a kinds/ file for every extra kind found and writes extras/; validate then passes; --check detects drift", () => {
    const { dir } = project();
    distro(dir, "lock");
    const w = distro(dir, "catalog", "--write", "--json");
    assert.equal(w.code, 0, w.err);
    assert.deepEqual(w.json().written.kinds, ["kinds/command.yaml"]);
    assert.deepEqual(w.json().written.extras, ["extras/command/go/extra.yaml"]);
    const v = distro(dir, "validate", "--json");
    assert.equal(v.code, 0, v.out);
    assert.equal(v.json().kinds, 1);
    assert.equal(distro(dir, "catalog", "--check", "--json").code, 0);
    // a hand-made decision in kinds/ survives a re-run
    const kindFile = join(dir, "kinds/command.yaml");
    writeFileSync(kindFile, readFileSync(kindFile, "utf8").replace("codex: undecided", "codex: unsupported"));
    distro(dir, "catalog", "--write");
    assert.match(readFileSync(kindFile, "utf8"), /codex: unsupported/);
    // drift: an extra edited by hand no longer matches the locked source
    const extra = join(dir, "extras/command/go/extra.yaml");
    writeFileSync(extra, readFileSync(extra, "utf8").replace("purpose: go", "purpose: edited"));
    const drift = distro(dir, "catalog", "--check", "--json");
    assert.equal(drift.code, 1);
    assert.match(drift.json().problems[0], /differs/);
  });

  it("validate fails on a missing registry file, a bad placement and a lock that does not match sources.yaml", () => {
    const { dir } = project();
    distro(dir, "lock");
    distro(dir, "catalog", "--write");
    writeFileSync(join(dir, "kinds/command.yaml"), readFileSync(join(dir, "kinds/command.yaml"), "utf8").replace("pi: undecided", "pi: elsewhere"));
    const bad = distro(dir, "validate", "--json");
    assert.equal(bad.code, 1);
    assert.match(JSON.stringify(bad.json().problems), /expected native/);
    writeFileSync(join(dir, "kinds/command.yaml"), "");
    mkdirSync(join(dir, "kinds"), { recursive: true });
    const gone = distro(dir, "validate", "--json");
    assert.equal(gone.code, 1);
    writeFileSync(join(dir, "sources.yaml"), `version: 1\nsources:\n  - id: demo\n    repo: x\n    ref: other\n    kind: toolbox\n`);
    assert.match(JSON.stringify(distro(dir, "validate", "--json").json().problems), /no entry for demo@other/);
  });

  it("reports errors as JSON with a non-zero exit, and usage errors with exit 2", () => {
    const empty = tmp("distro-empty-");
    const r = distro(empty, "lock", "--json");
    assert.equal(r.code, 1);
    assert.equal(r.json().ok, false);
    assert.equal(r.json().error.code, "config");
    const bad = spawnSync(process.execPath, [join(ROOT, "src/cli.ts"), "frobnicate"], { encoding: "utf8" });
    assert.equal(bad.status, 2);
    const flag = spawnSync(process.execPath, [join(ROOT, "src/cli.ts"), "lock", "--nope"], { encoding: "utf8" });
    assert.equal(flag.status, 2);
  });

  it("keeps usage failures machine-readable, with matching ok and exit status", () => {
    const dir = tmp("distro-usage-");
    for (const args of [["--bogus", "--json"], ["--json"], ["lock", "--check=false", "--json"], ["catalog", "unexpected", "--json"]]) {
      const r = distro(dir, ...args);
      assert.equal(r.code, 2, args.join(" "));
      assert.equal(r.json().ok, false);
      assert.equal(r.json().error.code, "usage");
      assert.equal(r.err, "");
    }
    assert.equal(distro(dir, "--help", "--json").code, 0);
  });

  it("refuses multi-ref extra collisions before any writes and reports orphan descriptors", () => {
    const { repo, dir } = project();
    repo.commit("new command", { "p/commands/go.md": "---\ndescription: changed\n---\n" });
    git(repo.dir, "tag", "v2");
    writeFileSync(join(dir, "sources.yaml"), readFileSync(join(dir, "sources.yaml"), "utf8").replace("ref: v1.2.0", "refs: [v1.2.0, v2]"));
    assert.equal(distro(dir, "lock").code, 0);
    const collision = distro(dir, "catalog", "--write", "--json");
    assert.equal(collision.code, 1);
    assert.match(collision.json().collisions[0], /select --source and --ref/);
    assert.equal(existsSync(join(dir, "extras")), false);
    assert.equal(existsSync(join(dir, "kinds")), false);
    assert.equal(distro(dir, "catalog", "--ref", "v2", "--write", "--json").code, 0);
    const ghost = join(dir, "extras/command/ghost/extra.yaml");
    mkdirSync(join(dir, "extras/command/ghost"), { recursive: true });
    writeFileSync(ghost, readFileSync(join(dir, "extras/command/go/extra.yaml")));
    const check = distro(dir, "catalog", "--ref", "v2", "--check", "--json");
    assert.equal(check.code, 1);
    assert.ok(check.json().problems.some((p: string) => /ghost.*not produced/.test(p)));
  });

  it("ignores inherited Git working-tree context when resolving sources", () => {
    const { dir } = project();
    const r = spawnSync(process.execPath, [join(ROOT, "src/cli.ts"), "lock", "--dir", dir, "--json"], {
      encoding: "utf8", env: { ...process.env, DISTRO_CACHE_DIR: cache, GIT_DIR: "/does/not/exist", GIT_WORK_TREE: "/does/not/exist" },
    });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.equal(JSON.parse(r.stdout).ok, true);
  });

  it("an invalid sources.yaml is reported with the offending path, not a stack trace", () => {
    const dir = tmp("distro-bad-");
    writeFileSync(join(dir, "sources.yaml"), "version: 1\nsources:\n  - id: Bad\n    repo: x\n    kind: nope\n");
    const r = distro(dir, "lock", "--json");
    assert.equal(r.code, 1);
    assert.ok(r.json().error.issues.length >= 2);
    assert.match(r.json().error.issues.join("\n"), /sources\.0\.kind/);
    assert.ok(!r.out.includes("    at "));
  });

  it("an escaping symlink makes catalog fail with a non-zero exit", () => {
    const repo = makeRepo({
      "p/.claude-plugin/plugin.json": JSON.stringify({ name: "p" }),
      "p/skills/bad": { link: "../../../x" },
    });
    const dir = tmp("distro-esc-");
    writeFileSync(join(dir, "sources.yaml"), `version: 1\nsources:\n  - id: esc\n    repo: ${repo.url}\n    ref: main\n    kind: claude-plugin\n    path: p\n`);
    distro(dir, "lock");
    const r = distro(dir, "catalog", "--json");
    assert.equal(r.code, 1);
    assert.equal(r.json().ok, false);
  });
});
