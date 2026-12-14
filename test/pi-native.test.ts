import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openTree } from "../src/git.ts";
import { normalizeSource } from "../src/normalize.ts";
import { installPi, piProjectTrusted, statusPi, uninstallPi, type PiOptions } from "../src/pi-native.ts";
import { makeRepo } from "./helpers.ts";

test("Pi trust uses the nearest saved native decision without granting trust", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "distro-pi-trust-")));
  const agent = join(dir, "agent"), project = join(dir, "project"), nested = join(project, "nested");
  mkdirSync(agent); mkdirSync(nested, { recursive: true });
  try {
    assert.equal(piProjectTrusted(agent, nested), false);
    writeFileSync(join(agent, "trust.json"), JSON.stringify({ [project]: true }));
    assert.equal(piProjectTrusted(agent, nested), true);
    writeFileSync(join(agent, "trust.json"), JSON.stringify({ [project]: true, [nested]: false }));
    writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
    assert.equal(piProjectTrusted(agent, nested), false, "an explicit denial wins over the global default");
    assert.equal(piProjectTrusted(agent, project), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Pi project install refuses missing trust before creating installer state", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "distro-pi-no-trust-")));
  const prior = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
  try {
    assert.throws(() => installPi({ dir, name: "probe", scope: "project", project: dir }, {} as never), /trust is required/);
    assert.equal(existsSync(join(dir, "agent")), false);
  } finally { if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior; rmSync(dir, { recursive: true, force: true }); }
});

