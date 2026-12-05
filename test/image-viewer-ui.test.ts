import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';

let dom: JSDOM;
let save: ReturnType<typeof vi.fn>;
let openChat: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.resetModules();
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://local.test/' });
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document,
    HTMLElement: dom.window.HTMLElement, HTMLButtonElement: dom.window.HTMLButtonElement
  });
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    clientWidth: { configurable: true, get() { return this.classList?.contains('recorded-image-viewport') ? 900 : 0; } },
    clientHeight: { configurable: true, get() { return this.classList?.contains('recorded-image-viewport') ? 700 : 0; } }
  });
  Object.defineProperties(dom.window.HTMLImageElement.prototype, {
    complete: { configurable: true, get() { return true; } },
    naturalWidth: { configurable: true, get() { return this.src.includes('tiny-upload') ? 136 : 800; } },
    naturalHeight: { configurable: true, get() { return this.src.includes('tiny-upload') ? 163 : 600; } }
  });
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  dom.window.HTMLDialogElement.prototype.close = function () {
    this.open = false;
    this.dispatchEvent(new dom.window.Event('close'));
  };
  save = vi.fn(async () => ({ ok: true, data: 'saved' }));
  openChat = vi.fn(async () => ({ ok: true, data: true }));
  (dom.window as any).api = { saveSessionImage: save, openSessionChat: openChat };
});

afterEach(() => dom.window.close());

it('keeps the image toolbar fully clickable outside the Electron drag region', () => {
  const css = readFileSync(new URL('../src/renderer/styles.css', import.meta.url), 'utf8');
  const dialog = css.match(/\.recorded-image-dialog \{[^}]+\}/)?.[0] ?? '';
  const toolbar = css.match(/\.recorded-image-toolbar \{[^}]+\}/)?.[0] ?? '';
  const buttons = css.match(/\.recorded-image-toolbar \.btn \{[^}]+\}/)?.[0] ?? '';
  expect(dialog).toContain('inset: 0; margin: auto;');
  expect(dialog).toContain('-webkit-app-region: no-drag;');
  expect(toolbar).toContain('-webkit-app-region: no-drag;');
  expect(buttons).toContain('min-height: 40px;');
  expect(buttons).toContain('-webkit-app-region: no-drag;');
});

it('opens a recorded image, zooms and saves only its recorded owner/asset', async () => {
  const { makeRecordedImageClickable } = await import('../src/renderer/image-viewer.js');
  const preview = document.createElement('img');
  preview.src = 'data:image/png;base64,iVBORw0KGgo=';
  Object.defineProperties(preview, { complete: { value: true }, naturalWidth: { value: 800 }, naturalHeight: { value: 600 } });
  document.body.append(preview);
  makeRecordedImageClickable(preview, 'session-12345678', 'abcd1234.bin', true);

  preview.click();
  expect(document.querySelector('.recorded-image-dialog')).not.toBeNull();
  expect(preview.getAttribute('role')).toBe('button');
  const full = document.querySelector<HTMLImageElement>('.recorded-image-stage img')!;
  expect(full.style.width).toBe('896px');
  const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('.recorded-image-toolbar button')]
    .find(item => item.getAttribute('aria-label') === label)!;
  button('Zoom in').click();
  expect(document.querySelector('.recorded-image-zoom')?.textContent).toBe('150%');
  expect(full.style.width).toBe('1344px');
  button('Fit image').click();
  expect(document.querySelector('.recorded-image-zoom')?.textContent).toBe('100%');
  expect(full.style.width).toBe('896px');
  button('Save preview').click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(save).toHaveBeenCalledExactlyOnceWith('session-12345678', 'abcd1234.bin');
  button('Open chat for original').click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(openChat).toHaveBeenCalledExactlyOnceWith('session-12345678');
});

it('zooms unrecorded timeline images without offering to save a non-recorded asset', async () => {
  const { makeImageZoomable } = await import('../src/renderer/image-viewer.js');
  const photo = document.createElement('img');
  photo.src = 'https://images.openai.com/static-rsc-test/example';
  photo.alt = 'Reference photo';
  document.body.append(photo);
  makeImageZoomable(photo);

  photo.click();
  expect(document.querySelector('.recorded-image-dialog')).not.toBeNull();
  expect(document.querySelector('.recorded-image-title')?.textContent).toBe('Reference photo');
  const labels = [...document.querySelectorAll<HTMLButtonElement>('.recorded-image-toolbar button')]
    .map(item => item.getAttribute('aria-label'));
  expect(labels).not.toContain('Save preview');
  const full = document.querySelector<HTMLImageElement>('.recorded-image-stage img')!;
  expect(full.style.width).toBe('896px');
  const zoom = [...document.querySelectorAll<HTMLButtonElement>('.recorded-image-toolbar button')]
    .find(item => item.getAttribute('aria-label') === 'Zoom in')!;
  zoom.click();
  expect(full.style.width).toBe('1344px');
  expect(save).not.toHaveBeenCalled();
});

