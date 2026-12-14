import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { realpath, walkFiles, type SourceTree } from "./tree.ts";

/** Copy a locked tree subtree into a new directory, dereferencing only safe in-tree links. */
export function materialize(tree: SourceTree, root: string, destination: string): void {
  const resolved = realpath(tree, root);
  if (!resolved.ok || resolved.entry.type !== "dir") throw new Error(`invalid materialization root: ${root}`);
  const { files, issues } = walkFiles(tree, resolved.path);
  if (issues.length) throw new Error(`cannot materialize ${root}: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`);
  // mkdir without recursive is deliberate: never write into a pre-existing tree.
  mkdirSync(destination);
  try {
    tree.prefetch?.(files.map((f) => f.real));
    for (const file of files) {
      const path = join(destination, file.rel);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, tree.read(file.real), { flag: "wx" });
      chmodSync(path, tree.entry(file.real)?.mode === "100755" ? 0o755 : 0o644);
    }
  } catch (error) {
    rmSync(destination, { recursive: true, force: true });
    throw error;
  }
}
