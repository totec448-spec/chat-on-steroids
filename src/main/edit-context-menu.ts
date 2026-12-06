import type { ContextMenuParams, MenuItemConstructorOptions } from 'electron';

/** Native roles retain Chromium's current selection, undo history and trusted paste
 * event. Image paste therefore reaches the composer's existing attachment importer. */
export function editContextMenuTemplate(
  params: Pick<ContextMenuParams, 'isEditable' | 'editFlags'>
): MenuItemConstructorOptions[] {
  if (!params.isEditable) return [];
  return [
    { role: 'cut', enabled: params.editFlags.canCut },
    { role: 'copy', enabled: params.editFlags.canCopy },
    { role: 'paste', enabled: params.editFlags.canPaste },
    { role: 'selectAll', enabled: params.editFlags.canSelectAll }
  ];
}

/** The renderer has no native browser image context menu; Electron supplies it
 * for displayed images, including data URLs and modal image previews. */
export function imageContextMenuTemplate(
  params: Pick<ContextMenuParams, 'mediaType' | 'srcURL'>,
  actions: { copyImage: () => void; saveImage: (url: string) => void; copyAddress: (url: string) => void; openImage: (url: string) => void },
  label: (source: 'Save image as…' | 'Copy image' | 'Copy image address' | 'Open image in browser') => string = source => source
): MenuItemConstructorOptions[] {
  if (params.mediaType !== 'image') return [];
  const menu: MenuItemConstructorOptions[] = [];
  // A data/blob/asset URL isn't a useful external browser address, and the
  // renderer must never be able to make this menu launch arbitrary schemes.
  let externalUrl: string | null = null;
  try {
    const url = new URL(params.srcURL);
    if (url.protocol === 'https:' || url.protocol === 'http:') externalUrl = url.href;
  } catch { /* Data previews still have Copy image. */ }
  // Data previews can be saved from their displayed bytes. Blob and app-local
  // URLs are not transferable to another process as arbitrary file paths.
  const dataImage = /^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/=]+$/i.test(params.srcURL)
    && params.srcURL.length <= 32_000_000;
  if (externalUrl || dataImage) menu.push({ label: label('Save image as…'), click: () => actions.saveImage(externalUrl ?? params.srcURL) });
  menu.push({ label: label('Copy image'), click: actions.copyImage });
  if (externalUrl) {
    const url = externalUrl;
    menu.push(
      { label: label('Copy image address'), click: () => actions.copyAddress(url) },
      { label: label('Open image in browser'), click: () => actions.openImage(url) }
    );
  }
  return menu;
}
