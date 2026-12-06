/**
 * MCPB manifest validation and launch-config resolution.
 *
 * Derived from `@anthropic-ai/mcpb` 2.1.2 (`dist/schemas/0.1–0.4.js`, `schemas/any.js`,
 * `shared/config.js`), Copyright 2025 Anthropic, PBC, MIT License (docs/licenses/mcpb, in
 * THIRD-PARTY-NOTICES.txt). CoS used only the browser-safe schema and config helpers; the
 * package pinned a nested Zod 3, whose array parser accumulates one issue per element without
 * an upstream fix (GHSA-mrhx-c7xc-m3w5 is fixed only in Zod 4's v4 core). These schemas run on
 * the app's Zod 4 and keep the upstream acceptance rules. Zod 4 still records one issue per
 * failing element of an unbounded array or record, so a 256 kB manifest of failing elements cost
 * ~300 MB of transient heap. A manifest imported from a bundle (McpbManifestSchema, used by
 * installer.ts) is therefore refused before element parsing when it holds more than
 * MAX_MANIFEST_VALUES JSON values (official examples hold under 200). Manifests the app already
 * saved are re-validated with McpbStoredManifestSchema, the same rules without that limit, so a
 * saved installation is never dropped by a limit it was not subject to when it was stored.
 * Intentional differences, each covered by test/mcpb-manifest.test.ts:
 * - Imported manifests above MAX_MANIFEST_VALUES JSON values are rejected.
 * - Non-finite numbers (`1e400` parses to Infinity) are rejected, in typed fields and anywhere else
 *   in an imported manifest such as `_meta`; JSON cannot round-trip them.
 * - A record (env, platform_overrides, user_config, _meta) with an own `__proto__` key is
 *   rejected. Zod 3 validated and then silently dropped it; Zod 4 drops it unvalidated.
 * - `${key}` substitution escapes the user_config key instead of compiling it as a RegExp, so a
 *   bundle cannot supply a catastrophic pattern or a key that matches other placeholders, and
 *   inserts user values literally (no `$&`/`$$` replacement patterns).
 * The caller still bounds the bytes (256 kB root manifest in installer.ts).
 */
import { z } from 'zod';

/** Zod 3.25 `z.string().email()` pattern, kept so accepted author emails do not change. */
const EMAIL = /^(?!\.)(?!.*\.\.)([A-Z0-9_'+\-.]*)[A-Z0-9_+-]@([A-Z0-9][A-Z0-9-]*\.)+[A-Z]{2,}$/i;
/** Zod 3.25 `z.string().url()`: any string the WHATWG URL parser accepts. */
const url = () => z.string().refine((value) => { try { new URL(value); return true; } catch { return false; } }, 'Invalid url');
const LOCALE_PLACEHOLDER = /\$\{locale\}/i;
const BCP47 = /^[A-Za-z0-9]{2,8}(?:-[A-Za-z0-9]{1,8})*$/;
const ICON_SIZE = /^\d+x\d+$/;
/** String-keyed record that refuses an own `__proto__` key before any value is parsed. */
const record = <T extends z.ZodType>(value: T) =>
  z.unknown()
    .refine((input) => !(input && typeof input === 'object' && Object.hasOwn(input, '__proto__')), 'Reserved key __proto__')
    .pipe(z.record(z.string(), value));

const serverConfig = z.strictObject({
  command: z.string(),
  args: z.array(z.string()).optional(),
  env: record(z.string()).optional(),
});
const mcpConfig = serverConfig.extend({ platform_overrides: record(serverConfig.partial()).optional() });
const author = z.strictObject({ name: z.string(), email: z.string().regex(EMAIL, 'Invalid email').optional(), url: url().optional() });
const repository = z.strictObject({ type: z.string(), url: url() });
const compatibility = z.strictObject({
  claude_desktop: z.string().optional(),
  platforms: z.array(z.enum(['darwin', 'win32', 'linux'])).optional(),
  runtimes: z.strictObject({ python: z.string().optional(), node: z.string().optional() }).optional(),
});
const tool = z.strictObject({ name: z.string(), description: z.string().optional() });
const prompt = z.strictObject({
  name: z.string(),
  description: z.string().optional(),
  arguments: z.array(z.string()).optional(),
  text: z.string(),
});
const userConfigOption = z.strictObject({
  type: z.enum(['string', 'number', 'boolean', 'directory', 'file']),
  title: z.string(),
  description: z.string(),
  required: z.boolean().optional(),
  default: z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]).optional(),
  multiple: z.boolean().optional(),
  sensitive: z.boolean().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
});
const localization = z.strictObject({
  resources: z.string().regex(LOCALE_PLACEHOLDER, 'resources must include a "${locale}" placeholder'),
  default_locale: z.string().regex(BCP47, 'default_locale must be a valid BCP 47 locale identifier'),
});
const icon = z.strictObject({
  src: z.string(),
  size: z.string().regex(ICON_SIZE, 'size must be in the format "WIDTHxHEIGHT" (e.g., "16x16")'),
  theme: z.string().min(1, 'theme cannot be empty when provided').optional(),
});

