import { z } from "zod";

export const TARGETS = ["claude-code", "codex", "opencode", "gemini", "agy", "pi"] as const;
export type Target = (typeof TARGETS)[number];

/** The seven core types. There is no commands type: commands are extras. */
export const CORE_TYPES = ["skill", "plugin", "mcp", "rule", "agent", "hook", "output-style"] as const;
export type CoreType = (typeof CORE_TYPES)[number];

export const slug = z.string().regex(/^[a-z0-9][a-z0-9._-]*$/, "use lowercase letters, digits, '.', '_' or '-'");
export const sha40 = z.string().regex(/^[0-9a-f]{40}$/, "expected a full 40-character commit id");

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