it('enlarges a small uploaded thumbnail to fit the viewer before zooming further', async () => {
  const { makeImageZoomable } = await import('../src/renderer/image-viewer.js');
  const preview = document.createElement('img');
  preview.src = 'https://local.test/tiny-upload.png';
  document.body.append(preview);
  makeImageZoomable(preview);

  preview.click();
  const full = document.querySelector<HTMLImageElement>('.recorded-image-stage img')!;
  expect(full.style.width).toBe('581px');
  expect(full.style.height).toBe('696px');
  expect(document.querySelector('.recorded-image-zoom')?.textContent).toBe('100%');
  const zoom = [...document.querySelectorAll<HTMLButtonElement>('.recorded-image-toolbar button')]
    .find(button => button.getAttribute('aria-label') === 'Zoom in')!;
  zoom.click();
  expect(full.style.width).toBe('871px');
  expect(full.style.height).toBe('1044px');
  expect(document.querySelector('.recorded-image-zoom')?.textContent).toBe('150%');
});

it('opens a linked image in the viewer without triggering the surrounding link', async () => {
  const { makeImageZoomable } = await import('../src/renderer/image-viewer.js');
  const navigate = vi.fn();
  const link = document.createElement('a');
  link.href = 'https://example.com/full-image';
  link.addEventListener('click', navigate);
  const photo = document.createElement('img');
  photo.src = 'https://images.openai.com/static-rsc-test/example';
  link.append(photo);
  document.body.append(link);
  makeImageZoomable(photo);

  photo.click();
  expect(document.querySelector('.recorded-image-dialog')).not.toBeNull();
  expect(navigate).not.toHaveBeenCalled();
});

it('closes on a primary click on the enlarged image, not on a right click or toolbar click', async () => {
  const { makeImageZoomable } = await import('../src/renderer/image-viewer.js');
  const preview = document.createElement('img');
  preview.src = 'https://local.test/picture.png';
  document.body.append(preview);
  makeImageZoomable(preview);
  preview.click();

  const dialog = document.querySelector<HTMLDialogElement>('.recorded-image-dialog')!;
  const full = dialog.querySelector<HTMLImageElement>('.recorded-image-stage img')!;
  const zoom = [...dialog.querySelectorAll<HTMLButtonElement>('.recorded-image-toolbar button')]
    .find(button => button.getAttribute('aria-label') === 'Zoom in')!;
  zoom.click();
  expect(dialog.open).toBe(true);
  full.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, button: 2 }));
  expect(dialog.open).toBe(true);
  full.click();
  expect(dialog.isConnected).toBe(false);
});

it('closes only for a backdrop click outside the image dialog bounds', async () => {
  const { makeImageZoomable } = await import('../src/renderer/image-viewer.js');
  const preview = document.createElement('img');
  preview.src = 'https://local.test/picture.png';
  document.body.append(preview);
  makeImageZoomable(preview);
  preview.click();

  const dialog = document.querySelector<HTMLDialogElement>('.recorded-image-dialog')!;
  dialog.getBoundingClientRect = () => ({ left: 100, top: 100, right: 800, bottom: 700 } as DOMRect);
  dialog.dispatchEvent(new dom.window.MouseEvent('click', { button: 0, bubbles: true, clientX: 250, clientY: 250 }));
  expect(dialog.open).toBe(true);
  dialog.querySelector('.recorded-image-viewport')!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, clientX: 50, clientY: 50 }));
  expect(dialog.open).toBe(true);
  dialog.dispatchEvent(new dom.window.MouseEvent('click', { button: 0, bubbles: true, clientX: 50, clientY: 50 }));
  expect(dialog.isConnected).toBe(false);
});

it('obeys the saved off switch, including an already-open image dialog', async () => {
  const { makeRecordedImageClickable, setImageViewerEnabled } = await import('../src/renderer/image-viewer.js');
  const preview = document.createElement('img');
  preview.src = 'data:image/png;base64,iVBORw0KGgo=';
  Object.defineProperties(preview, { complete: { value: true }, naturalWidth: { value: 100 } });
  document.body.append(preview);
  makeRecordedImageClickable(preview, 'session-12345678', 'abcd1234.bin');
  preview.click();
  expect(document.querySelector('.recorded-image-dialog')).not.toBeNull();
  setImageViewerEnabled(false);
  expect(document.querySelector('.recorded-image-dialog')).toBeNull();
  expect(preview.hasAttribute('role')).toBe(false);
  preview.click();
  expect(document.querySelector('.recorded-image-dialog')).toBeNull();
  setImageViewerEnabled(true);
  preview.dispatchEvent(new dom.window.KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }));
  expect(document.querySelector('.recorded-image-dialog')).not.toBeNull();
  expect(save).not.toHaveBeenCalled();
});
