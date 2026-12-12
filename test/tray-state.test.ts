import { expect, it } from 'vitest';
import { trayPresentationChanges, type TrayPresentation } from '../src/main/tray-state.js';

const disconnected: TrayPresentation = {
  running: false,
  tooltip: 'Chat On Steroids — Not connected',
  menuKey: '["Not connected","Open",null,"Connect","Quit"]'
};

it('publishes the initial native tray presentation once', () => {
  expect(trayPresentationChanges(null, disconnected)).toEqual({ image: true, tooltip: true, menu: true });
});

it('does not repeat native tray mutations for an unchanged health report', () => {
  expect(trayPresentationChanges(disconnected, { ...disconnected })).toEqual({ image: false, tooltip: false, menu: false });
});

it('updates only the menu and tooltip when the connection label changes but the icon does not', () => {
  const offline: TrayPresentation = {
    running: true,
    tooltip: 'Chat On Steroids — No internet',
    menuKey: '["No internet","Open",null,"Disconnect","Quit"]'
  };
  const connected: TrayPresentation = {
    running: true,
    tooltip: 'Chat On Steroids — Connected',
    menuKey: '["Connected","Open",null,"Disconnect","Quit"]'
  };
  expect(trayPresentationChanges(offline, connected)).toEqual({ image: false, tooltip: true, menu: true });
});

it('updates the menu when the built-in browser visibility changes', () => {
  const visible = { ...disconnected, menuKey: '["Not connected","Open","Hide browser","Connect","Quit"]' };
  expect(trayPresentationChanges(disconnected, visible)).toEqual({ image: false, tooltip: false, menu: true });
});

it('updates the icon when the tunnel changes between disconnected and connected', () => {
  const connected: TrayPresentation = {
    running: true,
    tooltip: 'Chat On Steroids — Connected',
    menuKey: '["Connected","Open",null,"Disconnect","Quit"]'
  };
  expect(trayPresentationChanges(disconnected, connected)).toEqual({ image: true, tooltip: true, menu: true });
});
