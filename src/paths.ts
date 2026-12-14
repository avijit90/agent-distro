// Pure, POSIX-style repository-relative path helpers. Nothing here touches the
// filesystem; every function works on strings so it behaves the same for git
// trees, in-memory snapshots and tests.

export class BoundaryError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "BoundaryError";
    this.code = code;
  }
}

/** Join and normalise `rel` against `base` (both repo-relative). Throws if the result leaves the repo root. */
export function resolveWithin(base: string, rel: string): string {
  if (rel.includes("\0")) throw new BoundaryError("invalid-path", `path contains NUL: ${JSON.stringify(rel)}`);
  if (rel.includes("\\")) throw new BoundaryError("invalid-path", `path contains a backslash: ${rel}`);
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) {
    throw new BoundaryError("absolute-path", `absolute path not allowed: ${rel}`);
  }
  const out: string[] = base === "" || base === "." ? [] : base.split("/").filter((s) => s !== "" && s !== ".");
  for (const seg of rel.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length === 0) throw new BoundaryError("escapes-root", `path escapes the repository root: ${rel} (from ${base || "."})`);
      out.pop();
    } else out.push(seg);
  }
  return out.join("/");
}

export function dirname(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? "" : p.slice(0, i);
}

export function basename(p: string): string {
  return p.slice(p.lastIndexOf("/") + 1);
}

export function join(...parts: string[]): string {
  return parts.filter((p) => p !== "" && p !== ".").join("/");
}

/** True when `p` equals `root` or lies below it. `root === ""` is the repository root. */
export function isWithin(root: string, p: string): boolean {
  return root === "" || p === root || p.startsWith(root + "/");
}

export function relativeTo(root: string, p: string): string {
  if (!isWithin(root, p)) throw new BoundaryError("outside-root", `${p} is not inside ${root}`);
  return root === "" ? p : p === root ? "" : p.slice(root.length + 1);
}

/**
 * Validate a path written in a Claude plugin manifest: it must be relative,
 * start with `./` (or be `.`), and contain no `..` segments. Returns the
 * normalised path relative to the plugin root ("" for the root itself).
 */
export function manifestPath(raw: string): string {
  if (raw === "." || raw === "./") return "";
  if (!raw.startsWith("./")) throw new BoundaryError("path-not-relative", `manifest path must start with "./": ${raw}`);
  if (raw.split("/").includes("..")) throw new BoundaryError("path-traversal", `manifest path contains "..": ${raw}`);
  return resolveWithin("", raw);
}
