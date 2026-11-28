import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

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
  const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('.recorded-image-toolbar button')]
    .find(item => item.getAttribute('aria-label') === label)!;
  button('Zoom in').click();
  expect(document.querySelector('.recorded-image-zoom')?.textContent).toBe('150%');
  button('Fit image').click();
  expect(document.querySelector('.recorded-image-zoom')?.textContent).toBe('100%');
  button('Save preview').click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(save).toHaveBeenCalledExactlyOnceWith('session-12345678', 'abcd1234.bin');
  button('Open chat for original').click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(openChat).toHaveBeenCalledExactlyOnceWith('session-12345678');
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
