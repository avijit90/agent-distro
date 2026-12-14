import { test } from "node:test";
import assert from "node:assert/strict";
import { planTags } from "../src/release-plan.ts";
const ref = `refs/tags/package/61/62/63/${"1".repeat(40)}`;
const oid = "2".repeat(40);
test("publication planning is idempotent and refuses changed tags", () => {
  assert.deepEqual(planTags({ [ref]: oid }, {}), { create: [{ ref, commit: oid }], unchanged: [] });
  assert.deepEqual(planTags({ [ref]: oid }, { [ref]: oid }), { create: [], unchanged: [{ ref, commit: oid }] });
  assert.throws(() => planTags({ [ref]: oid }, { [ref]: "3".repeat(40) }), /tag conflict/);
  assert.throws(() => planTags({ "refs/heads/main": oid }, {}), /invalid proposed/);
});
