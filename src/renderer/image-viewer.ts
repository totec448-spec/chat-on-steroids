import { el, icon, run, toast } from './dom.js';
import { t, ui } from './i18n.js';

/** One optional, self-contained viewer for safe images shown in the conversation timeline. */
let viewerEnabled = true;

interface ImageViewerOptions {
  sessionId?: string;
  assetId?: string;
  originalInChatGPT?: boolean;
}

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
  makeImageZoomable(image, { sessionId, assetId, originalInChatGPT });
}

/** Zoom a safe timeline image even when it is not a session asset (e.g. a DIL photo). */
export function makeImageZoomable(image: HTMLImageElement, options: ImageViewerOptions = {}): void {
  image.classList.add('recorded-image-clickable');
  image.tabIndex = viewerEnabled ? 0 : -1;
  if (viewerEnabled) image.setAttribute('role', 'button');
  ui(image, 'title', () => t('Click to enlarge image'));
  const open = () => {
    const source = image.currentSrc || image.src;
    if (viewerEnabled && source) showImage(source, image.alt, options);
  };
  image.addEventListener('click', event => {
    // Markdown images may be wrapped in a link. The viewer owns this activation;
    // do not let the surrounding message link handler navigate away at bubble phase.
    event.preventDefault();
    event.stopPropagation();
    open();
  });
  image.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (!viewerEnabled) return;
    event.preventDefault();
    event.stopPropagation();
    open();
  });
}

function showImage(source: string, alt: string, options: ImageViewerOptions): void {
  document.querySelector<HTMLDialogElement>('.recorded-image-dialog')?.close();
  const dialog = document.createElement('dialog');
  dialog.className = 'recorded-image-dialog';
  ui(dialog, 'aria-label', () => t('Image viewer'));

  const toolbar = el('div', 'recorded-image-toolbar');
  const title = el('span', 'recorded-image-title', () => alt.trim() || t('Image viewer'));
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
  full.alt = alt || t('Image viewer');
  full.src = source;
  full.draggable = false;
  stage.append(full);
  viewport.append(stage);

  const render = () => {
    const width = full.naturalWidth || 1;
    const height = full.naturalHeight || 1;
    // Fit means fill the available viewport, including upscaling small uploaded
    // previews; retaining their native size made a clicked thumbnail stay tiny.
    const fit = Math.min((viewport.clientWidth - 4) / width, (viewport.clientHeight - 4) / height);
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

  if (options.sessionId && options.assetId) {
    const save = action('Save preview', 'i-export', () => void (async () => {
      save.disabled = true;
      try {
        const result = await run(window.api.saveSessionImage(options.sessionId!, options.assetId!));
        if (result === 'saved') toast(t('Image preview saved'));
        else if (result === 'unavailable') toast(t('Image preview is no longer available'));
      } finally { save.disabled = false; }
    })());
    toolbar.append(save);
  }
  if (options.originalInChatGPT && options.sessionId) {
    toolbar.append(action('Open chat for original', 'i-out', () => void run(window.api.openSessionChat(options.sessionId!))));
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
  // A second click on the enlarged picture returns to the conversation, like
  // ChatGPT's own lightbox. Right click remains available for the native image menu.
  full.addEventListener('click', event => {
    if (event.button === 0) dialog.close();
  });
  // Chromium dispatches backdrop clicks to <dialog> itself. Do not close for
  // clicks on the toolbar, the scrollable image stage or dialog's own interior.
  dialog.addEventListener('click', event => {
    if (event.target !== dialog || event.button !== 0) return;
    const bounds = dialog.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right ||
        event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
  });
  const onResize = () => render();
  window.addEventListener('resize', onResize);
  dialog.addEventListener('close', () => {
    window.removeEventListener('resize', onResize);
    dialog.remove();
  }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
  if (full.complete) {
    if (full.naturalWidth > 0) render();
    else { dialog.close(); toast(t('Image preview unavailable')); }
  } else {
    full.addEventListener('load', render, { once: true });
    full.addEventListener('error', () => {
      dialog.close();
      toast(t('Image preview unavailable'));
    }, { once: true });
  }
  close.focus();
}
