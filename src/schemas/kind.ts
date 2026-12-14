import { z } from "zod";
import { TARGETS, placement, slug } from "./common.ts";

const placementsShape = Object.fromEntries(TARGETS.map((t) => [t, placement])) as Record<(typeof TARGETS)[number], typeof placement>;

/** `kinds/<kind>.yaml`: one registry file per extra kind, a placement for each of the six targets. */
export const kindSchema = z.strictObject({
  version: z.literal(1),
  kind: slug,
  description: z.string().min(1),
  origin: z.string().min(1),
  placements: z.strictObject(placementsShape),
  /** where each non-undecided placement comes from */
  evidence: z.array(z.string()).optional(),
  notes: z.string().optional(),
});
export type KindFile = z.infer<typeof kindSchema>;
