import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { editContextMenuTemplate, imageContextMenuTemplate } from '../src/main/edit-context-menu.js';

const flags = { canUndo: true, canRedo: true, canCut: true, canCopy: true, canPaste: true, canDelete: true, canSelectAll: true, canEditRichly: false };

describe('native editable context menu', () => {
  it('uses native edit roles without reading clipboard data or replacing the selection', () => {
    const menu = editContextMenuTemplate({ isEditable: true, editFlags: flags });
    expect(menu).toEqual([
      { role: 'cut', enabled: true }, { role: 'copy', enabled: true },
      { role: 'paste', enabled: true }, { role: 'selectAll', enabled: true }
    ]);
    expect(menu.every(item => !item.click)).toBe(true);
  });

  it('reflects the actual selection, clipboard and empty-field capabilities', () => {
    const empty = editContextMenuTemplate({ isEditable: true, editFlags: { ...flags, canCut: false, canCopy: false, canPaste: false, canSelectAll: false } });
    expect(empty.every(item => item.enabled === false)).toBe(true);
    const imageClipboard = editContextMenuTemplate({ isEditable: true, editFlags: { ...flags, canCut: false, canCopy: false } });
    expect(imageClipboard.map(item => [item.role, item.enabled])).toEqual([
      ['cut', false], ['copy', false], ['paste', true], ['selectAll', true]
    ]);
  });

  it('does not present editing actions over transcript content or other non-editable UI', () => {
    expect(editContextMenuTemplate({ isEditable: false, editFlags: flags })).toEqual([]);
  });

  it('opens the native editing menu on the window context-menu event only', () => {
    const source = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8');
    const start = source.indexOf("  window.webContents.on('context-menu'");
    const handler = source.slice(start, source.indexOf('\n  window.webContents.on(', start + 1));
    let callback: (event: unknown, params: unknown) => void = () => undefined;
    let shown = 0;
    const copyImageAt = vi.fn();
    const writeText = vi.fn();
    const saveDisplayedImage = vi.fn(async () => undefined);
    const openExternal = vi.fn(async () => undefined);
    const owner = { isDestroyed: () => false, webContents: { copyImageAt, on: (event: string, listener: typeof callback) => {
      expect(event).toBe('context-menu'); callback = listener;
    } } };
    const built: any[][] = [];
    const context = vm.createContext({ window: owner, editContextMenuTemplate, imageContextMenuTemplate,
      clipboard: { writeText }, shell: { openExternal }, saveDisplayedImage, mainText: (value: string) => value, logWarn: vi.fn(),
      Menu: { buildFromTemplate: (template: any[]) => {
        built.push(template);
        return { popup: (options: { window: unknown }) => { expect(options.window).toBe(owner); shown++; } };
      } }
    });
    vm.runInContext(handler, context);
    callback({}, { isEditable: false, editFlags: flags });
    expect(shown).toBe(0);
    callback({}, { isEditable: true, editFlags: flags });
    expect(shown).toBe(1);
    expect(built[0]).toHaveLength(4);
    callback({}, { mediaType: 'image', srcURL: 'https://example.com/beach.png', x: 21, y: 34, isEditable: false, editFlags: flags });
    expect(shown).toBe(2);
    expect(built[1]).toHaveLength(4);
    built[1]![0]!.click();
    expect(saveDisplayedImage).toHaveBeenCalledWith('https://example.com/beach.png', owner);
    built[1]![1]!.click();
    expect(copyImageAt).toHaveBeenCalledExactlyOnceWith(21, 34);
    built[1]![2]!.click();
    expect(writeText).toHaveBeenCalledWith('https://example.com/beach.png');
    built[1]![3]!.click();
    expect(openExternal).toHaveBeenCalledWith('https://example.com/beach.png');
    owner.isDestroyed = () => true;
    callback({}, { isEditable: true, editFlags: flags });
    expect(shown).toBe(2);
  });
});

it('offers image copying even for local previews and never opens non-HTTP image schemes', () => {
  const copyImage = vi.fn(), saveImage = vi.fn(), copyAddress = vi.fn(), openImage = vi.fn();
  const actions = { copyImage, saveImage, copyAddress, openImage };
  const preview = imageContextMenuTemplate({ mediaType: 'image', srcURL: 'data:image/png;base64,aaaa' }, actions);
  expect(preview.map(item => item.label)).toEqual(['Save image as…', 'Copy image']);
  preview[0]!.click!({} as any, {} as any, {} as any);
  expect(saveImage).toHaveBeenCalledWith('data:image/png;base64,aaaa');
  preview[1]!.click!({} as any, {} as any, {} as any);
  expect(copyImage).toHaveBeenCalledOnce();
  expect(imageContextMenuTemplate({ mediaType: 'image', srcURL: 'javascript:alert(1)' }, actions)).toHaveLength(1);
  expect(imageContextMenuTemplate({ mediaType: 'image', srcURL: 'file:///etc/passwd' }, actions)).toHaveLength(1);
  expect(imageContextMenuTemplate({ mediaType: 'none', srcURL: 'https://example.com/pic.png' }, actions)).toEqual([]);
  expect(copyAddress).not.toHaveBeenCalled();
  expect(openImage).not.toHaveBeenCalled();
});
