/** One browser startup owner for explicit work and durable recovery. */
import { bridgeStatus, browserWakeConnected } from './bridge.js';
import { isPreferredBrowserRunning, openInPreferredBrowser } from './browser.js';
import { getConfig } from './config.js';

let waking: { lastSeenAt: number | null; selected: string; profile: string | null; work: Promise<void>; failed: boolean; finished: boolean } | null = null;
/** One browser startup per absence episode, shared by authored sends, discovery and owed recovery. */
export async function wakeBrowserUrl(url: string, retry = false, backgroundStartup = false,
  authority?: { current(): boolean | Promise<boolean> }): Promise<void> {
  if (authority && !await authority.current()) return;
  const browser = await bridgeStatus();
  if (browserWakeConnected()) { waking = null; return; }
  const ui = getConfig().ui;
  const selected = ui.chatBrowser ?? 'chrome';
  const profile = selected === 'chrome' ? ui.chromeProfile ?? null : null;
  // The companion can be missing because its protocol is incompatible or MV3 is
  // suspended. Only process absence permits an OS launch; forwarding a URL to
  // an existing Chrome process can activate it even with minimized startup flags.
  const prior = waking;
  const absent = await isPreferredBrowserRunning() === false;
  // The process query yields. Off, a collected reply or a new navigation can revoke
  // the exact recovery meanwhile; a missing socket alone never proves Chrome exited.
  if (authority && !await authority.current()) return;
  // Both the process probe and durable recovery validation may yield.
  const latest = getConfig().ui;
  if (selected !== (latest.chatBrowser ?? 'chrome') ||
      (selected === 'chrome' && profile !== (latest.chromeProfile ?? null))) return;
  if (browserWakeConnected()) { waking = null; return; }
  if (!absent) return;
  if (retry && waking === prior && (waking?.failed || waking?.finished)) waking = null;
  // Until the extension registers, another explicit send belongs to the same startup.
  // A changed browser choice starts a distinct attempt without adopting the old family.
  if (waking?.lastSeenAt === browser.lastSeenAt && waking.selected === selected && waking.profile === profile) return waking.work;
  const work = (async () => {
    await (backgroundStartup || profile ? openInPreferredBrowser(url, {
      ...(backgroundStartup ? { backgroundStartup: true } : {}),
      ...(profile ? { chromeProfile: profile } : {})
    }) : openInPreferredBrowser(url));
  })();
  const attempt = { lastSeenAt: browser.lastSeenAt, selected, profile, work, failed: false, finished: false };
  waking = attempt;
  try { await work; } catch (error) { attempt.failed = true; throw error; } finally { attempt.finished = true; }
}
export function resetBrowserStartupForTests(): void { waking = null; }
