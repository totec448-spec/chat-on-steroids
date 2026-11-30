// Wait for the requested size to hold before measuring the layout. Under
// Hyprland/XWayland, Electron can briefly report the requested size before
// the compositor restores the tiled size (#2233).
// Allow macOS to clamp the height to its work area, but require the exact width.
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const SETTLE_MS = 300;

async function resizeWindow(win, width, height, { content = false, timeoutMs = 3000, pollMs = 25 } = {}) {
  if (content) win.setContentSize(width, height); else win.setSize(width, height);
  const read = () => { const [w, h] = content ? win.getContentSize() : win.getSize(); return { width: w, height: h }; };
  const deadline = performance.now() + timeoutMs;
  let last = read(), stableSince = performance.now();
  for (;;) {
    const now = performance.now();
    if (last.width === width && last.height <= height && now - stableSince >= SETTLE_MS) return last;
    if (now >= deadline) break;
    await pause(Math.min(pollMs, deadline - now));
    const next = read();
    if (next.width !== last.width || next.height !== last.height) stableSince = performance.now();
    last = next;
  }
  throw new Error(`The window did not resize and stay stable: asked for ${width}x${height}, last measured ${last.width}x${last.height} after ${timeoutMs} ms (a tiling window manager can override the request; float the window and run the check again).`);
}

/**
 * Whether a check shows its test window. On Linux X11 a hidden window reports a new size after `setSize` but keeps laying
 * the page out for the old one (a grid summing to 776 px in a 676 px window, still wrong 1.5 s later), so a layout
 * measured after a resize is stale until the window is shown. Windows already needs a shown window; macOS keeps its
 * test windows hidden so a run does not take the person's focus.
 */
const showsTestWindow = platform => platform === 'win32' || platform === 'linux';

module.exports = { resizeWindow, showsTestWindow };
