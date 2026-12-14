import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { serializeLock } from "../src/config.ts";
import { isPortableRepository, projectLock, syncProject } from "../src/project.ts";
import { isolateCache, makeRepo, tmp, withFakeOpenCode } from "./helpers.ts";

test("project lock is deterministic, portable from the catalog, and replays the immutable commit", () => {
  isolateCache(); process.env.DISTRO_PROJECT_ALLOW_LOCAL_REPOS = "1";
  const repo = makeRepo({ ".claude-plugin/plugin.json": JSON.stringify({ name: "fixture", version: "1.0.0" }), "skills/example/SKILL.md": "---\nname: example\ndescription: Example\n---\nHello\n" });
  const commit = repo.commit("pin");
  const root = tmp(); const catalog = join(root, "catalog"), project = join(root, "project"), copy = join(root, "copy");
  mkdirSync(catalog); mkdirSync(project);
  const entry = { source: "fixture", name: "fixture", ref: "main", target: "claude-code" };
  writeFileSync(join(project, "installs.yaml"), JSON.stringify({ version: 1, installs: [entry] }));
  writeFileSync(join(catalog, "sources.yaml"), JSON.stringify({ version: 1, sources: [{ id: "fixture", repo: repo.url, kind: "claude-plugin", ref: "main" }] }));
  writeFileSync(join(catalog, "sources.lock"), serializeLock({ version: 1, locked: [{ source: "fixture", repo: repo.url, ref: "main", refKind: "branch", commit }] }));
  projectLock(catalog, project); const first = readFileSync(join(project, "installs.lock"), "utf8");
  projectLock(catalog, project); assert.equal(readFileSync(join(project, "installs.lock"), "utf8"), first);
  cpSync(project, copy, { recursive: true }); rmSync(catalog, { recursive: true });
  repo.commit("advance", { ".claude-plugin/plugin.json": JSON.stringify({ name: "fixture", version: "2.0.0" }) });
  let calls = 0;
  const fake = ((o: any) => { calls++; assert.equal(o.ref, commit); assert.equal(o.scope, "project"); return { commit: o.ref }; }) as any;
  assert.equal(syncProject(copy, true, fake).ok, true); assert.equal(calls, 0);
  assert.equal(syncProject(copy, false, fake).ok, true); assert.equal(calls, 1);
  writeFileSync(join(copy, "installs.yaml"), JSON.stringify({ version: 1, installs: [{ ...entry, ref: "other" }] }));
  assert.throws(() => syncProject(copy, false, fake), /stale/); assert.equal(calls, 1);
  writeFileSync(join(copy, "installs.yaml"), JSON.stringify({ version: 1, installs: [entry] }));
  writeFileSync(join(copy, "installs.lock"), first.replace(commit, "abc"));
  assert.throws(() => syncProject(copy), /invalid/);
  writeFileSync(join(copy, "installs.lock"), first);
  rmSync(join(copy, "installs.yaml")); symlinkSync(join(project, "installs.yaml"), join(copy, "installs.yaml"));
  assert.throws(() => syncProject(copy), /non-regular/);
  delete process.env.DISTRO_PROJECT_ALLOW_LOCAL_REPOS;
});

test("duplicate and unsupported plans fail before installation", () => {
  const project = tmp(); const item = { source: "x", name: "x", ref: "main", target: "gemini" };
  writeFileSync(join(project, "installs.yaml"), JSON.stringify({ version: 1, installs: [item] }));
  assert.throws(() => syncProject(project), /invalid/);
  item.target = "pi";
  writeFileSync(join(project, "installs.yaml"), JSON.stringify({ version: 1, installs: [item, item] }));
  assert.throws(() => syncProject(project), /duplicate or conflicting/);
});

 test("portable repositories follow Git normalization and exclude machine-local locations", () => {
  for (const repo of ["./repo", "../repo", "/tmp/repo", "file:///tmp/repo", "repo", "github:../repo"]) assert.equal(isPortableRepository(repo), false, repo);
  for (const repo of ["owner/repo", "github:owner/repo", "https://github.com/owner/repo.git", "ssh://git@github.com/owner/repo.git", "git@github.com:owner/repo.git"]) assert.equal(isPortableRepository(repo), true, repo);
});

test("mapped commands pass project preflight and sync into the OpenCode project", () => {
  isolateCache(); process.env.DISTRO_PROJECT_ALLOW_LOCAL_REPOS = "1";
  try {
    const repo = makeRepo({ ".claude-plugin/plugin.json": JSON.stringify({ name: "fixture" }), "commands/go.md": "---\ndescription: Go\n---\nReview $ARGUMENTS\n" });
    const commit = repo.commit("pin"); const root = tmp(); const catalog = join(root, "catalog"), project = join(root, "project");
    mkdirSync(catalog); mkdirSync(project);
    writeFileSync(join(project, "installs.yaml"), JSON.stringify({ version: 1, installs: [{ source: "fixture", name: "fixture", ref: "main", target: "opencode" }] }));
    writeFileSync(join(catalog, "sources.yaml"), JSON.stringify({ version: 1, sources: [{ id: "fixture", repo: repo.url, kind: "claude-plugin", ref: "main" }] }));
    writeFileSync(join(catalog, "sources.lock"), serializeLock({ version: 1, locked: [{ source: "fixture", repo: repo.url, ref: "main", refKind: "branch", commit }] }));
    projectLock(catalog, project);
    assert.equal(syncProject(project).ok, true);
    assert.match(readFileSync(join(project, ".opencode/commands/go.md"), "utf8"), /Review \$ARGUMENTS/);
  } finally { delete process.env.DISTRO_PROJECT_ALLOW_LOCAL_REPOS; }
});

