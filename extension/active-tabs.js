/** Lightweight rendering leases. The bridge/operation owns activity, never this module. */
export function createActiveTabs(chrome) {
  const KEY = 'cosActiveTabs';
  // A debugger command to a renderer that never answers (a huge or hung chat page) must not hold every
  // later lease change, and with it the status pass, forever (2026-11-01).
  const COMMAND_MS = 5000;
  const within = (work, label) => {
    let timer;
    return Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), COMMAND_MS); })])
      .finally(() => clearTimeout(timer));
  };
  const scopes = new Map(), states = new Map(), retiring = new Set(), cancelled = new Map();
  let syncing = null, again = false;
  const valid = tab => Number.isInteger(tab?.id) && tab.id > 0 && typeof tab.url === 'string' &&
    tab.url.length <= 4096 && /^https:\/\/(chatgpt\.com|chat\.openai\.com)\//.test(tab.url) && !tab.pendingUrl;
  // sync() serializes all writers. Compare only with a successful write by
  // this worker. Startup and a failed write must both publish the next snapshot.
  let saved = null;
  async function save() {
    const rows = [...states.values(), ...retiring]
      .filter(s => s.attached || s.failed).map(s => ({ id: s.id, url: s.url, attached: s.attached, failed: s.failed === true }));
    if (saved?.length === rows.length && rows.every((row, i) => row.id === saved[i].id &&
        row.url === saved[i].url && row.attached === saved[i].attached && row.failed === saved[i].failed)) return;
    saved = null;
    await chrome.storage.session.set({ [KEY]: rows });
    saved = rows;
  }
  function retiringTab(id, attachedOnly = false) {
    for (const state of retiring) if (state.id === id && (!attachedOnly || state.attached)) return state;
    return null;
  }
  const loaded = (async () => {
    // Persisted attachment custody permits cleanup only. Fresh policy must earn a new lease.
    const stored = (await chrome.storage.session.get(KEY))[KEY];
    for (const tab of (Array.isArray(stored) ? stored : []).slice(0, 64)) {
      if (!valid(tab)) continue;
      if (tab.attached) retiring.add({ id: tab.id, url: tab.url, attached: true });
      if (tab.failed) cancelled.set(tab.id, tab.url);
    }
  })();
  async function detach(state) {
    if (!state.attached) return;
    try { await within(chrome.debugger.detach({ tabId: state.id }), 'Detach'); }
    catch {
      const targets = await within(chrome.debugger.getTargets(), 'Target list');
      if (targets.some(t => t.tabId === state.id && t.attached)) throw new Error('Active tab release remains pending');
    }
    state.attached = false;
  }
  function current(state) { return states.get(state.id) === state && !state.cancelled; }
  async function attach(state) {
    if (cancelled.get(state.id) === state.url) state.failed = true;
    if (state.attached || state.failed || !current(state)) return;
    const tab = await chrome.tabs.get(state.id).catch(() => null);
    if (!current(state) || !valid(tab) || tab.url !== state.url) return;
    // A foreign debugger (including the browser tools) keeps its own session. Never steal it.
    state.attaching = true;
    const attaching = chrome.debugger.attach({ tabId: state.id }, '1.3');
    try { await within(attaching, 'Attach'); }
    catch (error) {
      state.failed = true;
      // An attach that answers after its time ran out is ours: it goes into retiring custody, released by the
      // bounded detach and kept there until the release is confirmed (CodeRabbit on #2027).
      if (/timed out/.test(error?.message || '')) void attaching.then(() => { state.attached = true; retiring.add(state); return sync(); }).catch(() => undefined);
      return;
    }
    finally { state.attaching = false; }
    state.attached = true;
    try {
      await save();
      const latest = await chrome.tabs.get(state.id);
      if (!current(state) || !valid(latest) || latest.url !== state.url) throw new Error('Tab changed');
      await within(chrome.debugger.sendCommand({ tabId: state.id }, 'Emulation.setFocusEmulationEnabled', { enabled: true }), 'Focus emulation');
      if (!current(state)) throw new Error('Activity ended');
    } catch {
      state.failed = true;
      // A release that cannot be confirmed stays in retiring custody, retried on every later pass, so a
      // failed lease is never left attached (CodeRabbit on #2027).
      try { await detach(state); } catch { retiring.add(state); }
    }
  }
  function sync() {
    if (syncing) { again = true; return syncing; }
    syncing = (async () => {
      await loaded;
      let pending = null;
      do {
        again = false;
        // A release that keeps failing stays for the next pass, but does not keep other tabs from their
        // leases (CodeRabbit on #2027); the pass still reports it once the rest is done.
        for (const state of retiring) {
          try { await detach(state); retiring.delete(state); }
          catch (error) { pending ??= error; }
        }
        for (const [id, url] of cancelled) if (states.get(id)?.url !== url) cancelled.delete(id);
        // No DOM, Runtime, Network, screenshots, artificial input or polling domains. A tab whose previous
        // lease is still being released waits for it: a second attach would fail and mark it failed for
        // good (CodeRabbit on #2027).
        for (const state of states.values()) if (!retiringTab(state.id)) await attach(state);
        await save();
      } while (again);
      if (pending) throw pending;
    })().finally(() => { syncing = null; });
    return syncing;
  }
  function project() {
    const wanted = new Map();
    for (const scope of scopes.values()) for (const tab of scope.tabs) if (valid(tab) && wanted.size < 64) wanted.set(tab.id, tab);
    for (const [id, state] of states) {
      if (wanted.get(id)?.url === state.url) continue;
      state.cancelled = true;
      states.delete(id);
      if (state.attached || state.attaching) retiring.add(state);
    }
    for (const [id, tab] of wanted) if (!states.has(id)) states.set(id, { id, url: tab.url, attached: false, failed: false });
    return sync();
  }
  return {
    // These are projections of existing owners, not persisted activity or opening authority.
    set(scope, tabs, eligible = null) {
      if (tabs.length) scopes.set(scope, { tabs: tabs.filter(valid).slice(0, 64), eligible });
      else scopes.delete(scope);
      return project();
    },
    owns(id) { return states.has(id) || retiringTab(id) !== null; },
    revoke() { scopes.clear(); return project(); },
    navigation(id, tab = null) {
      if (!states.has(id) && !retiringTab(id)) return Promise.resolve();
      let retained = false;
      for (const scope of scopes.values()) {
        if (!scope.tabs.some(previous => previous.id === id)) continue;
        const keep = tab?.id === id && valid(tab) && scope.eligible?.(tab) === true;
        scope.tabs = keep ? scope.tabs.map(previous => previous.id === id ? tab : previous)
          : scope.tabs.filter(previous => previous.id !== id);
        retained ||= keep;
      }
      // SPA routing keeps the browser document. Its existing owner can approve
      // the new route without suspending rendering during native New Chat.
      // Full document loads pass no tab and always release the old lease.
      const state = states.get(id);
      if (retained && state) {
        if (cancelled.get(id) === state.url) cancelled.set(id, tab.url);
        state.url = tab.url;
      }
      return project();
    },
    detached({ tabId }) {
      // Our own release can notify before its promise settles. It belongs to the retired
      // attachment, never a freshly projected successor at the same tab id.
      const old = retiringTab(tabId, true);
      if (old) { old.attached = false; return sync(); }
      // Chrome/user cancellation lasts until this activity scope ends. No attach loop.
      const state = states.get(tabId);
      if (!state) return Promise.resolve();
      state.attached = false; state.failed = true; cancelled.set(tabId, state.url);
      return sync();
    }
  };
}
