/** Toolbar of a CoS browser window: its state in, tab actions out. Main checks every action. */
import { contextBridge, ipcRenderer } from 'electron';
import type { CosBrowserToolbarState } from '../main/cos-browser/host.js';
import type { ToolbarAction } from '../shared/cos-browser-navigation.js';

contextBridge.exposeInMainWorld('cosBrowser', {
  act: (action: ToolbarAction, tabId?: number, input?: string): void => {
    if (action === 'navigate') ipcRenderer.send('cos-browser:toolbar', action, tabId, input);
    else ipcRenderer.send('cos-browser:toolbar', action, tabId);
  },
  onFocusAddress: (listener: () => void): void => {
    ipcRenderer.on('cos-browser:focus-address', () => listener());
  },
  onState: (listener: (state: CosBrowserToolbarState) => void): void => {
    ipcRenderer.on('cos-browser:state', (_event, state: CosBrowserToolbarState) => listener(state));
  }
});
