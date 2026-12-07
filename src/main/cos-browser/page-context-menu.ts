import type { ContextMenuParams, MenuItemConstructorOptions } from 'electron';
import { editContextMenuTemplate } from '../edit-context-menu.js';
import { mainText } from '../main-texts.js';

/** What the menu reads of Electron's `context-menu` event (#2423). */
export type PageMenuParams = Pick<ContextMenuParams, 'isEditable' | 'editFlags' | 'selectionText' | 'linkURL' | 'mediaType' | 'hasImageContents'>;

export interface PageMenuActions {
  copyLink: (url: string) => void;
  copyImage: () => void;
}

/**
 * The menu for a page of the built-in browser. Electron draws none for a page view, so without this
 * right-click did nothing there: not on selected text, not in a field, not in ChatGPT's composer.
 * Editing and copying use native roles, which keep the page's own selection and a trusted paste event.
 * A link is only copied, never opened here: a click on it already follows the page's own handling.
 */
export function pageContextMenuTemplate(params: PageMenuParams, actions: PageMenuActions): MenuItemConstructorOptions[] {
  if (params.isEditable) return editContextMenuTemplate(params);
  const groups: MenuItemConstructorOptions[][] = [];
  if (params.selectionText.trim()) groups.push([{ role: 'copy' }, { role: 'selectAll' }]);
  const link = params.linkURL;
  const web = /^https?:/i.test(link);
  const image = params.mediaType === 'image' && params.hasImageContents;
  const targets: MenuItemConstructorOptions[] = [];
  if (web) targets.push({ label: mainText('Copy link address'), click: () => actions.copyLink(link) });
  if (image) targets.push({ label: mainText('Copy image'), click: () => actions.copyImage() });
  if (targets.length) groups.push(targets);
  return groups.flatMap((group, index) => index === 0 ? group : [{ type: 'separator' as const }, ...group]);
}
