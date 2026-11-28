import { el, icon, run, toast } from './dom.js';
import { t, ui } from './i18n.js';

/** One optional, self-contained viewer for images already admitted to the session recording. */
let viewerEnabled = true;

export function setImageViewerEnabled(enabled: boolean): void {
  viewerEnabled = enabled;
  for (const image of document.querySelectorAll<HTMLImageElement>('.recorded-image-clickable')) {
    image.tabIndex = enabled ? 0 : -1;
    if (enabled) image.setAttribute('role', 'button');
    else image.removeAttribute('role');
  }
  if (!enabled) document.querySelector<HTMLDialogElement>('.recorded-image-dialog')?.close();
  document.documentElement.classList.toggle('recorded-image-viewer-off', !enabled);
}

/** Keep session/asset identity next to the image, never decode image bytes into an OS path. */
export function makeRecordedImageClickable(
  image: HTMLImageElement,
  sessionId: string,
  assetId: string,
  originalInChatGPT = false
): void {
  image.classList.add('recorded-image-clickable');
  image.tabIndex = viewerEnabled ? 0 : -1;
  if (viewerEnabled) image.setAttribute('role', 'button');
  ui(image, 'title', () => t('Click to enlarge image'));
  const open = () => {
    if (viewerEnabled && image.complete && image.naturalWidth > 0) {
      showRecordedImage(image.src, sessionId, assetId, originalInChatGPT);
    }
  };
  image.addEventListener('click', open);
  image.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (!viewerEnabled) return;
    event.preventDefault();
    open();
  });
}

function showRecordedImage(source: string, sessionId: string, assetId: string, originalInChatGPT: boolean): void {
  document.querySelector<HTMLDialogElement>('.recorded-image-dialog')?.close();
  const dialog = document.createElement('dialog');
  dialog.className = 'recorded-image-dialog';
  ui(dialog, 'aria-label', () => t('Image viewer'));

  const toolbar = el('div', 'recorded-image-toolbar');
  const title = el('span', 'recorded-image-title', () => t('Recorded image preview'));
  const counter = el('output', 'recorded-image-zoom');
  const action = (label: string, iconName: string, onClick: () => void) => {
    const button = el('button', 'btn') as HTMLButtonElement;
    button.type = 'button';
    button.append(icon(iconName), el('span', '', () => t(label)));
    ui(button, 'aria-label', () => t(label));
    button.addEventListener('click', onClick);
    return button;
  };

  let scale = 1;
  const viewport = el('div', 'recorded-image-viewport');
  const stage = el('div', 'recorded-image-stage');
  const full = document.createElement('img');
  full.alt = t('Recorded image preview');
  full.src = source;
  full.draggable = false;
  stage.append(full);
  viewport.append(stage);

  const render = () => {
    const width = full.naturalWidth || 1;
    const height = full.naturalHeight || 1;
    const fit = Math.min(1, (viewport.clientWidth - 4) / width, (viewport.clientHeight - 4) / height);
    const pixelWidth = Math.max(1, Math.round(width * fit * scale));
    const pixelHeight = Math.max(1, Math.round(height * fit * scale));
    full.style.width = `${pixelWidth}px`;
    full.style.height = `${pixelHeight}px`;
    stage.style.width = `${Math.max(viewport.clientWidth, pixelWidth)}px`;
    stage.style.height = `${Math.max(viewport.clientHeight, pixelHeight)}px`;
    counter.textContent = `${Math.round(scale * 100)}%`;
  };
  const zoom = (next: number) => {
    scale = Math.min(8, Math.max(0.25, Math.round(next * 100) / 100));
    render();
  };

  toolbar.append(title,
    action('Zoom out', 'i-zoom-out', () => zoom(scale / 1.5)),
    counter,
    action('Zoom in', 'i-zoom-in', () => zoom(scale * 1.5)),
    action('Fit image', 'i-dock-restore', () => zoom(1)));

  const save = action('Save preview', 'i-export', () => void (async () => {
    save.disabled = true;
    try {
      const result = await run(window.api.saveSessionImage(sessionId, assetId));
      if (result === 'saved') toast(t('Image preview saved'));
      else if (result === 'unavailable') toast(t('Image preview is no longer available'));
    } finally { save.disabled = false; }
  })());
  toolbar.append(save);
  if (originalInChatGPT) {
    toolbar.append(action('Open chat for original', 'i-out', () => void run(window.api.openSessionChat(sessionId))));
  }
  const close = action('Close', 'i-x', () => dialog.close());
  toolbar.append(close);
  dialog.append(toolbar, viewport);

  const onKeydown = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === '+' || event.key === '=') { event.preventDefault(); zoom(scale * 1.5); }
    else if (event.key === '-') { event.preventDefault(); zoom(scale / 1.5); }
    else if (event.key === '0') { event.preventDefault(); zoom(1); }
  };
  dialog.addEventListener('keydown', onKeydown);
  viewport.addEventListener('wheel', event => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    zoom(scale * (event.deltaY < 0 ? 1.2 : 1 / 1.2));
  }, { passive: false });
  viewport.addEventListener('dblclick', () => zoom(scale === 1 ? 2 : 1));
  const onResize = () => render();
  window.addEventListener('resize', onResize);
  dialog.addEventListener('close', () => {
    window.removeEventListener('resize', onResize);
    dialog.remove();
  }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
  if (full.complete) render();
  else full.addEventListener('load', render, { once: true });
  close.focus();
}