test("native Pi package lifecycle preserves unrelated MCP/rules and refuses drift", { skip: process.env.DISTRO_PI_TESTS !== "1", timeout: 180000 }, () => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "distro-pi-native-")));
  const project = join(temp, "project"), projectB = join(temp, "project-b"), agent = join(temp, "agent"); mkdirSync(project); mkdirSync(projectB); mkdirSync(agent);
  const original = Object.fromEntries(["PI_CODING_AGENT_DIR", "PI_OFFLINE", "DISTRO_CACHE_DIR"].map((key) => [key, process.env[key]]));
  process.env.PI_CODING_AGENT_DIR = agent; process.env.PI_OFFLINE = "1"; process.env.DISTRO_CACHE_DIR = join(temp, "cache");
  const server = `import json,sys\nfor line in sys.stdin:\n r=json.loads(line)\n if 'id' not in r: continue\n method=r.get('method')\n if method=='initialize': result={'protocolVersion':r.get('params',{}).get('protocolVersion','2025-06-18'),'capabilities':{'tools':{}},'serverInfo':{'name':'fixture','version':'1'}}\n elif method=='tools/list': result={'tools':[{'name':'marker','description':'Read a fixed fixture marker','inputSchema':{'type':'object','properties':{}}}]}\n elif method=='tools/call': result={'content':[{'type':'text','text':'PI_MCP_MARKER'}]}\n else: result={}\n print(json.dumps({'jsonrpc':'2.0','id':r['id'],'result':result}),flush=True)\n`;
  const repo = makeRepo({
    "components/plugins/probe/plugin.yaml": "name: probe\ncomponents:\n  - components/skills/marker\n  - components/rules/policy\n  - components/mcp/demo\n",
    "components/skills/marker/SKILL.md": "---\nname: marker\ndescription: Read a fixture marker\n---\nPI_SKILL_NEW\n",
    "components/rules/policy/rules.md": "PI_RULE_MARKER\n",
    "components/mcp/demo/mcp.yaml": JSON.stringify({ name: "demo", command: "python3", args: ["-u", "-c", server] }),
  });
  const first = repo.commit("old", { "components/skills/marker/SKILL.md": "---\nname: marker\ndescription: Read a fixture marker\n---\nPI_SKILL_OLD\n" });
  const second = repo.commit("new", { "components/skills/marker/SKILL.md": "---\nname: marker\ndescription: Read a fixture marker\n---\nPI_SKILL_NEW\n" });
  const select = (commit: string) => {
    const source = { id: "fixture", repo: repo.dir, ref: commit, kind: "toolbox" as const };
    const result = normalizeSource(source, { source: source.id, repo: source.repo, ref: commit, refKind: "commit", commit }, openTree(repo.dir, commit));
    assert.ok(!result.diagnostics.some((d) => d.severity === "error"));
    return { source: result, pkg: result.packages[0]! };
  };
  writeFileSync(join(agent, "trust.json"), JSON.stringify({ [project]: true, [projectB]: true }));
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ theme: "kept-theme" }));
  mkdirSync(join(project, ".pi")); writeFileSync(join(project, ".pi", "settings.json"), JSON.stringify({ theme: "project-theme" }));
  try {
    const user: PiOptions = { dir: temp, name: "probe", scope: "user", project };
    const a: PiOptions = { ...user, scope: "project" };
    const b: PiOptions = { ...a, project: projectB };
    const u = installPi(user, select(second)).receipt;
    const ar = installPi(a, select(first)).receipt;
    const br = installPi(b, select(first)).receipt;
    assert.notEqual(u.build, ar.build);
    assert.equal(ar.build, br.build, "equal commits may share intact builds");
    assert.equal(statusPi(user).receipts[0]!.active, true);
    assert.equal(statusPi(a).receipts[0]!.active, true);
    assert.equal(statusPi(b).receipts[0]!.active, true);
    installPi(a, select(second));
    assert.equal(statusPi(b).receipts[0]!.active, true);
    assert.equal(statusPi(user).receipts[0]!.active, true);
    uninstallPi(a);
    assert.equal(statusPi(b).receipts[0]!.active, true);
    assert.equal(statusPi(user).receipts[0]!.active, true);
    uninstallPi(b); uninstallPi(user);
    for (const scope of ["user", "project"] as const) {
      const o: PiOptions = { dir: temp, name: "probe", scope, project };
      const mcpPath = join(scope === "user" ? agent : join(project, ".pi"), "mcp.json");
      const rules = join(scope === "user" ? agent : project, "AGENTS.md");
      writeFileSync(mcpPath, JSON.stringify({ custom: "preserved" })); writeFileSync(rules, "user-authored instructions\n");
      const installed = installPi(o, select(second));
      assert.equal(installed.dropped.some((s) => s.includes("rule:") || s.includes("mcp:")), false);
      assert.equal(statusPi(o).receipts[0]!.active, true);
      console.log(`${scope}: ${statusPi(o).native.trim()}`);
      assert.match(readFileSync(rules, "utf8"), /PI_RULE_MARKER/);
      assert.equal(JSON.parse(readFileSync(mcpPath, "utf8")).mcpServers.demo.command, "python3");
      assert.equal(installPi(o, select(second)).receipt.build, installed.receipt.build, "same commit is idempotent");
      const changed = installPi(o, select(first));
      assert.equal(statusPi(o).receipts[0]!.active, true);
      assert.match(readFileSync(join(changed.receipt.build, "skills", "marker", "SKILL.md"), "utf8"), /PI_SKILL_OLD/);
      assert.equal(existsSync(installed.receipt.build), false, "unused previous owned build is removed");
      const extra = join(changed.receipt.build, "user-added.txt"); writeFileSync(extra, "keep me");
      assert.equal(statusPi(o).receipts[0]!.active, false);
      assert.throws(() => uninstallPi(o), /drift/); assert.equal(existsSync(extra), true);
      rmSync(extra); assert.equal(statusPi(o).receipts[0]!.active, true);
      const beforeRuleEdit = readFileSync(rules, "utf8"); writeFileSync(rules, beforeRuleEdit.replace("PI_RULE_MARKER", "edited rule"));
      assert.throws(() => uninstallPi(o), /drift/); writeFileSync(rules, beforeRuleEdit);
      assert.equal(uninstallPi(o).removed.commit, first);
      assert.equal(statusPi(o).receipts.length, 0);
      assert.equal(existsSync(changed.receipt.build), false);
      assert.equal(readFileSync(rules, "utf8"), "user-authored instructions\n");
      assert.deepEqual(JSON.parse(readFileSync(mcpPath, "utf8")), { custom: "preserved" });
    }
    assert.equal(JSON.parse(readFileSync(join(agent, "settings.json"), "utf8")).theme, "kept-theme");
    assert.equal(JSON.parse(readFileSync(join(project, ".pi", "settings.json"), "utf8")).theme, "project-theme");
  } finally {
    for (const [key, value] of Object.entries(original)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(temp, { recursive: true, force: true }); rmSync(repo.dir, { recursive: true, force: true });
  }
});

