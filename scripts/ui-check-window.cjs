// Resize a UI check's window and wait until it really has that size.
//
// `setSize` asks the window manager; it does not promise anything. A tiling window manager (Hyprland
// through XWayland, issues #2233 and #2234) can ignore the request or apply it late, so a check that
// measured the layout right after the call asserted on a window that never reached its narrow
// breakpoint, and failed on the layout instead of on the window.
//
// The width must arrive exactly. The height may stop short, never run over: macOS clamps a taller window to its work
// area, and the checks that ask for one accept that. A window that settles at another width is
// reported as that, with both sizes, so the failure names the window manager and not the page.
//
// Wait for the size to stay unchanged for 300 ms: under Hyprland/XWayland, Electron can briefly
// report the requested size before the compositor restores the tiled size (#2233).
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
