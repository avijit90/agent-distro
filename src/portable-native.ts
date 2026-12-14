import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, parse, relative, resolve, sep } from "node:path";

/** Refuse symlinks and special files at every existing path component. */
export function assertSafePath(path: string): void {
  if (!isAbsolute(path)) throw new Error(`path must be absolute: ${path}`);
  const absolute = resolve(path);
  const root = parse(absolute).root;
  let current = root;
  for (const part of relative(root, absolute).split(sep).filter(Boolean)) {
    current = resolve(current, part);
    let stat;
    try { stat = lstatSync(current); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw e;
    }
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw new Error(`unsafe path: ${current}`);
    if (current !== absolute && !stat.isDirectory()) throw new Error(`not a directory: ${current}`);
  }
}

export function fileDigest(content: Buffer, mode: number): string {
  return createHash("sha256").update(`${mode & 0o777}\0`).update(content).digest("hex");
}

/** Write a new owned file only; an existing file is never overwritten. */
export function writeOwnedFile(path: string, content: Buffer, mode: number): string {
  assertSafePath(path);
  mkdirSync(dirname(path), { recursive: true });
  assertSafePath(path);
  writeFileSync(path, content, { flag: "wx", mode });
  return fileDigest(content, mode);
}

export function checkOwnedFile(path: string, digest: string): void {
  assertSafePath(path);
  const stat = lstatSync(path);
  if (!stat.isFile() || fileDigest(readFileSync(path), stat.mode) !== digest) throw new Error(`owned file was edited: ${path}`);
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

/** Merge keyed contributions without taking ownership of existing entries. */
export function mergeOwnedEntries(existing: unknown, additions: Record<string, unknown>): Record<string, unknown> {
  const result = { ...object(existing, "configuration section") };
  for (const [key, value] of Object.entries(additions)) {
    if (Object.hasOwn(result, key)) throw new Error(`configuration entry already exists: ${key}`);
    Object.defineProperty(result, key, { value, enumerable: true, configurable: true, writable: true });
  }
  return result;
}
