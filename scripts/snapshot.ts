// Usage: node scripts/snapshot.ts <repo> <commit> <out.json>
// Records the layout of a commit (see src/snapshot.ts). Needs network for a GitHub shorthand repo.
import { writeFileSync } from "node:fs";
import { openTree } from "../src/git.ts";
import { record } from "../src/snapshot.ts";

const [repo, commit, out] = process.argv.slice(2);
if (!repo || !commit || !out) {
  console.error("usage: node scripts/snapshot.ts <repo> <commit> <out.json>");
  process.exit(2);
}
const snap = record(openTree(repo, commit), repo);
writeFileSync(out, `${JSON.stringify(snap)}\n`);
console.log(`${out}: ${snap.entries.length} entries, ${Object.keys(snap.bodies).length} bodies, ${Object.keys(snap.tokens).length} files with tokens`);
