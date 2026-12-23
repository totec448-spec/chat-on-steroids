import fs from 'node:fs/promises';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const source = (await fs.readFile('extension/active-tabs.js', 'utf8')).replace('export function', 'function');
const A = { id: 1, url: 'https://chatgpt.com/c/a' };
const B = { id: 2, url: 'https://chatgpt.com/c/b' };
function setup(stored: unknown[] = []) {
  const data: Record<string, unknown> = { cosActiveTabs: stored };
  const tabs = new Map([[1, A], [2, B]]), attached = new Set<number>();
  const chrome = {
    storage: { session: {
      get: vi.fn(async (key: string) => ({ [key]: data[key] })),
      set: vi.fn(async (value: object) => { Object.assign(data, structuredClone(value)); })
    } },
    tabs: { get: vi.fn(async (id: number) => tabs.get(id)) },
    debugger: {
      attach: vi.fn(async ({ tabId }: { tabId: number }) => {
        if (attached.has(tabId)) throw new Error('Already attached');
        attached.add(tabId);
      }),
      detach: vi.fn(async ({ tabId }: { tabId: number }) => { attached.delete(tabId); }),
      getTargets: vi.fn(async () => [...attached].map(tabId => ({ tabId, attached: true }))),
      sendCommand: vi.fn(async () => ({}))
    }
  };
  const make = () => vm.runInNewContext(`${source}; createActiveTabs(chrome)`, { chrome, setTimeout, clearTimeout });
  return { chrome, data, tabs, attached, make, control: make() };
}

describe('active ChatGPT rendering leases', () => {
  it('protects only requested active pages, releases idle pages, and never changes browser focus', async () => {
    const { control, chrome, attached } = setup();
    await control.set('policy', [A]);
    expect([...attached]).toEqual([1]);
    expect(chrome.debugger.sendCommand).toHaveBeenCalledWith({ tabId: 1 }, 'Emulation.setFocusEmulationEnabled', { enabled: true });
    await control.set('policy', [A]);
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(1);
    await control.set('policy', []);
    expect([...attached]).toEqual([]);
    expect(control.owns(1)).toBe(false);
  });

  it('keeps overlapping catalog/activity scopes until both owners release them', async () => {
    const { control, attached } = setup();
    await control.set('policy', [A]);
    await control.set('catalog:one', [A, B]);
    await control.set('catalog:one', []);
    expect([...attached]).toEqual([1]);
    await control.revoke();
    expect([...attached]).toEqual([]);
  });

  it('rejects personal sites and tabs with pending navigation', async () => {
    const { control, chrome } = setup();
    await control.set('policy', [{ id: 3, url: 'https://example.com/' }, { ...A, pendingUrl: B.url }]);
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
  });

  it('does not steal a foreign debugger or retry attachment on every maintenance pass', async () => {
    const { control, chrome, attached } = setup();
    attached.add(1);
    await control.set('policy', [A]);
    await control.set('policy', [A]);
    await control.revoke();
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(1);
    expect(chrome.debugger.detach).not.toHaveBeenCalled();
    expect([...attached]).toEqual([1]);
  });

  it('revokes a pending attachment before it can enable emulation after A/B/A navigation', async () => {
    const { control, chrome } = setup();
    let finish!: () => void, entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    chrome.debugger.attach.mockImplementationOnce(async () => { entered(); await new Promise<void>(resolve => { finish = resolve; }); });
    const first = control.set('policy', [A]);
    await started;
    const departure = control.navigation(1);
    const next = control.set('policy', [A]);
    finish();
    await Promise.all([first, departure, next]);
    expect(chrome.debugger.detach).toHaveBeenCalledTimes(1);
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(2);
    expect(chrome.debugger.sendCommand).toHaveBeenCalledTimes(1);
  });

  it('cleans up restored debugger custody without treating it as current activity', async () => {
    const { control, attached, chrome } = setup([{ ...A, attached: true }]);
    attached.add(1);
    await control.set('policy', []);
    expect([...attached]).toEqual([]);
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
  });

  it('honors Chrome cancellation across reconstruction until the activity ends', async () => {
    const { control, attached, chrome, make } = setup();
    await control.set('policy', [A]);
    attached.delete(1);
    await control.detached({ tabId: 1 });
    const restored = make();
    await restored.set('policy', [A]);
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(1);
    await restored.set('policy', []);
    await restored.set('policy', [A]);
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(2);
  });

  it('retains failed detach custody for the next existing maintenance pass', async () => {
    const { control, chrome, attached } = setup();
    await control.set('policy', [A]);
    chrome.debugger.detach.mockRejectedValueOnce(new Error('transient'));
    await expect(control.revoke()).rejects.toThrow('release remains pending');
    expect(control.owns(1)).toBe(true);
    await control.revoke();
    expect([...attached]).toEqual([]);
  });

  it('keeps rendering through an approved same-document route without a detach gap', async () => {
    const { control, chrome, attached, tabs } = setup();
    const home = { ...A, url: 'https://chatgpt.com/?cos-input=owned' };
    await control.set('policy', [A], (tab: typeof A) => tab.url === A.url || tab.url === home.url);
    tabs.set(1, home);
    await control.navigation(1, home);
    expect([...attached]).toEqual([1]);
    expect(chrome.debugger.detach).not.toHaveBeenCalled();
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(1);
    expect(chrome.debugger.sendCommand).toHaveBeenCalledTimes(1);
    await control.set('policy', [home]);
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(1);
  });

  it.each(['foreign-route', 'personal-site', 'full-load', 'no-owner'])('releases rendering on %s instead of inheriting another document or operation', async reason => {
    const { control, attached, tabs } = setup();
    await control.set('policy', [A], reason === 'no-owner' ? undefined : (tab: typeof A) => tab.url === A.url);
    const next = { ...A, url: reason === 'personal-site' ? 'https://example.com/' : reason === 'foreign-route' ? B.url : A.url };
    tabs.set(1, next);
    await control.navigation(1, reason === 'full-load' ? undefined : next);
    expect([...attached]).toEqual([]);
    expect(control.owns(1)).toBe(false);
  });

  it('preserves a cancelled debugger lease across an approved route change and reconstruction', async () => {
    const { control, attached, chrome, make, tabs } = setup();
    const home = { ...A, url: 'https://chatgpt.com/?cos-input=owned' };
    await control.set('policy', [A], () => true);
    attached.delete(1);
    await control.detached({ tabId: 1 });
    tabs.set(1, home);
    await control.navigation(1, home);
    const restored = make();
    await restored.set('policy', [home]);
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(1);
    expect([...attached]).toEqual([]);
    await restored.revoke();
    await restored.set('policy', [home]);
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(2);
  });
});

