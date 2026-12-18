export type ToolbarAction = 'activate' | 'close' | 'reload' | 'stop' | 'back' | 'forward' | 'extension' | 'new-tab' | 'navigate';

/** Interpret only an explicitly submitted address. Both the toolbar and its main-process owner use this. */
export function manualNavigationUrl(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 8192 || /[\u0000-\u001f\u007f]/.test(input)) return null;
  const value = input.trim();
  if (!value) return null;
  if (value === 'about:blank') return value;
  const webUrl = (candidate: string): string | null => {
    try {
      const url = new URL(candidate);
      return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? url.href : null;
    } catch { return null; }
  };
  if (/^https?:/i.test(value)) return /^https?:\/\//i.test(value) ? webUrl(value) : null;
  // A dotted host, localhost or bracketed IPv6 with an optional port/path is an address.
  if (!/\s/.test(value) && /^(?:localhost|[\w-]+(?:\.[\w-]+)+|\[[\da-f:]+\])(?::\d+)?(?:[/?#]|$)/i.test(value)) {
    return webUrl(`https://${value}`);
  }
  // Do not reinterpret privileged or unsupported schemes as either URLs or search terms.
  if (/^[a-z][a-z\d+.-]*:/i.test(value) || value.startsWith('//') || value.includes('\\')) return null;
  const search = new URL('https://www.google.com/search');
  search.searchParams.set('q', value);
  return search.href;
}
