import { z } from "zod";
import { repository, sha40, slug } from "./common.ts";

export const lockEntrySchema = z.strictObject({
  source: slug,
  repo: repository,
  ref: z.string().min(1),
  refKind: z.enum(["tag", "branch", "commit"]),
  commit: sha40,
  /** annotated tag object id; present only for annotated tags */
  tagObject: sha40.optional(),
});

export const lockFileSchema = z
  .strictObject({
    version: z.literal(1),
    locked: z.array(lockEntrySchema),
  })
  .superRefine((f, ctx) => {
    const seen = new Set<string>();
    f.locked.forEach((e, i) => {
      const k = `${e.source}\0${e.ref}`;
      if (seen.has(k)) ctx.addIssue({ code: "custom", path: ["locked", i], message: `duplicate lock entry ${e.source}@${e.ref}` });
      seen.add(k);
    });
  });

export type LockEntry = z.infer<typeof lockEntrySchema>;
export type LockFile = z.infer<typeof lockFileSchema>;