test("Pi project lock and sync accept supported rules and hooks", { skip: process.env.DISTRO_PI_TESTS !== "1", timeout: 180000 }, () => {
  isolateCache();
  const old = { local: process.env.DISTRO_PROJECT_ALLOW_LOCAL_REPOS, agent: process.env.PI_CODING_AGENT_DIR, offline: process.env.PI_OFFLINE };
  process.env.DISTRO_PROJECT_ALLOW_LOCAL_REPOS = "1"; process.env.PI_OFFLINE = "1";
  const repo = makeRepo({ "components/plugins/fixture/plugin.yaml": "name: fixture\ncomponents:\n  - components/rules/policy\n  - components/hooks/guard\n", "components/rules/policy/rules.md": "RULE_FIXTURE_MARKER\n", "components/hooks/guard/hook.yaml": "name: guard\ncontract: distro-deny-pass-v1\nevent: before-tool-call\nruntime: node\nentrypoint: guard.cjs\n", "components/hooks/guard/guard.cjs": "console.log(JSON.stringify({decision: 'pass'}));\n" });
  const commit = repo.commit("pin"); const root = tmp(); const catalog = join(root, "catalog"), project = join(root, "project"), agent = join(root, "agent");
  mkdirSync(catalog); mkdirSync(project); mkdirSync(agent); process.env.PI_CODING_AGENT_DIR = agent;
  writeFileSync(join(agent, "trust.json"), JSON.stringify({ [project]: true }));
  try {
    writeFileSync(join(project, "installs.yaml"), JSON.stringify({ version: 1, installs: [{ source: "fixture", name: "fixture", ref: "main", target: "pi" }] }));
    writeFileSync(join(catalog, "sources.yaml"), JSON.stringify({ version: 1, sources: [{ id: "fixture", repo: repo.url, kind: "toolbox", ref: "main" }] }));
    writeFileSync(join(catalog, "sources.lock"), serializeLock({ version: 1, locked: [{ source: "fixture", repo: repo.url, ref: "main", refKind: "branch", commit }] }));
    projectLock(catalog, project);
    const result = syncProject(project); assert.equal(result.ok, true, JSON.stringify(result));
    assert.match(readFileSync(join(project, "AGENTS.md"), "utf8"), /RULE_FIXTURE_MARKER/);
  } finally {
    for (const [key, value] of [["DISTRO_PROJECT_ALLOW_LOCAL_REPOS", old.local], ["PI_CODING_AGENT_DIR", old.agent], ["PI_OFFLINE", old.offline]] as const) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenCode permission hook passes project lock and sync", () => withFakeOpenCode("opencode v2.4.1", () => {
  isolateCache(); const old = process.env.DISTRO_PROJECT_ALLOW_LOCAL_REPOS; process.env.DISTRO_PROJECT_ALLOW_LOCAL_REPOS = "1";
  const root = tmp(); const catalog = join(root, "catalog"), project = join(root, "project"); mkdirSync(catalog); mkdirSync(project);
  try {
    const repo = makeRepo({ "components/plugins/fixture/plugin.yaml": "name: fixture\ncomponents:\n  - components/hooks/guard\n", "components/hooks/guard/hook.yaml": "name: guard\ncontract: distro-deny-pass-v1\nevent: before-tool-call\nruntime: node\nentrypoint: check.cjs\nopencode: permission-v2\n", "components/hooks/guard/check.cjs": "console.log(JSON.stringify({decision:'pass'}));\n" });
    const commit = repo.commit("pin");
    writeFileSync(join(project, "installs.yaml"), JSON.stringify({ version: 1, installs: [{ source: "fixture", name: "fixture", ref: "main", target: "opencode" }] }));
    writeFileSync(join(catalog, "sources.yaml"), JSON.stringify({ version: 1, sources: [{ id: "fixture", repo: repo.url, kind: "toolbox", ref: "main" }] }));
    writeFileSync(join(catalog, "sources.lock"), serializeLock({ version: 1, locked: [{ source: "fixture", repo: repo.url, ref: "main", refKind: "branch", commit }] }));
    withFakeOpenCode("opencode v1.19.5", () => assert.throws(() => projectLock(catalog, project), /OpenCode 2\.4\.1/));
    projectLock(catalog, project); const result = syncProject(project); assert.equal(result.ok, true, JSON.stringify(result));
    assert.match(readFileSync(join(project, ".opencode/plugins/distro-fixture-guard.js"), "utf8"), /permission.hook/);
  } finally { if (old === undefined) delete process.env.DISTRO_PROJECT_ALLOW_LOCAL_REPOS; else process.env.DISTRO_PROJECT_ALLOW_LOCAL_REPOS = old; rmSync(root, { recursive: true, force: true }); }
}));
