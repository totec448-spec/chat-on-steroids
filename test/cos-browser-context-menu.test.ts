import { describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { MAIN_TEXTS } from '../src/shared/main-texts.js';
import { pageContextMenuTemplate, type PageMenuParams } from '../src/main/cos-browser/page-context-menu.js';
// #2423: Electron draws no context menu for a page view, so right-click did nothing in the built-in browser.
const flags = { canUndo: true, canRedo: true, canCut: true, canCopy: true, canPaste: true, canDelete: true, canSelectAll: true, canEditRichly: false };
const page = (extra: Partial<PageMenuParams> = {}): PageMenuParams =>
  ({ isEditable: false, editFlags: { ...flags, canCut: false, canPaste: false }, selectionText: '', linkURL: '', mediaType: 'none', hasImageContents: false, ...extra });
const actions = () => ({ copyLink: vi.fn(), copyImage: vi.fn() });
const labels = (template: Array<{ label?: string; role?: string; type?: string }>) =>
  template.map(item => item.type === 'separator' ? '-' : item.label ?? item.role);
describe('built-in browser page context menu', () => {
  it('offers Cut, Copy, Paste and Select All in an editable field, including the ChatGPT composer', () => {
    expect(pageContextMenuTemplate(page({ isEditable: true, editFlags: flags }), actions())).toEqual([
      { role: 'cut', enabled: true }, { role: 'copy', enabled: true }, { role: 'paste', enabled: true }, { role: 'selectAll', enabled: true }
    ]);
  });
  it('offers Copy and Select All for selected page text', () => {
    expect(labels(pageContextMenuTemplate(page({ selectionText: 'some words' }), actions()))).toEqual(['copy', 'selectAll']);
  });
  it('offers nothing over a page that has no selection, link or image', () => {
    expect(pageContextMenuTemplate(page(), actions())).toEqual([]);
    expect(pageContextMenuTemplate(page({ selectionText: '   ' }), actions())).toEqual([]);
  });
  it('copies the address of an http or https link and never opens it in this window', () => {
    const run = actions();
    const template = pageContextMenuTemplate(page({ linkURL: 'https://example.com/a?b=1' }), run);
    expect(labels(template)).toEqual(['Copy link address']);
    (template[0] as { click: () => void }).click();
    expect(run.copyLink).toHaveBeenCalledWith('https://example.com/a?b=1');
    expect(run.copyImage).not.toHaveBeenCalled();
  });
  it('offers a separate explicit new-tab choice only when its owner supplies an action', () => {
    const run = { ...actions(), openLinkInTab: vi.fn() };
    const url = 'https://example.test/link';
    const template = pageContextMenuTemplate(page({ linkURL: url }), run);
    expect(labels(template)).toEqual(['Open link in new tab', 'Copy link address']);
    expect(run.openLinkInTab).not.toHaveBeenCalled();
    (template[0] as { click: () => void }).click();
    expect(run.openLinkInTab).toHaveBeenCalledExactlyOnceWith(url);
    expect(run.copyLink).not.toHaveBeenCalled();
    expect(pageContextMenuTemplate(page({ linkURL: 'file:///tmp/a' }), run)).toEqual([]);
  });
  it('offers no link item for an address that is not http or https', () => {
    for (const linkURL of ['javascript:alert(1)', 'file:///etc/hosts', 'data:text/html,x', 'blob:https://a/b', 'chrome://settings'])
      expect(pageContextMenuTemplate(page({ linkURL }), actions()), linkURL).toEqual([]);
  });
  it('copies an image that has contents, and not one that has not loaded', () => {
    const run = actions();
    const template = pageContextMenuTemplate(page({ mediaType: 'image', hasImageContents: true }), run);
    expect(labels(template)).toEqual(['Copy image']);
    (template[0] as { click: () => void }).click();
    expect(run.copyImage).toHaveBeenCalledTimes(1);
    expect(pageContextMenuTemplate(page({ mediaType: 'image', hasImageContents: false }), actions())).toEqual([]);
    expect(pageContextMenuTemplate(page({ mediaType: 'video', hasImageContents: true }), actions())).toEqual([]);
  });
  it('groups a selected linked image as selection, then link, then image', () => {
    const template = pageContextMenuTemplate(page({
      selectionText: 'x', linkURL: 'http://example.com/', mediaType: 'image', hasImageContents: true
    }), actions());
    expect(labels(template)).toEqual(['copy', 'selectAll', '-', 'Copy link address', 'Copy image']);
  });
  it('is wired to every page of the built-in browser, in the one place that wires them', () => {
    const source = readFileSync(new URL('../src/main/cos-browser/host.ts', import.meta.url), 'utf8');
    const start = source.indexOf('  private wire(contents: WebContents): void {');
    const wire = source.slice(start, source.indexOf('\n  }\n', start));
    expect(wire).toContain("contents.on('context-menu'");
    expect(wire).toContain('pageContextMenuTemplate(');
    // The menu is shown on the window that holds the page. Actual click ownership is tested at the host.
    const at = wire.indexOf("contents.on('context-menu'");
    const handler = wire.slice(at, wire.indexOf('\n    });', at));
    expect(handler).toContain('.popup(');
    expect(handler).not.toMatch(/openExternal|loadURL/);
  });
  it('has its own labels in every interface language', () => {
    for (const source of ['Copy link address', 'Copy image', 'Open link in new tab'] as const) expect(MAIN_TEXTS).toContain(source);
    for (const file of readdirSync('src/renderer/locales').filter(name => name.endsWith('.json'))) {
      const catalog = JSON.parse(readFileSync(`src/renderer/locales/${file}`, 'utf8')) as Record<string, string>;
      for (const source of ['Copy link address', 'Copy image', 'Open link in new tab']) expect(catalog[source]?.trim(), `${file}: ${source}`).toBeTruthy();
    }
  });
});
