import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BoundaryError, isWithin, manifestPath, resolveWithin } from "../src/paths.ts";
import { MemoryTree, realpath, walkFiles } from "../src/tree.ts";
import { memTree } from "./helpers.ts";

describe("repo-relative path rules", () => {
  it("normalises inside the root", () => {
    assert.equal(resolveWithin("a/b", "../c/./d"), "a/c/d");
    assert.equal(resolveWithin("", "x//y"), "x/y");
  });
  it("refuses to climb above the root", () => {
    assert.throws(() => resolveWithin("a", "../../x"), (e: unknown) => e instanceof BoundaryError && e.code === "escapes-root");
    assert.throws(() => resolveWithin("", ".."), BoundaryError);
  });
  it("refuses absolute, backslash and NUL paths", () => {
    for (const bad of ["/etc/passwd", "C:/x", "a\\b", "a\0b"]) assert.throws(() => resolveWithin("", bad), BoundaryError, bad);
  });
  it("isWithin is segment-aware", () => {
    assert.ok(isWithin("a/b", "a/b/c"));
    assert.ok(!isWithin("a/b", "a/bc"));
    assert.ok(isWithin("", "anything"));
  });
  it("manifest paths must start with ./ and may not contain ..", () => {
    assert.equal(manifestPath("./skills/x"), "skills/x");
    assert.equal(manifestPath("."), "");
    assert.equal(manifestPath("./"), "");
    assert.throws(() => manifestPath("skills/x"), (e: unknown) => (e as BoundaryError).code === "path-not-relative");
    assert.throws(() => manifestPath("./a/../../x"), (e: unknown) => (e as BoundaryError).code === "path-traversal");
    assert.throws(() => manifestPath("/abs"), BoundaryError);
  });
});

describe("symlink traversal stays inside the repository", () => {
  const t = memTree({
    "components/skills/x/SKILL.md": "x",
    "components/skills/x/ref/a.md": "a",
    "plugin/skills/x": { link: "../../components/skills/x" },
    "plugin/chain": { link: "skills/x" },
    "plugin/file-link": { link: "../components/skills/x/SKILL.md" },
    "plugin/escape": { link: "../../../outside" },
    "plugin/deep-escape": { link: "skills/../../../../x" },
    "plugin/absolute": { link: "/etc/passwd" },
    "plugin/dangling": { link: "nope" },
    "plugin/loop-a": { link: "loop-b" },
    "plugin/loop-b": { link: "loop-a" },
  });

  it("follows a relative link to a directory elsewhere in the repo", () => {
    const r = realpath(t, "plugin/skills/x");
    assert.ok(r.ok);
    assert.equal(r.path, "components/skills/x");
    assert.deepEqual(r.links, ["plugin/skills/x"]);
  });
  it("follows a chain of links and a link used as a path prefix", () => {
    const r = realpath(t, "plugin/chain/ref/a.md");
    assert.ok(r.ok);
    assert.equal(r.path, "components/skills/x/ref/a.md");
    const f = realpath(t, "plugin/file-link");
    assert.ok(f.ok && f.entry.type === "file");
  });
  it("rejects links that leave the repo, absolute links, loops and dangling links", () => {
    const code = (p: string): string => {
      const r = realpath(t, p);
      return r.ok ? "ok" : r.code;
    };
    assert.equal(code("plugin/escape"), "escapes-root");
    assert.equal(code("plugin/deep-escape"), "escapes-root");
    assert.equal(code("plugin/absolute"), "absolute-link");
    assert.equal(code("plugin/dangling"), "missing");
    assert.equal(code("plugin/loop-a"), "loop");
  });
  it("walkFiles reports bad links and keeps the good ones as seen through the link", () => {
    const w = walkFiles(t, "plugin");
    const rels = w.files.map((f) => f.rel);
    assert.ok(rels.includes("skills/x/SKILL.md"));
    assert.ok(rels.includes("chain/ref/a.md"), "a link to a link is followed");
    assert.equal(w.files.find((f) => f.rel === "skills/x/ref/a.md")?.real, "components/skills/x/ref/a.md");
    assert.ok(w.files.find((f) => f.rel === "skills/x/ref/a.md")?.linked);
    const bad = w.issues.map((i) => i.code).sort();
    assert.ok(bad.includes("symlink-escapes-root"));
    assert.ok(bad.includes("symlink-absolute-link"));
    assert.ok(bad.includes("dangling-symlink"));
  });
  it("detects a directory cycle created by a link to an ancestor", () => {
    const c = new MemoryTree("0".repeat(40));
    c.addFile("d/f.txt", "f").addSymlink("d/up", "..");
    const w = walkFiles(c, "d");
    assert.deepEqual(w.files.map((f) => f.rel), ["f.txt"]);
    assert.ok(w.issues.some((i) => i.code === "loop"));
  });
  it("does not follow submodules", () => {
    const s = new MemoryTree("0".repeat(40)).addSubmodule("vendor/lib").addFile("vendor/a", "a");
    const r = realpath(s, "vendor/lib");
    assert.ok(!r.ok && r.code === "submodule");
    assert.ok(walkFiles(s, "vendor").issues.some((i) => i.code === "submodule"));
  });
});
