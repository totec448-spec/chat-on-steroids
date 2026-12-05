import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:\\Downloads' },
  dialog: { showSaveDialog: vi.fn(async () => ({ canceled: false, filePath: 'C:\\Downloads\\beach.png' })) }
}));
vi.mock('../src/main/replace-file.js', () => ({ replaceFile: vi.fn(async () => undefined) }));

import { dialog } from 'electron';
import { replaceFile } from '../src/main/replace-file.js';
import { saveDisplayedImage } from '../src/main/image-context-save.js';

beforeEach(() => vi.clearAllMocks());

it('writes supported data image bytes only to the path chosen in Save As', async () => {
  const owner = { isDestroyed: () => false } as any;
  await saveDisplayedImage('data:image/png;base64,aGVsbG8=', owner);
  expect(dialog.showSaveDialog).toHaveBeenCalledOnce();
  expect(replaceFile).toHaveBeenCalledExactlyOnceWith('C:\\Downloads\\beach.png', Buffer.from('hello'), 'image save');
});

it('sets a chosen destination only for the matching image download owned by this window', async () => {
  let handle: ((event: any, item: any, origin: any) => void) | undefined;
  const setSavePath = vi.fn();
  const owner = {
    isDestroyed: () => false,
    webContents: {
      session: { on: vi.fn((_event: string, callback: typeof handle) => { handle = callback; }), removeListener: vi.fn() },
      downloadURL: vi.fn((url: string) => {
        handle?.({}, { getURLChain: () => [url], setSavePath }, {});
        expect(setSavePath).not.toHaveBeenCalled();
        handle?.({}, { getURLChain: () => [url], setSavePath }, owner.webContents);
      })
    }
  } as any;
  await saveDisplayedImage('https://example.com/picture.jpg', owner);
  expect(owner.webContents.downloadURL).toHaveBeenCalledExactlyOnceWith('https://example.com/picture.jpg');
  expect(setSavePath).toHaveBeenCalledExactlyOnceWith('C:\\Downloads\\beach.png');
  expect(owner.webContents.session.removeListener).toHaveBeenCalledOnce();
  expect(replaceFile).not.toHaveBeenCalled();
});

it('rejects file and javascript sources without prompting or writing', async () => {
  const owner = { isDestroyed: () => false } as any;
  await saveDisplayedImage('file:///C:/secrets.png', owner);
  await saveDisplayedImage('javascript:alert(1)', owner);
  await saveDisplayedImage('data:image/png;base64,!!!', owner);
  expect(dialog.showSaveDialog).not.toHaveBeenCalled();
  expect(replaceFile).not.toHaveBeenCalled();
});
