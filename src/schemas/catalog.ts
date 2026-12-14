import { z } from "zod";
import { sha40, slug } from "./common.ts";
import { SOURCE_KINDS } from "./sources.ts";

export const diagnosticSchema = z.strictObject({
  severity: z.enum(["error", "warning", "info"]),
  code: z.string(),
  message: z.string(),
  path: z.string().optional(),
});
export type Diagnostic = z.infer<typeof diagnosticSchema>;

/** A reference to a host path variable such as ${CLAUDE_PLUGIN_ROOT}, kept so a build can rewrite it per target. */
export const tokenRefSchema = z.strictObject({
  /** repo-relative real path of the file containing the reference */
  file: z.string(),
  line: z.number().int().positive(),
  /** variable name without `${}`, e.g. CLAUDE_PLUGIN_ROOT or user_config.api_token */
  token: z.string(),
  form: z.enum(["braced", "bare"]),
  /** text that follows the variable when it is used as a path prefix, e.g. `/workflows/x/workflow.md` */
  suffix: z.string().optional(),
  /** plugin component the file belongs to, as `<type>:<name>` or `manifest` / `preserved` */
  owner: z.string(),
});
export type TokenRef = z.infer<typeof tokenRefSchema>;

const componentBase = {
  name: z.string().min(1),
  /** where the plugin exposes it, repo-relative (may be a symlink) */
  path: z.string(),
  /** the real location after following in-repo symlinks */
  realPath: z.string(),
  /** true when any part of `path` or the files below it is reached through a symlink */
  linked: z.boolean(),
  /** entry file, repo-relative real path */
  entry: z.string().optional(),
  description: z.string().optional(),
  /** repo-relative paths of other components this one declares it needs */
  dependsOn: z.array(z.string()).optional(),
  fileCount: z.number().int().nonnegative(),
  /** sha256 over sorted (relative path, executable mode, blob id) tuples */
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  /** marks a component read from a layout being retired (e.g. a toolbox workflow normalised as a skill) */
  legacy: z.string().optional(),
};

export const skillSchema = z.strictObject({ type: z.literal("skill"), ...componentBase });
export const agentSchema = z.strictObject({ type: z.literal("agent"), ...componentBase });
export const outputStyleSchema = z.strictObject({ type: z.literal("output-style"), ...componentBase });
export const ruleSchema = z.strictObject({ type: z.literal("rule"), ...componentBase });
export const hookSchema = z.strictObject({
  type: z.literal("hook"),
  ...componentBase,
  events: z.array(z.string()),
  handlers: z.number().int().nonnegative().optional(),
  inline: z.boolean().optional(),
  requires: z.array(z.string()).optional(),
});
export const mcpSchema = z.strictObject({
  type: z.literal("mcp"),
  ...componentBase,
  transport: z.string().optional(),
  inline: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});

export const extraInstanceSchema = z.strictObject({
  kind: slug,
  name: z.string().min(1),
  origin: z.string().min(1),
  purpose: z.string(),
  files: z.array(z.string()),
  entry: z.string().optional(),
  inline: z.boolean().optional(),
  requires: z.array(z.string()),
  dependsOn: z.array(z.string()).optional(),
});
export type ExtraInstance = z.infer<typeof extraInstanceSchema>;

export const preservedSchema = z.strictObject({
  path: z.string(),
  reason: z.enum(["token-reference", "manifest-path", "non-component-dir"]),
  referencedBy: z.array(z.string()),
  fileCount: z.number().int().nonnegative(),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
});
export type Preserved = z.infer<typeof preservedSchema>;

export const symlinkSchema = z.strictObject({
  path: z.string(),
  target: z.string(),
  resolved: z.string().optional(),
  status: z.enum(["ok", "escapes-root", "dangling", "loop", "absolute"]),
});
export type SymlinkRef = z.infer<typeof symlinkSchema>;

export const passthroughSchema = z.strictObject({
  target: z.literal("claude-code"),
  root: z.string(),
  manifest: z.string().optional(),
  version: z.string().optional(),
  counts: z.record(z.string(), z.number().int()),
  tokens: z.array(tokenRefSchema),
  preserved: z.array(preservedSchema),
  symlinks: z.array(symlinkSchema),
});

export const packageSchema = z.strictObject({
  /** the plugin: the container core type */
  type: z.literal("plugin"),
  name: z.string().min(1),
  description: z.string().optional(),
  format: z.enum(["claude", "toolbox"]),
  /** repo-relative plugin root (claude) or the folder holding plugin.yaml (toolbox) */
  root: z.string(),
  /** upstream-declared version, or null when the source has none */
  version: z.string().nullable(),
  versionSource: z.enum(["manifest", "marketplace", "commit"]),
  /** `<version>+g<shortsha>`; a versionless source is `0.0.0+g<shortsha>` and is never presented as an upstream version */
  builtVersion: z.string(),
  license: z.string().optional(),
  author: z.string().optional(),
  components: z.strictObject({
    skills: z.array(skillSchema),
    agents: z.array(agentSchema),
    hooks: z.array(hookSchema),
    mcp: z.array(mcpSchema),
    rules: z.array(ruleSchema),
    outputStyles: z.array(outputStyleSchema),
  }),
  extras: z.array(extraInstanceSchema),
  /** non-component folders the plugin needs at run time, kept whole */
  preserved: z.array(preservedSchema),
  /** token references that a build must rewrite for non-Claude targets */
  tokens: z.array(tokenRefSchema),
  symlinks: z.array(symlinkSchema),
  /** plugins this plugin declares as dependencies */
  requiresPlugins: z.array(z.string()),
  /** the unchanged Claude Code package, when the source ships one */
  passthrough: passthroughSchema.optional(),
  diagnostics: z.array(diagnosticSchema),
});
export type Package = z.infer<typeof packageSchema>;
export type Skill = z.infer<typeof skillSchema>;
export type Agent = z.infer<typeof agentSchema>;
export type Hook = z.infer<typeof hookSchema>;
export type Mcp = z.infer<typeof mcpSchema>;
export type Rule = z.infer<typeof ruleSchema>;
export type OutputStyle = z.infer<typeof outputStyleSchema>;
export type Component = Skill | Agent | Hook | Mcp | Rule | OutputStyle;

export const sourceResultSchema = z.strictObject({
  upstream: z.strictObject({ repo: z.string(), ref: z.string().optional() }).optional(),
  fork: z.strictObject({ upstreamVersion: z.string(), revision: z.number().int().positive() }).optional(),
  id: slug,
  repo: z.string(),
  kind: z.enum(SOURCE_KINDS),
  ref: z.string(),
  refKind: z.enum(["tag", "branch", "commit"]),
  commit: sha40,
  packages: z.array(packageSchema),
  /** marketplace entries that point at another repository; not followed in M1 */
  external: z.array(z.strictObject({ name: z.string(), source: z.string() })),
  diagnostics: z.array(diagnosticSchema),
});
export type SourceResult = z.infer<typeof sourceResultSchema>;

export const catalogSchema = z.strictObject({
  schema: z.literal(1),
  ok: z.boolean(),
  sources: z.array(sourceResultSchema),
});
export type Catalog = z.infer<typeof catalogSchema>;
