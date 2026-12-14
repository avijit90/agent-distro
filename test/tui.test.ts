import { test } from "node:test";
import { strict as assert } from "node:assert";
import { TuiController, nativeOperations } from "../src/tui.ts";
import type { Catalog } from "../src/schemas/catalog.ts";
import type { Options } from "../src/native.ts";

const catalog = { ok: true, sources: ["v1", "v2"].map((ref, i) => ({ id: "source", ref, commit: String(i).repeat(40), packages: [{ name: "example", version: ref, builtVersion: ref }] })) } as unknown as Catalog;
const enter = { return: true }, down = { downArrow: true }, right = { rightArrow: true };
test("navigates versions and installed grid; passes selected fields to native operations", () => {
  const calls: Options[] = [];
  const ops = { ...nativeOperations, support: () => ({ supported: true, dropped: [] }), status: (o: Options) => { calls.push(o); return { receipts: [], native: [] }; }, install: (o: Options) => { calls.push(o); return { receipt: { name: o.name, version: o.ref }, dropped: [] } as unknown as ReturnType<typeof nativeOperations.install>; } };
  const c = new TuiController("/catalog", catalog, ops, "/project");
  assert.equal(calls.length, 0);
  c.key("", enter); assert.equal(c.screen, "versions");
  c.key("", down); c.key("i", {}); assert.equal(c.screen, "installed");
  assert.equal(calls.length, 8); assert.ok(c.grid.some(line => line.includes("gemini / user: unsupported")));
  c.key("f", {}); assert.equal(c.screen, "form");
  c.key("", down); c.key("", right); c.key("", down); c.key("", right);
  c.key("", down); c.key("", down); c.key("", enter);
  assert.deepEqual(calls.at(-1), { dir: "/catalog", source: "source", name: "example", ref: "v2", target: "codex", scope: "project", project: "/project" });
  assert.match(c.message, /succeeded/);
  c.key("b", {}); assert.equal(c.screen, "versions"); c.key("b", {}); assert.equal(c.screen, "catalog");
});
test("shows errors and refuses unsupported targets without a native call", () => {
  let calls = 0;
  const ops = { ...nativeOperations, status: () => ({ receipts: [{ name: "example", version: "v1", commit: "0".repeat(40) }], native: [] }) as unknown as ReturnType<typeof nativeOperations.status>, support: () => ({ supported: true, dropped: [] }), uninstall: () => { calls++; throw new Error("native failed"); } };
  const c = new TuiController("/catalog", catalog, ops);
  c.key("", enter); c.key("", enter);
  for (let i = 0; i < 5; i++) c.key("", down);
  c.key("", enter); assert.match(c.message, /native failed/); assert.doesNotMatch(c.message, /succeeded/);
  c.field = 1; for (let i = 0; i < 4; i++) c.key("", right); c.field = 5; c.key("", enter);
  assert.match(c.message, /not supported/); assert.equal(calls, 1);
});
test("refuses an unsupported package capability before invoking installation", () => {
  let calls = 0;
  const ops = { ...nativeOperations, support: () => ({ supported: false, dropped: [], reason: "requires an unavailable adapter" }), install: () => { calls++; throw new Error("should not run"); } };
  const c = new TuiController("/catalog", catalog, ops);
  c.key("", enter); c.key("", enter); c.field = 4; c.key("", enter);
  assert.equal(calls, 0); assert.match(c.message, /unavailable adapter/);
});


test("uninstall refuses a different selected commit on every supported client", () => {
  for (let target = 0; target < 4; target++) {
    let removed = 0;
    const ops = { ...nativeOperations,
      status: () => ({ receipts: [{ name: "example", version: "v2", commit: "1".repeat(40) }], native: [] }) as unknown as ReturnType<typeof nativeOperations.status>,
      uninstall: () => { removed++; return { removed: { name: "example", version: "v2" } } as unknown as ReturnType<typeof nativeOperations.uninstall>; },
    };
    const c = new TuiController("/catalog", catalog, ops, "/project");
    c.key("", enter); c.key("", enter); c.target = target; c.field = 5;
    c.key("", enter); assert.equal(removed, 0); assert.match(c.message, /Installed version v2 differs from selected ref v1/);
    c.version = 1; c.key("", enter); assert.equal(removed, 1); assert.match(c.message, /uninstall succeeded: example@v2/);
  }
});

test("uninstall refuses missing or ambiguous receipts", () => {
  for (const receipts of [[], [{ commit: "0".repeat(40) }, { commit: "0".repeat(40) }]]) {
    let removed = 0;
    const ops = { ...nativeOperations,
      status: () => ({ receipts, native: [] }) as unknown as ReturnType<typeof nativeOperations.status>,
      uninstall: () => { removed++; throw new Error("must not remove"); },
    };
    const c = new TuiController("/catalog", catalog, ops); c.act("uninstall");
    assert.equal(removed, 0); assert.match(c.message, /No installation|Multiple installations/);
  }
});

test("changing form parameters clears stale results and preserves them for field navigation", () => {
  for (const field of [0, 1, 2, 3]) {
    const c = new TuiController("/catalog", catalog, nativeOperations, "/project");
    c.key("", enter); c.key("", enter); c.message = "install succeeded for a previous selection";
    c.key("", down); assert.match(c.message, /succeeded/);
    c.field = field;
    if (field === 3) { c.key("", enter); c.key("x", {}); }
    else c.key("", right);
    assert.equal(c.message, ""); assert.equal(c.lines().some(line => line.includes("succeeded")), false);
  }
});
