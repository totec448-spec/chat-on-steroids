import path from 'node:path';
import { app, dialog, type BrowserWindow } from 'electron';
import { dialogLabel, mainText } from './main-texts.js';
import { replaceFile } from './replace-file.js';
import { recordedInputImage } from './session/input-history.js';

export type ImageSaveResult = 'saved' | 'cancelled' | 'unavailable';

/** Save only a validated, recorded image whose owning session references this asset. */
export async function saveRecordedSessionImage(sessionId: string, assetId: string, owner: BrowserWindow | null): Promise<ImageSaveResult> {
  const dataUrl = await recordedInputImage(sessionId, assetId);
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl ?? '');
  if (!match) return 'unavailable';
  const extension = match[1] === 'jpeg' ? 'jpg' : match[1]!;
  const data = Buffer.from(match[2]!, 'base64');
  const options = {
    ...dialogLabel('Save image preview'),
    defaultPath: path.join(app.getPath('downloads'), `chatgpt-image-${assetId.slice(0, 8)}.${extension}`),
    filters: [{ name: mainText('Image files'), extensions: [extension] }]
  };
  const chosen = owner && !owner.isDestroyed() ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options);
  if (chosen.canceled || !chosen.filePath) return 'cancelled';
  await replaceFile(chosen.filePath, data, 'image save');
  return 'saved';
}
