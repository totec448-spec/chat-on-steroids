import path from 'node:path';
import { promises as fs } from 'node:fs';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { defaultConfig, initConfigPath, loadConfig, saveConfig } from '../src/main/config.js';
import { listChromeProfileDirectories, openInPreferredBrowser, preferredBrowserCandidates } from '../src/main/browser.js';
import { makeTempDir, removeTempDir } from './helpers.js';

let dir: string;
beforeAll(async () => { dir = await makeTempDir('clf-browser-choice-'); initConfigPath(dir); });
afterAll(async () => { await removeTempDir(dir); });

it('uses the persisted Edge choice for cold minimized discovery without an option override', async () => {
  const config = defaultConfig();
  await saveConfig({ ...config, ui: { ...config.ui, chatBrowser: 'edge' } });
  expect((await loadConfig()).ui.chatBrowser).toBe('edge');
  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const powershell = vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false, durationMs: 1 }));
  const launch = vi.fn();
  const opened = await openInPreferredBrowser('https://chatgpt.com/?cos-model-catalog=owned', {
    platform: 'win32', env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
    backgroundStartup: true, usable: () => true, powershell, launch
  });
  expect(opened).toBe(edge);
  expect(powershell).toHaveBeenCalledWith(expect.stringContaining(`-FilePath '${edge}'`), path.win32.dirname(edge), 10_000);
  expect(powershell).toHaveBeenCalledWith(expect.stringContaining('-WindowStyle Minimized'), expect.any(String), 10_000);
  expect(launch).not.toHaveBeenCalled();
});

it('migrates missing or damaged profile settings without losing other settings', async () => {
  const old = defaultConfig();
  delete old.ui.chatBrowser;
  old.ui.autoConnect = true;
  await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify(old));
  expect((await loadConfig()).ui).toMatchObject({ chatBrowser: 'chrome', chromeProfile: null, autoConnect: true });
  await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify({ ...old, ui: { ...old.ui, chromeProfile: {} } }));
  expect((await loadConfig()).ui).toMatchObject({ chatBrowser: 'chrome', chromeProfile: null, autoConnect: true });
});