describe('a renderer that never answers', () => {
  // 2026-11-01: one debugger command without an answer held every later lease change, and the worker's
  // status pass with it. A command now gives up after five seconds and releases the tab.
  it('gives up on a focus command that never answers and releases the tab', async () => {
    vi.useFakeTimers();
    try {
      const { control, chrome, attached } = setup();
      chrome.debugger.sendCommand.mockImplementation(() => new Promise(() => undefined));
      let settled = false;
      const change = control.set('policy', [A]).finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(4_900);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      await change;
      expect([...attached]).toEqual([]);
      // Marked failed, so the next pass does not attach again and wait once more.
      await control.set('policy', [A]);
      expect(chrome.debugger.attach).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  // CodeRabbit on #2027: a late attachment whose first release fails is kept and released by a later pass.
  it('keeps a late attachment in custody until its release goes through', async () => {
    vi.useFakeTimers();
    try {
      const { control, chrome, attached } = setup();
      let finish: (() => void) | null = null;
      chrome.debugger.attach.mockImplementation(({ tabId }: { tabId: number }) => new Promise<void>(resolve => {
        finish = () => { attached.add(tabId); resolve(); };
      }));
      chrome.debugger.detach.mockRejectedValueOnce(new Error('transient'));
      await vi.advanceTimersByTimeAsync(0);
      const change = control.set('policy', [A]);
      await vi.advanceTimersByTimeAsync(5_100);
      await change;
      finish!();
      await vi.advanceTimersByTimeAsync(0);
      expect([...attached]).toEqual([1]);
      expect(control.owns(1)).toBe(true);
      await control.revoke().catch(() => undefined);
      expect([...attached]).toEqual([]);
      expect(control.owns(1)).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  // CodeRabbit on #2027: a lease whose focus command failed and whose release failed too is released by a
  // later ordinary policy pass, not only by revoke().
  it('retries the release of a failed lease on the next policy pass', async () => {
    const { control, chrome, attached } = setup();
    chrome.debugger.sendCommand.mockRejectedValueOnce(new Error('renderer gone'));
    chrome.debugger.detach.mockRejectedValueOnce(new Error('transient'));
    await control.set('policy', [A]).catch(() => undefined);
    expect([...attached]).toEqual([1]);
    await control.set('policy', [A]).catch(() => undefined);
    expect([...attached]).toEqual([]);
    // Still failed for this activity: not attached again.
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(1);
  });

  // CodeRabbit on #2027: a release that keeps failing does not keep another tab from its lease.
  it('gives other tabs their leases while one release keeps failing', async () => {
    const { control, chrome, attached } = setup();
    await control.set('policy', [A]);
    chrome.debugger.detach.mockRejectedValue(new Error('still attached'));
    await expect(control.set('policy', [B])).rejects.toThrow('release remains pending');
    expect(attached.has(2)).toBe(true);
    expect(control.owns(1)).toBe(true);
    chrome.debugger.detach.mockImplementation(async ({ tabId }: { tabId: number }) => { attached.delete(tabId); });
    await control.set('policy', [B]);
    expect([...attached]).toEqual([2]);
  });

  // CodeRabbit on #2027: a tab whose previous lease is still being released is not attached again until
  // that release goes through, so it does not end up failed for good.
  it('waits for a pending release of the same tab before attaching it again', async () => {
    const { control, chrome, attached, tabs } = setup();
    await control.set('policy', [A]);
    chrome.debugger.detach.mockRejectedValueOnce(new Error('still attached'));
    // Same tab, new page: the old lease retires, its release fails once.
    tabs.set(1, { ...A, url: 'https://chatgpt.com/c/a2' });
    await control.set('policy', [{ ...A, url: 'https://chatgpt.com/c/a2' }]).catch(() => undefined);
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(1);
    // The release goes through on the next pass, and only then is the tab attached for its new page.
    await control.set('policy', [{ ...A, url: 'https://chatgpt.com/c/a2' }]);
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(2);
    expect([...attached]).toEqual([1]);
    expect(control.owns(1)).toBe(true);
  });

  it('releases an attachment that answers only after it was given up', async () => {
    vi.useFakeTimers();
    try {
      const { control, chrome, attached } = setup();
      let finish: (() => void) | null = null;
      chrome.debugger.attach.mockImplementation(({ tabId }: { tabId: number }) => new Promise<void>(resolve => {
        finish = () => { attached.add(tabId); resolve(); };
      }));
      const change = control.set('policy', [A]);
      await vi.advanceTimersByTimeAsync(5_100);
      await change;
      expect(chrome.debugger.sendCommand).not.toHaveBeenCalled();
      finish!();
      await vi.advanceTimersByTimeAsync(0);
      expect(chrome.debugger.detach).toHaveBeenCalledWith({ tabId: 1 });
      expect([...attached]).toEqual([]);
    } finally { vi.useRealTimers(); }
  });
});

it('writes the first tab snapshot and skips only identical successful saves', async () => {
  const { control, chrome, data } = setup([{ id: -1 }]);
  await control.set('policy', [A]);
  const save = chrome.storage.session.set;
  expect(save).toHaveBeenCalled();
  save.mockClear();
  await control.set('policy', [A]);
  expect(save).not.toHaveBeenCalled();
  await control.set('policy', []);
  expect(data.cosActiveTabs).toEqual([]);
  expect(save).toHaveBeenCalled();
});

it('retries the same policy after a failed storage write', async () => {
  const { control, chrome, data } = setup();
  const save = chrome.storage.session.set;
  // Both the initial attachment and its cleanup try to save on this pass.
  save.mockRejectedValueOnce(new Error('storage busy')).mockRejectedValueOnce(new Error('storage busy'));
  await expect(control.set('policy', [A])).rejects.toThrow('storage busy');
  expect(data.cosActiveTabs).toEqual([]);
  const lastAttempt = save.mock.calls.at(-1)![0];
  save.mockClear();
  await control.set('policy', [A]);
  expect(save).toHaveBeenCalledWith(lastAttempt);
  expect(data.cosActiveTabs).toEqual([{ ...A, attached: false, failed: true }]);
});

it('writes the last successful policy again after a single failed clear', async () => {
  const { control, chrome, data } = setup();
  const save = chrome.storage.session.set;
  await control.set('policy', [A]);
  const before = data.cosActiveTabs;
  save.mockClear();
  save.mockRejectedValueOnce(new Error('storage busy'));
  await expect(control.set('policy', [])).rejects.toThrow('storage busy');
  expect(save).toHaveBeenCalledWith({ cosActiveTabs: [] });
  expect(data.cosActiveTabs).toEqual(before);
  save.mockClear();
  await control.set('policy', [A]);
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith({ cosActiveTabs: before });
});

it('publishes the first snapshot again when the worker restarts', async () => {
  const { control, chrome, make, data } = setup();
  await control.set('policy', [A]);
  const before = data.cosActiveTabs;
  chrome.storage.session.set.mockClear();
  await make().set('policy', [A]);
  expect(chrome.storage.session.set).toHaveBeenCalledWith({ cosActiveTabs: before });
});

it('persists a retained URL change and a later attachment loss', async () => {
  const { control, chrome, tabs, data } = setup();
  const save = chrome.storage.session.set;
  await control.set('policy', [A], () => true);
  save.mockClear();
  const moved = { ...A, url: B.url };
  tabs.set(A.id, moved);
  await control.navigation(A.id, moved);
  expect(save).toHaveBeenCalledWith({ cosActiveTabs: [{ ...moved, attached: true, failed: false }] });
  save.mockClear();
  await control.detached({ tabId: A.id });
  expect(save).toHaveBeenCalled();
  expect(data.cosActiveTabs).toEqual([{ ...moved, attached: false, failed: true }]);
});

it('clears stale storage when the first policy is empty', async () => {
  const { control, data } = setup([{ ...A, attached: true, failed: false }]);
  await control.set('policy', []);
  expect(data.cosActiveTabs).toEqual([]);
});
