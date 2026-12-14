import { z } from "zod";
import { repository, slug } from "./common.ts";

export const SOURCE_KINDS = ["claude-marketplace", "claude-plugin", "toolbox"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

const refString = z.string().min(1).refine((r) => !/\s/.test(r) && !r.includes(".."), "invalid ref");

export const sourceSchema = z
  .strictObject({
    id: slug,
    /** `owner/repo`, `github:owner/repo`, an https/ssh/file URL, or an absolute local path */
    repo: repository,
    /** one ref (tag, branch or full commit id) */
    ref: refString.optional(),
    /** several refs of the same source, e.g. every release tag; the first is the default */
    refs: z.array(refString).min(1).optional(),
    kind: z.enum(SOURCE_KINDS),
    description: z.string().optional(),
    /** repository subfolder holding the plugin (claude-plugin) or the toolbox; default is the repo root */
    path: z.string().optional(),
    /** restrict a marketplace or toolbox source to these plugin names */
    plugins: z.array(slug).min(1).optional(),
    /** set for forks: the repository this was forked from, so `outdated` can compare them (M7) */
    upstream: z.strictObject({ repo: repository, ref: refString.optional() }).optional(),
    /** Explicit fork version is <upstreamVersion>+<id>.<revision>. */
    fork: z.strictObject({ upstreamVersion: z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/), revision: z.number().int().positive() }).optional(),
  })
  .superRefine((s, ctx) => {
    if (s.fork && !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(s.id)) ctx.addIssue({ code: "custom", path: ["id"], message: "fork source id must contain only nonempty semver build identifiers (letters, digits and hyphens)" });
    if (s.fork && s.refs && s.refs.length > 1) ctx.addIssue({ code: "custom", path: ["refs"], message: "fork version requires exactly one pinned ref" });
    if (s.fork && !s.upstream) ctx.addIssue({ code: "custom", path: ["fork"], message: "fork version requires upstream metadata" });
    if (!s.ref === !s.refs) ctx.addIssue({ code: "custom", message: "set exactly one of `ref` or `refs`" });
    if (s.refs && new Set(s.refs).size !== s.refs.length) ctx.addIssue({ code: "custom", path: ["refs"], message: "duplicate refs" });
    if (s.path !== undefined && (s.path.startsWith("/") || s.path.split("/").includes(".."))) {
      ctx.addIssue({ code: "custom", path: ["path"], message: "path must stay inside the repository" });
    }
  });

export const sourcesFileSchema = z
  .strictObject({
    version: z.literal(1),
    sources: z.array(sourceSchema),
  })
  .superRefine((f, ctx) => {
    const seen = new Set<string>();
    f.sources.forEach((s, i) => {
      if (seen.has(s.id)) ctx.addIssue({ code: "custom", path: ["sources", i, "id"], message: `duplicate source id ${s.id}` });
      seen.add(s.id);
    });
  });

export type Source = z.infer<typeof sourceSchema>;
export type SourcesFile = z.infer<typeof sourcesFileSchema>;

export function refsOf(s: Source): string[] {
  return s.refs ?? (s.ref ? [s.ref] : []);
}
