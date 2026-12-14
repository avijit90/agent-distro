import { z } from "zod";
import { TARGETS, slug } from "./common.ts";

/** `extras/<kind>/<name>/extra.yaml` */
export const extraSchema = z.strictObject({
  version: z.literal(1),
  kind: slug,
  name: z.string().min(1),
  /** the harness this was authored for, e.g. `claude-code`, or `portable` for toolbox components */
  origin: z.string().min(1),
  purpose: z.string(),
  source: z.strictObject({
    id: slug,
    ref: z.string().min(1),
    commit: z.string().regex(/^[0-9a-f]{40}$/),
    plugin: z.string().min(1),
  }),
  /** repo-relative paths of the files that make up the extra; empty for inline definitions */
  files: z.array(z.string()),
  /** the entry file within `files`, when there is one */
  entry: z.string().optional(),
  inline: z.boolean().optional(),
  /** abstract host capabilities the extra needs; targets that lack them cannot install it */
  requires: z.array(z.string()),
  dependsOn: z.array(z.string()).optional(),
  targets: z.array(z.enum(TARGETS)).optional(),
});
export type ExtraFile = z.infer<typeof extraSchema>;
