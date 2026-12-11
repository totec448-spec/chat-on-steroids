/**
 * The notes the app writes into a chat's timeline that can be shown in the person's language (#2343).
 *
 * The recorded sentence stays English, as the forensic record and for exports. A note that is listed here also carries its
 * key (the English template, which is also its entry in every language catalog) and its arguments, and the timeline shows
 * `t(key, args)`. A note that carries no key, such as one recorded by an older build, is shown as recorded.
 */
export const APP_NOTES = {
  recoveryTabShown: "The browser did not pick up this chat's recovery, so the app is showing its tab to go on."
} as const;

const KEYS: ReadonlySet<string> = new Set(Object.values(APP_NOTES));

export const isAppNoteKey = (key: unknown): key is string => typeof key === 'string' && KEYS.has(key);

/** The English sentence of a template: `{0}`, `{1}` replaced by the arguments, a missing one left as it is. */
export function fillNote(template: string, args: readonly string[] | undefined): string {
  return template.replace(/\{(\d+)\}/g, (placeholder, index: string) => args?.[Number(index)] ?? placeholder);
}