it('finds Edge installations on each platform without mixing in Chrome', () => {
  expect(preferredBrowserCandidates('win32', { LOCALAPPDATA: 'C:\\Local', ProgramFiles: 'C:\\Apps', 'ProgramFiles(x86)': 'C:\\Apps86' }, undefined, 'edge'))
    .toEqual(['C:\\Local\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Apps\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Apps86\\Microsoft\\Edge\\Application\\msedge.exe']);
  const mac = preferredBrowserCandidates('darwin', {}, '/Users/example', 'edge');
  expect(mac).toContain('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  expect(mac).toContain('/Users/example/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  expect(mac.every(candidate => candidate.includes('Microsoft Edge'))).toBe(true);
  const linux = preferredBrowserCandidates('linux', { PATH: '/custom/bin:/usr/bin' }, '/home/example', 'edge');
  expect(linux).toContain('/custom/bin/microsoft-edge');
  expect(linux).toContain('/usr/bin/microsoft-edge-stable');
  expect(linux.every(candidate => !/chrome|chromium/.test(candidate))).toBe(true);
});

it('finds Brave installations on each platform without mixing in Chrome or Edge', () => {
  expect(preferredBrowserCandidates('win32', { LOCALAPPDATA: 'C:\\Local', ProgramFiles: 'C:\\Apps', 'ProgramFiles(x86)': 'C:\\Apps86' }, undefined, 'brave'))
    .toEqual(['C:\\Local\\BraveSoftware\\Brave-Browser\\Application\\brave.exe', 'C:\\Apps\\BraveSoftware\\Brave-Browser\\Application\\brave.exe', 'C:\\Apps86\\BraveSoftware\\Brave-Browser\\Application\\brave.exe']);
  const mac = preferredBrowserCandidates('darwin', {}, '/Users/example', 'brave');
  expect(mac).toContain('/Applications/Brave Browser.app/Contents/MacOS/Brave Browser');
  expect(mac).toContain('/Users/example/Applications/Brave Browser.app/Contents/MacOS/Brave Browser');
  expect(mac.every(candidate => candidate.includes('Brave'))).toBe(true);
  const linux = preferredBrowserCandidates('linux', { PATH: '/custom/bin:/usr/bin' }, '/home/example', 'brave');
  expect(linux).toContain('/custom/bin/brave-browser');
  expect(linux).toContain('/usr/bin/brave-browser');
  expect(linux).toContain('/opt/brave.com/brave/brave-browser');
  expect(linux).toContain('/snap/bin/brave');
  expect(linux.every(candidate => !/chrome|chromium|edge/.test(candidate))).toBe(true);
});

it('launches Windows Chrome only in the explicitly selected existing profile', async () => {
  const local = path.join(dir, 'profile-launch');
  const root = path.join(local, 'Google', 'Chrome', 'User Data');
  await fs.mkdir(path.join(root, 'Default'), { recursive: true });
  await fs.mkdir(path.join(root, 'Profile 3'), { recursive: true });
  await fs.mkdir(path.join(root, 'Guest Profile'), { recursive: true });
  await fs.mkdir(path.join(root, 'Profile 10'), { recursive: true });
  await fs.writeFile(path.join(root, 'Profile 4'), '');
  expect(listChromeProfileDirectories('win32', { LOCALAPPDATA: local })).toEqual(['Default', 'Profile 3', 'Profile 10']);
  expect(listChromeProfileDirectories('linux', { LOCALAPPDATA: local })).toEqual([]);
  const config = defaultConfig();
  await saveConfig({ ...config, ui: { ...config.ui, chatBrowser: 'chrome', chromeProfile: 'Profile 3' } });
  const url = 'https://chatgpt.com/';
  const launch = vi.fn(async (_command: string, _args: readonly string[], _cwd: string) => ({ pid: 1 }));
  const env = { LOCALAPPDATA: local };
  await openInPreferredBrowser(url, { platform: 'win32', env, usable: () => true, launch, chromeProfile: 'Profile 3' });
  expect(launch.mock.calls).toEqual([[expect.any(String), [
    '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
    '--profile-directory=Profile 3', url
  ], expect.any(String)]]);
  const powershell = vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false, durationMs: 1 }));
  await openInPreferredBrowser(url, { platform: 'win32', env, usable: () => true, launch, powershell, backgroundStartup: true, chromeProfile: 'Profile 3' });
  expect(powershell).toHaveBeenCalledWith(expect.stringContaining('"--profile-directory=Profile 3"'), expect.any(String), 10_000);
  await fs.rmdir(path.join(root, 'Profile 3'));
  launch.mockClear();
  await expect(openInPreferredBrowser(url, { platform: 'win32', env, usable: () => true, launch, chromeProfile: 'Profile 3' }))
    .rejects.toThrow(/profile.*no longer exists/i);
  expect(launch).not.toHaveBeenCalled();
});

it('omits the profile flag for the Chrome default and other browser families', async () => {
  const config = defaultConfig();
  const url = 'https://chatgpt.com/';
  const launch = vi.fn(async (_command: string, _args: readonly string[], _cwd: string) => ({ pid: 1 }));
  const env = { LOCALAPPDATA: dir };
  await saveConfig({ ...config, ui: { ...config.ui, chatBrowser: 'chrome', chromeProfile: null } });
  await openInPreferredBrowser(url, { platform: 'win32', env, usable: () => true, launch });
  expect(launch.mock.calls[0]).toEqual([expect.any(String), [
    '--disable-renderer-backgrounding', '--disable-background-timer-throttling', url
  ], expect.any(String)]);
  await saveConfig({ ...config, ui: { ...config.ui, chatBrowser: 'edge', chromeProfile: 'Profile 3' } });
  await openInPreferredBrowser(url, { platform: 'win32', env, usable: () => true, launch });
  expect(launch.mock.calls[1]).toEqual([expect.stringContaining('msedge.exe'), [
    '--disable-renderer-backgrounding', '--disable-background-timer-throttling', url
  ], expect.any(String)]);
});

it('does not retarget an ordinary manual browser open to the saved cold-start profile', async () => {
  const local = path.join(dir, 'manual-launch');
  await fs.mkdir(path.join(local, 'Google', 'Chrome', 'User Data', 'Profile 3'), { recursive: true });
  const config = defaultConfig();
  await saveConfig({ ...config, ui: { ...config.ui, chatBrowser: 'chrome', chromeProfile: 'Profile 3' } });
  const launch = vi.fn(async (_command: string, _args: readonly string[], _cwd: string) => ({ pid: 1 }));
  const url = 'https://chatgpt.com/auth/logout';
  await openInPreferredBrowser(url, { platform: 'win32', env: { LOCALAPPDATA: local }, usable: () => true, launch, reveal: true });
  expect(launch.mock.calls[0]?.[1]).toEqual([
    '--disable-renderer-backgrounding', '--disable-background-timer-throttling', url
  ]);
});
