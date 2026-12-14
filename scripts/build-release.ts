#!/usr/bin/env node
import { resolve } from "node:path";
import { buildReleaseFromDir } from "../src/release.ts";

const [dir, destination, ...extra] = process.argv.slice(2);
if (!dir || !destination || extra.length) {
  process.stderr.write("Usage: npm run release:build -- <catalog-dir> <new-output-dir>\n");
  process.exitCode = 2;
} else {
  try {
    const packages = buildReleaseFromDir(resolve(dir), resolve(destination));
    process.stdout.write(`${JSON.stringify({ ok: true, packages }, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