type Version = '0.1' | '0.2' | '0.3' | '0.4';
/** One upstream manifest version: 0.2 adds privacy_policies, 0.3 icons/localization/_meta, 0.4 the uv server. */
function manifestSchema<V extends Version>(version: V) {
  const v3 = version === '0.3' || version === '0.4';
  return z.strictObject({
    $schema: z.string().optional(),
    dxt_version: z.literal(version).optional().describe('@deprecated Use manifest_version instead'),
    manifest_version: z.literal(version).optional(),
    name: z.string(),
    display_name: z.string().optional(),
    version: z.string(),
    description: z.string(),
    long_description: z.string().optional(),
    author,
    repository: repository.optional(),
    homepage: url().optional(),
    documentation: url().optional(),
    support: url().optional(),
    icon: z.string().optional(),
    ...(v3 ? { icons: z.array(icon).optional(), localization: localization.optional() } : {}),
    screenshots: z.array(z.string()).optional(),
    server: z.strictObject({
      type: version === '0.4' ? z.enum(['python', 'node', 'binary', 'uv']) : z.enum(['python', 'node', 'binary']),
      entry_point: z.string(),
      mcp_config: mcpConfig,
    }),
    tools: z.array(tool).optional(),
    tools_generated: z.boolean().optional(),
    prompts: z.array(prompt).optional(),
    prompts_generated: z.boolean().optional(),
    keywords: z.array(z.string()).optional(),
    license: z.string().optional(),
    ...(version !== '0.1' ? { privacy_policies: z.array(url()).optional() } : {}),
    compatibility: compatibility.optional(),
    user_config: record(userConfigOption).optional(),
    ...(v3 ? { _meta: record(record(z.any())).optional() } : {}),
  }).refine((data) => !!(data.dxt_version || data.manifest_version), {
    message: "Either 'dxt_version' (deprecated) or 'manifest_version' must be provided",
  });
}

export const MAX_MANIFEST_VALUES = 20_000;
/**
 * Walks an untrusted manifest without recursion and stops at the first problem: more than
 * MAX_MANIFEST_VALUES JSON values, or a non-finite number anywhere (including `_meta`, which the
 * schema leaves as `z.any()`; `1e400` parses to Infinity).
 */
function importProblem(input: unknown): string | undefined {
  const pending = [input];
  for (let seen = 0; pending.length; ) {
    const value = pending.pop();
    if (++seen + pending.length > MAX_MANIFEST_VALUES) return `MCPB manifest exceeds ${MAX_MANIFEST_VALUES} JSON values`;
    if (typeof value === 'number' && !Number.isFinite(value)) return 'MCPB manifest contains a non-finite number';
    if (value && typeof value === 'object') pending.push(...(Array.isArray(value) ? value : Object.values(value)).slice(0, MAX_MANIFEST_VALUES + 1));
  }
  return undefined;
}
/** Any supported manifest version, first match wins as in upstream `vAny`. No size check: see McpbManifestSchema. */
export const McpbStoredManifestSchema = z.union([manifestSchema('0.1'), manifestSchema('0.2'), manifestSchema('0.3'), manifestSchema('0.4')]);
/** Manifest of an untrusted bundle being imported: oversized or non-finite input is refused before element parsing. */
export const McpbManifestSchema = z.unknown()
  .superRefine((input, ctx) => {
    const problem = importProblem(input);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  })
  .pipe(McpbStoredManifestSchema);
