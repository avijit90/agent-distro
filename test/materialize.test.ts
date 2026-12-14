import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { materialize } from "../src/materialize.ts";
import { MemoryTree } from "../src/tree.ts";

test("materializes linked in-repository files and executable modes", () => {
  const temp = mkdtempSync(join(tmpdir(), "distro-materialize-"));
  try {
    const tree = new MemoryTree("fixture").addFile("components/tool/run", "hello", { mode: "100755" }).addSymlink("plugin/tool", "../components/tool");
    const dest = join(temp, "build");
    materialize(tree, "plugin", dest);
    assert.equal(readFileSync(join(dest, "tool/run"), "utf8"), "hello");
    assert.equal(statSync(join(dest, "tool/run")).mode & 0o777, 0o755);
    assert.throws(() => materialize(tree, "plugin", dest));
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("rejects escaping and dangling links before creating the destination", () => {
  const temp = mkdtempSync(join(tmpdir(), "distro-materialize-"));
  try {
    for (const target of ["../../outside", "missing", "/etc/passwd"]) {
      const tree = new MemoryTree("fixture").addSymlink("plugin/link", target);
      assert.throws(() => materialize(tree, "plugin", join(temp, "build")));
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
