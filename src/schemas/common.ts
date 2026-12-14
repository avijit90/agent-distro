import { z } from "zod";

export const TARGETS = ["claude-code", "codex", "opencode", "gemini", "agy", "pi"] as const;
export type Target = (typeof TARGETS)[number];

/** The seven core types. There is no commands type: commands are extras. */
export const CORE_TYPES = ["skill", "plugin", "mcp", "rule", "agent", "hook", "output-style"] as const;
export type CoreType = (typeof CORE_TYPES)[number];

export const slug = z.string().regex(/^[a-z0-9][a-z0-9._-]*$/, "use lowercase letters, digits, '.', '_' or '-'");
export const sha40 = z.string().regex(/^[0-9a-f]{40}$/, "expected a full 40-character commit id");

/** Repository locations are persisted and passed to git; credentials belong in the user's credential helper. */
export const repository = z.string().min(1).refine((value) => {
  if (value.startsWith("-") || /[\0\r\n]/.test(value)) return false;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value)) {
    try {
      const url = new URL(value);
      return ["https:", "http:", "ssh:", "git:", "file:"].includes(url.protocol) && !url.password &&
        !((url.protocol === "https:" || url.protocol === "http:") && url.username) && !url.search && !url.hash;
    } catch { return false; }
  }
  return !value.includes("::");
}, "repository must be a location without embedded credentials, query parameters or git options");

/** `native:<path>`, `map-to:<core type>`, `unsupported` or `undecided`. */
export const placement = z.string().refine(
  (v) => {
    if (v === "unsupported" || v === "undecided") return true;
    if (v.startsWith("native:")) return v.length > "native:".length && !v.includes("..") && !v.startsWith("native:/");
    if (v.startsWith("map-to:")) return (CORE_TYPES as readonly string[]).includes(v.slice("map-to:".length));
    return false;
  },
  { message: "expected native:<path>, map-to:<core type>, unsupported or undecided" },
);
export type Placement = z.infer<typeof placement>;
