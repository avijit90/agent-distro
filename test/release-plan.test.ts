import { test } from "node:test";
import assert from "node:assert/strict";
import { planTags } from "../src/release-plan.ts";
const ref = `refs/tags/package/61/62/63/${"1".repeat(40)}/pi/${"4".repeat(40)}`;
const oid = "2".repeat(40);
test("publication planning is idempotent and refuses changed tags", () => {
  assert.deepEqual(planTags({ [ref]: oid }, {}), { create: [{ ref, commit: oid }], unchanged: [] });
  assert.deepEqual(planTags({ [ref]: oid }, { [ref]: oid }), { create: [], unchanged: [{ ref, commit: oid }] });
  assert.throws(() => planTags({ [ref]: oid }, { [ref]: "3".repeat(40) }), /tag conflict/);
  assert.throws(() => planTags({ "refs/heads/main": oid }, {}), /invalid proposed/);
});

test("planner ignores repository clean filters and line-ending settings", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const root = mkdtempSync(join(tmpdir(), "release-plan-"));
  const repo = join(root, "repo"), remote = join(root, "remote.git"), output = join(root, "output"), marker = join(root, "filter-ran");
  const run = (cwd: string, cmd: string, args: string[], env = process.env) => execFileSync(cmd, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  try {
    mkdirSync(repo); mkdirSync(remote);
    run(repo, "git", ["init", "-q"]); run(remote, "git", ["init", "--bare", "-q"]);
    run(repo, "git", ["remote", "add", "origin", remote]);
    const identity = `packages/demo/demo/${"1".repeat(40)}`;
    mkdirSync(join(output, identity, "pi"), { recursive: true });
    writeFileSync(join(output, identity, "pi", "package.json"), '{"name":"x"}\r\n');
    writeFileSync(join(output, "release.json"), JSON.stringify({ packages: [{ path: identity, tag: `package/61/62/63/${"1".repeat(40)}`, targets: { pi: { available: true, path: "pi" } } }] }));
    const script = fileURLToPath(new URL("../scripts/plan-release.ts", import.meta.url));
    const before = run(repo, process.execPath, [script, output]);
    writeFileSync(join(repo, ".gitattributes"), "* filter=evil text\n");
    run(repo, "git", ["config", "core.autocrlf", "true"]);
    run(repo, "git", ["config", "filter.evil.clean", `touch ${marker}`]);
    run(repo, "git", ["config", "filter.evil.required", "true"]);
    assert.equal(run(repo, process.execPath, [script, output]), before);
    assert.equal(existsSync(marker), false);
    const planned = JSON.parse(before) as { create: { ref: string; commit: string }[] };
    const item = planned.create[0]!;
    run(repo, "git", ["push", "-q", "origin", `${item.commit}:${item.ref}`]);
    assert.equal(run(remote, "git", ["show", `${item.ref}:package.json`]), '{"name":"x"}\r\n');
    const replay = JSON.parse(run(repo, process.execPath, [script, output]));
    assert.equal(replay.create.length, 0);
    assert.equal(replay.unchanged[0].ref, item.ref);
    writeFileSync(join(output, identity, "pi", "package.json"), '{"name":"changed"}\n');
    const changed = JSON.parse(run(repo, process.execPath, [script, output]));
    assert.equal(changed.create.length, 1);
    assert.notEqual(changed.create[0].ref, item.ref);
    const publishEnv = { ...process.env, DISTRO_RELEASE_PUBLISH: "1" };
    assert.throws(() => run(repo, process.execPath, [script, output, "--execute"], publishEnv));
    assert.throws(() => run(remote, "git", ["show-ref", "--heads"]));
    assert.equal(JSON.parse(readFileSync(join(output, "release.json"), "utf8")).packages.length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
