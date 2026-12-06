import path from 'node:path';
import { app, dialog, type BrowserWindow } from 'electron';
import { replaceFile } from './replace-file.js';
import { dialogLabel } from './main-texts.js';

/** Explicit native Save As for an image already displayed in CoS. A recorded
 * image can still be saved through its verified session/asset toolbar action. */
export async function saveDisplayedImage(source: string, owner: BrowserWindow): Promise<void> {
  const data = /^data:image\/(png|jpeg|webp|gif);base64,([a-z0-9+/=]+)$/i.exec(source);
  // Image bytes from data URLs are bounded before decoding. Do not dereference
  // file:, blob:, javascript: or renderer-supplied OS paths.
  if (data && source.length > 32_000_000) return;
  let imageUrl: URL | null = null;
  if (!data) {
    try {
      imageUrl = new URL(source);
      if (imageUrl.protocol !== 'https:' && imageUrl.protocol !== 'http:') return;
    } catch { return; }
  }
  const extension = data?.[1]?.toLowerCase().replace('jpeg', 'jpg')
    ?? /\.(png|jpe?g|webp|gif|avif|bmp)(?:$|[?#])/i.exec(imageUrl!.pathname)?.[1]?.toLowerCase().replace('jpeg', 'jpg')
    ?? 'img';
  const chosen = await dialog.showSaveDialog(owner, {
    ...dialogLabel('Save image as…'),
    defaultPath: path.join(app.getPath('downloads'), `chatgpt-image.${extension}`)
  });
  if (chosen.canceled || !chosen.filePath || owner.isDestroyed()) return;
  if (data) {
    await replaceFile(chosen.filePath, Buffer.from(data[2]!, 'base64'), 'image save');
    return;
  }

  // Choose the destination BEFORE Chromium begins the download. Its download
  // item then uses that path; no silent automatic Downloads-folder write.
  const contents = owner.webContents;
  const sourceUrl = imageUrl!.href;
  let timer: ReturnType<typeof setTimeout>;
  const cleanup = () => {
    clearTimeout(timer);
    contents.session.removeListener('will-download', onDownload);
  };
  const onDownload = (_event: Electron.Event, item: Electron.DownloadItem, from: Electron.WebContents) => {
    if (from !== contents || !item.getURLChain().includes(sourceUrl)) return;
    cleanup();
    item.setSavePath(chosen.filePath!);
  };
  contents.session.on('will-download', onDownload);
  timer = setTimeout(cleanup, 30_000);
  try { contents.downloadURL(sourceUrl); }
  catch (error) { cleanup(); throw error; }
}