import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
test("Pi removal retains concurrent additions to distro-created files", { skip: process.env.DISTRO_PI_TESTS !== "1", timeout: 60000 }, () => {
  for (const file of ["mcp.json", "AGENTS.md"]) {
    const temp = realpathSync(mkdtempSync(join(tmpdir(), "distro-pi-concurrent-")));
    const agent = join(temp, "agent"); mkdirSync(agent);
    const prior = process.env.PI_CODING_AGENT_DIR, priorCache = process.env.DISTRO_CACHE_DIR; process.env.PI_CODING_AGENT_DIR = agent; process.env.DISTRO_CACHE_DIR = join(temp, "cache");
    const repo = makeRepo({
      "components/plugins/probe/plugin.yaml": "name: probe\ncomponents:\n  - components/rules/policy\n  - components/mcp/demo\n",
      "components/rules/policy/rules.md": "PI_RULE_MARKER\n",
      "components/mcp/demo/mcp.yaml": JSON.stringify({ name: "demo", command: "fixture" }),
    });
    const commit = repo.commit("pin");
    const source = normalizeSource({ id: "fixture", repo: repo.dir, ref: commit, kind: "toolbox" }, { source: "fixture", repo: repo.dir, ref: commit, refKind: "commit", commit }, openTree(repo.dir, commit));
    const options: PiOptions = { dir: temp, project: temp, scope: "user", name: "probe" };
    const original = childProcess.execFileSync;
    try {
      installPi(options, { source, pkg: source.packages[0]! });
      let injected = false;
      childProcess.execFileSync = ((command: any, args: any[], ...rest: any[]) => {
        const result = (original as any)(command, args, ...rest);
        if (command === "pi" && args[0] === "remove") {
          injected = true;
          const path = join(agent, file);
          writeFileSync(path, file === "mcp.json" ? JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), unrelated: "keep-concurrent" }) : readFileSync(path, "utf8") + "keep-concurrent\n");
        }
        return result;
      }) as typeof childProcess.execFileSync;
      syncBuiltinESMExports();
      assert.throws(() => uninstallPi(options), /changed concurrently/);
      assert.equal(injected, true);
      assert.match(readFileSync(join(agent, file), "utf8"), /keep-concurrent/);
      assert.equal(existsSync(join(agent, "agent-distro/recovery.json")), true);
    } finally {
      childProcess.execFileSync = original; syncBuiltinESMExports();
      if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior;
      if (priorCache === undefined) delete process.env.DISTRO_CACHE_DIR; else process.env.DISTRO_CACHE_DIR = priorCache;
      rmSync(temp, { recursive: true, force: true }); rmSync(repo.dir, { recursive: true, force: true });
    }
  }
});

test("Pi portable hook package installs, reports ownership and uninstalls", { skip: process.env.DISTRO_PI_TESTS !== "1", timeout: 180000 }, () => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "distro-pi-hook-")));
  const project = join(temp, "project"), agent = join(temp, "agent"); mkdirSync(project); mkdirSync(agent);
  const original = Object.fromEntries(["PI_CODING_AGENT_DIR", "PI_OFFLINE", "DISTRO_CACHE_DIR"].map((key) => [key, process.env[key]]));
  process.env.PI_CODING_AGENT_DIR = agent; process.env.PI_OFFLINE = "1"; process.env.DISTRO_CACHE_DIR = join(temp, "cache");
  const repo = makeRepo({
    "components/plugins/probe/plugin.yaml": "name: probe\ncomponents:\n  - components/hooks/guard\n",
    "components/hooks/guard/hook.yaml": "name: guard\ncontract: distro-deny-pass-v1\nevent: before-tool-call\nruntime: node\nentrypoint: guard.cjs\n",
    "components/hooks/guard/guard.cjs": "console.log(JSON.stringify({decision:'pass'}));\n",
  });
  const commit = repo.commit("pin");
  const src = { id: "fixture", repo: repo.dir, ref: commit, kind: "toolbox" as const };
  const source = normalizeSource(src, { source: src.id, repo: src.repo, ref: commit, refKind: "commit", commit }, openTree(repo.dir, commit));
  const o: PiOptions = { dir: temp, name: "probe", scope: "project", project };
  writeFileSync(join(agent, "trust.json"), JSON.stringify({ [project]: true }));
  try {
    const result = installPi(o, { source, pkg: source.packages[0]! });
    assert.deepEqual(result.dropped, []);
    assert.equal(statusPi(o).receipts[0]?.active, true);
    assert.equal(existsSync(join(result.receipt.build, "extensions/guard.ts")), true);
    uninstallPi(o);
    assert.equal(statusPi(o).receipts.length, 0);
    assert.equal(existsSync(result.receipt.build), false);
  } finally {
    for (const [key, value] of Object.entries(original)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    rmSync(temp, { recursive: true, force: true });
  }
});