export type McpbManifest = z.infer<typeof McpbStoredManifestSchema>;
type McpServerConfig = z.infer<typeof serverConfig>;

type Variables = Record<string, string | string[]>;
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Upstream `replaceVariables`: `${name}` substitution in strings, inline array expansion of `${user_config.*}` items. */
function replaceVariables(value: unknown, variables: Variables): unknown {
  if (typeof value === 'string') {
    let result = value;
    for (const [key, replacement] of Object.entries(variables)) {
      // Upstream compiles `\$\{${key}\}` as a RegExp; keys are literal text here.
      if (Array.isArray(replacement)) continue;
      result = result.replace(new RegExp(`\\$\\{${escape(key)}\\}`, 'g'), () => replacement);
    }
    return result;
  }
  if (Array.isArray(value)) {
    const result: unknown[] = [];
    for (const item of value) {
      const name = typeof item === 'string' ? /^\$\{(user_config\.[^}]+)\}$/.exec(item)?.[1] : undefined;
      if (name === undefined) result.push(replaceVariables(item, variables));
      else if (Object.hasOwn(variables, name) && variables[name]) {
        const replacement = variables[name]!;
        if (Array.isArray(replacement)) result.push(...replacement); else result.push(replacement);
      } else result.push(item);
    }
    return result;
  }
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) result[key] = replaceVariables(entry, variables);
    return result;
  }
  return value;
}

const missingValue = (value: unknown) => value === undefined || value === null || value === '';
function requiredConfigMissing(manifest: McpbManifest, userConfig: Record<string, unknown>): boolean {
  return Object.entries(manifest.user_config ?? {}).some(([key, option]) => {
    if (!option.required) return false;
    const value = userConfig[key];
    return missingValue(value) || (Array.isArray(value) && (value.length === 0 || value.some(missingValue)));
  });
}

/** Upstream `getMcpConfigForManifest`: platform override, required-config check, defaults then user values, substitution. */
export function getMcpConfigForManifest(options: {
  manifest: McpbManifest;
  extensionPath: string;
  systemDirs: Record<string, string>;
  userConfig?: Record<string, unknown>;
  pathSeparator: string;
  platform?: NodeJS.Platform;
}): McpServerConfig | undefined {
  const { manifest, extensionPath, systemDirs, userConfig = {}, pathSeparator, platform = process.platform } = options;
  const base = manifest.server.mcp_config;
  const result: Record<string, unknown> = { ...base };
  const override = base.platform_overrides && Object.hasOwn(base.platform_overrides, platform) ? base.platform_overrides[platform] : undefined;
  if (override) {
    result.command = override.command || result.command;
    result.args = override.args || result.args;
    result.env = override.env || result.env;
  }
  if (requiredConfigMissing(manifest, userConfig)) return undefined;
  const variables: Variables = { __dirname: extensionPath, pathSeparator, '/': pathSeparator, ...systemDirs };
  const merged: Record<string, unknown> = {};
  for (const [key, option] of Object.entries(manifest.user_config ?? {})) if (option.default !== undefined) merged[key] = option.default;
  Object.assign(merged, userConfig);
  for (const [key, value] of Object.entries(merged))
    variables[`user_config.${key}`] = Array.isArray(value) ? value.map(String) : typeof value === 'boolean' ? (value ? 'true' : 'false') : String(value);
  return replaceVariables(result, variables) as McpServerConfig;
}
