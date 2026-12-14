import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, chmodSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertSafePath, checkOwnedFile, mergeOwnedEntries, writeOwnedFile } from "../src/portable-native.ts";

test("owned files refuse collisions and detect content or mode edits", () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "distro-owned-"));
  try {
    const path = join(dir, "nested", "file");
    const digest = writeOwnedFile(path, Buffer.from("content"), 0o755);
    checkOwnedFile(path, digest);
    assert.throws(() => writeOwnedFile(path, Buffer.from("other"), 0o644));
    chmodSync(path, 0o644);
    assert.throws(() => checkOwnedFile(path, digest), /edited/);
    writeFileSync(path, "other");
    assert.throws(() => checkOwnedFile(path, digest), /edited/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("refuses symlink ancestors and dangling links", () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "distro-owned-"));
  try {
    mkdirSync(join(dir, "real"));
    symlinkSync(join(dir, "real"), join(dir, "link"));
    symlinkSync(join(dir, "missing"), join(dir, "dangling"));
    assert.throws(() => assertSafePath(join(dir, "link", "file")), /unsafe/);
    assert.throws(() => assertSafePath(join(dir, "dangling")), /unsafe/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("configuration merge preserves unrelated entries and refuses collisions", () => {
  const current = { existing: { command: "x" } };
  assert.deepEqual(mergeOwnedEntries(current, { added: { command: "y" } }), { ...current, added: { command: "y" } });
  assert.deepEqual(current, { existing: { command: "x" } });
  assert.throws(() => mergeOwnedEntries(current, { existing: {} }), /already exists/);
});
