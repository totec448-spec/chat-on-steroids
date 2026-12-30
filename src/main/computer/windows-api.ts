/** Windows Window2 interface over the existing native capture/input owner. */
import { z } from 'zod';
import { WINDOWS_COMPUTER_METHODS } from '../../shared/windows-computer.js';
import { act, actAndObserve, afterInputFailure, ComputerError, getWindowState, listDesktopApps, listWindows, type Action, type Screenshot, type UiActionName, type WindowInfo, type WindowsStateWait, type WindowsWaitStats } from './index.js';

const windowSchema = z.object({ app: z.string().min(1), id: z.number().int().positive(), title: z.string().optional() });
const point = { x: z.number().finite(), y: z.number().finite() };
const wheelDelta = z.number().finite().min(-1_200_000).max(1_200_000);
const screenshotId = z.string().min(1).optional();
const timeout_ms = z.number().int().min(0).max(10_000).optional();
const waitSchema = z.object({
  until: z.enum(['foreground', 'ui_appears', 'ui_disappears']),
  query: z.string().trim().min(1).max(256).optional(),
  role: z.string().max(100).optional(),
  timeout_ms
}).strict().refine(wait => wait.until === 'foreground'
  ? wait.query === undefined && wait.role === undefined
  : wait.query !== undefined, 'UI waits require query; foreground accepts neither query nor role.');
const textOptions = { query: z.string().max(256).optional(), role: z.string().max(100).optional(), max_elements: z.number().int().min(1).max(100).optional() };
const observeSchema = z.object({ ...textOptions, wait: waitSchema.optional() }).strict();
type Observe = z.infer<typeof observeSchema>;
const observe = observeSchema.optional();
type WaitGuard = { check: () => void; reportWait?: (stats: WindowsWaitStats) => void; validateResult: (value: WindowsWindowState, publish: () => void) => void };
export const WINDOWS_API_SCHEMAS = {
  list_windows: z.object({}),
  get_window: z.object({ id: z.number().int().positive(), app: z.string().min(1).optional() }),
  list_apps: z.object({}),
  launch_app: z.object({ app: z.string().min(1).max(32768) }),
  get_window_state: z.object({ window: windowSchema, include_screenshot: z.boolean().optional(), include_text: z.boolean().optional(), ...textOptions, wait: waitSchema.optional() }).refine(a => !a.wait || (a.include_screenshot !== true && a.include_text !== false), 'wait requires text-only observation'),
  click: z.object({ window: windowSchema, click_count: z.number().int().min(1).max(3).optional(), element_index: z.number().int().nonnegative().optional(), mouse_button: z.enum(['left', 'right', 'middle', 'l', 'r', 'm']).optional(), screenshotId, x: point.x.optional(), y: point.y.optional(), observe }),
  press_key: z.object({ window: windowSchema, key: z.string().min(1).max(200), observe }),
  type_text: z.object({ window: windowSchema, text: z.string().max(100000), observe }),
  scroll: z.object({ window: windowSchema, screenshotId, ...point, scrollX: wheelDelta, scrollY: wheelDelta, observe }),
  set_value: z.object({ window: windowSchema, element_index: z.number().int().nonnegative(), value: z.string().max(100000), observe }),
  drag: z.object({ window: windowSchema, from_x: point.x, from_y: point.y, to_x: point.x, to_y: point.y, screenshotId, observe }),
  perform_secondary_action: z.object({ window: windowSchema, element_index: z.number().int().nonnegative(), action: z.string().min(1).max(100), observe }),
  activate_window: z.object({ window: windowSchema, observe })
} as const;
export const WINDOWS_API_METHODS = WINDOWS_COMPUTER_METHODS;
export type WindowsWindow = z.infer<typeof windowSchema> & { state?: WindowInfo['state'] };
export interface WindowsWindowState {
  window: WindowsWindow;
  focused: boolean | null;
  accessibility: null | { tree: string; truncated: boolean | null; document_text?: string; focused_element?: string; selected_elements?: string[]; selected_text?: string };
  accessibility_error?: { code: string; message: string };
  screenshot_error?: { code: string; message: string };
  screenshots: Array<{ id: string; url: string; width: number; height: number; originX: number; originY: number; zIndex: number }>;
  verification?: Awaited<ReturnType<typeof getWindowState>>['verification'];
}
export interface WindowsObservedInput {
  completed_count: number;
  completed_routes: Awaited<ReturnType<typeof act>>['routes'];
  observation: WindowsWindowState;
}
export type ObserveGuard = {
  check: () => void;
  actionsDone: () => void;
  reportWait?: (stats: WindowsWaitStats) => void;
  validateResult: (value: WindowsObservedInput, publish: () => void) => void;
};
export interface WindowsComputerBackend {
  act: typeof act;
  actAndObserve: typeof actAndObserve;
  getWindowState: typeof getWindowState;
  listDesktopApps: typeof listDesktopApps;
  listWindows: typeof listWindows;
}
const labels: Record<UiActionName, string> = { invoke: 'Invoke', toggle: 'Toggle', select: 'Select', expand: 'Expand', collapse: 'Collapse', focus: 'Raise', scroll_up: 'Scroll Up', scroll_down: 'Scroll Down', scroll_left: 'Scroll Left', scroll_right: 'Scroll Right', scroll_into_view: 'Scroll Into View' };
type Frame = Pick<Screenshot, 'frameId' | 'width' | 'height' | 'windowId'> & { app: string };
type State = { app: string; frames: Map<string, Frame>; primary?: string; refs: Array<{ ref: string; actions: UiActionName[] }> };
function publicWindow(value: WindowInfo): WindowsWindow {
  const app = value.app || value.appUserModelId || value.processPath;
  if (!app) throw new ComputerError('WINDOW_IDENTITY_UNAVAILABLE: observe a window with an exact native app identity.');
  return { app, id: value.id, title: value.title, ...(value.state ? { state: value.state } : {}) };
}
function targetableWindows(values: WindowInfo[]): WindowsWindow[] {
  return values.filter(value => value.app || value.appUserModelId || value.processPath).map(publicWindow);
}

/** The same chord tokens feed both the browser policy and native keyboard layout resolver. */
export function parseWindowsKeyChord(key: string): string[] {
  const keys = key.trim().split('+').map(part => part.trim());
  // A final literal plus is written + or Control_L++; empty interior keys remain invalid.
  if (keys.length >= 2 && keys.at(-1) === '' && keys.at(-2) === '') keys.splice(-2, 2, '+');
  if (keys.length > 6 || keys.some(part => !part || part.length > 20)) {
    throw new ComputerError('INVALID_KEY: use up to six key names; write the plus key as plus or Control_L++.');
  }
  return keys;
}

/** Create once per caller principal. Cached state contains no image bytes or UI text. */
export function createWindowsComputerApi(backend: WindowsComputerBackend = { act, actAndObserve, getWindowState, listDesktopApps, listWindows }) {
  // Pending observations occupy the same bounded map. Replacing an entry fences late results.
  const states = new Map<number, { state?: State }>();
  const parse = <K extends keyof typeof WINDOWS_API_SCHEMAS>(method: K, input: unknown): z.infer<(typeof WINDOWS_API_SCHEMAS)[K]> => WINDOWS_API_SCHEMAS[method].parse(input ?? {}) as z.infer<(typeof WINDOWS_API_SCHEMAS)[K]>;
  async function current(window: WindowsWindow): Promise<void> {
    const found = publicWindow((await backend.getWindowState({ window: window.id, includeScreenshot: false, includeUi: false, includeRelated: false })).window);
    if (found.app !== window.app) throw new ComputerError('STALE_WINDOW: app identity changed; get the window again.');
  }
  function stateFor(window: WindowsWindow): State {
    const state = states.get(window.id)?.state;
    if (!state || state.app !== window.app) throw new ComputerError('STALE_WINDOW_STATE: call get_window_state before using indexes or coordinates.');
    return state;
  }
  function element(window: WindowsWindow, index: number) {
    const ref = stateFor(window).refs[index];
    if (!ref) throw new ComputerError('ELEMENT_NOT_FOUND: index is absent from the latest window state.');
    return ref;
  }
  function coordinate(window: WindowsWindow, id: string | undefined, x: number, y: number) {
    const state = stateFor(window);
    const frame = state.frames.get(id ?? state.primary ?? '');
    if (!frame || frame.windowId === null) throw new ComputerError('STALE_SCREENSHOT: screenshotId is absent from the latest window state.');
    // Point at the pixels actually returned. The native frame owner already maps
    // capture pixels to screen pixels, including resizing, DPI and popup origin.
    x = Math.round(x); y = Math.round(y);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= frame.width || y >= frame.height) {
      throw new ComputerError('COORDINATE_OUT_OF_BOUNDS: use coordinates inside the selected screenshot region.');
    }
    const opts = { frameId: frame.frameId, window: frame.windowId, app: frame.app, ...(frame.windowId === window.id ? {} : { ownerWindow: window.id, ownerApp: window.app }) };
    return { x, y, opts };
  }
  function beginObservation(window: WindowsWindow) {
    const pending: { state?: State } = {};
    states.delete(window.id); states.set(window.id, pending);
    while (states.size > 32) states.delete(states.keys().next().value!);
    return pending;
  }
  async function mutate(window: WindowsWindow | undefined, action: Action, opts?: Parameters<typeof act>[1],
    observe?: Observe, guard?: ObserveGuard): Promise<WindowsObservedInput | void> {
    const expected = window ? states.get(window.id) : undefined;
    if (observe && window) {
      let pending: ReturnType<typeof beginObservation> | undefined;
      const check = () => {
        guard?.check();
        if (states.get(window.id) !== (pending ?? expected)) {
          throw new ComputerError('STALE_WINDOW_STATE: observation was superseded.');
        }
      };
      const { result, observation } = await backend.actAndObserve(action, opts ?? { window: window.id, app: window.app },
        { window: window.id, expectedApp: window.app, includeScreenshot: false, includeUi: true, includeRelated: false,
          maxElements: observe.max_elements ?? 100, query: observe.query, role: observe.role,
          wait: observe.wait as WindowsStateWait | undefined, check, reportWait: guard?.reportWait, deferRefs: true },
        () => {
          check();
          if (!pending) {
            states.clear();
            pending = beginObservation(window);
          }
        }, guard?.actionsDone);
      try {
        check();
        if (!pending) throw new ComputerError('STALE_WINDOW_STATE: input observation was not admitted.');
        if (observation.window.id !== window.id) throw new ComputerError('STALE_WINDOW: observation window identity changed.');
        const { state, value } = renderObservation(window, observation, true);
        const response: WindowsObservedInput = { completed_count: result.completedCount, completed_routes: result.routes, observation: value };
        const publish = () => { check(); observation.publishRefs?.(); pending!.state = state; };
        if (guard) { guard.validateResult(response, publish); check(); }
        else publish();
        return response;
      } catch (error) { throw afterInputFailure(error, result, !!observe.wait); }
    }
    if (window) await current(window);
    if (window && states.get(window.id) !== expected) throw new ComputerError('STALE_WINDOW_STATE: observation changed before input.');
    // A submitted input consumes observation authority even if the native operation fails.
    states.clear();
    await backend.act([action], opts ?? (window ? { window: window.id, app: window.app } : {}));
  }
  function renderObservation(requested: WindowsWindow, result: Awaited<ReturnType<typeof getWindowState>>, includeUi: boolean) {
    const window = publicWindow(result.window);
    if (window.app !== requested.app) throw new ComputerError('STALE_WINDOW: app identity changed.');
    const state: State = { app: window.app, frames: new Map(), refs: result.elements.map(e => ({ ref: e.ref, actions: [...(e.actions ?? [])] })) };
    const screenshots: WindowsWindowState['screenshots'] = [];
    // EnumWindows supplies related windows from highest to lowest z-order.
    const shots = [result.screenshot, ...(result.related ?? []).map(r => r.screenshot).reverse()];
    for (const shot of shots) {
      if (!shot) continue;
      const id = `frame-${shot.frameId}`;
      const frameWindow = shot === result.screenshot ? result.window : result.related?.find(r => r.screenshot === shot)?.window;
      if (!frameWindow) throw new ComputerError('WINDOW_IDENTITY_UNAVAILABLE: screenshot has no window owner.');
      state.frames.set(id, { frameId: shot.frameId, width: shot.width, height: shot.height, windowId: shot.windowId, app: publicWindow(frameWindow).app });
      if (shot === result.screenshot) state.primary = id;
      screenshots.push({ id, url: `data:image/png;base64,${shot.data}`, width: shot.width, height: shot.height, originX: shot.region.x, originY: shot.region.y, zIndex: screenshots.length });
    }
    const lines = result.elements.map((e, i) => `${'\t'.repeat(Math.min(30, e.depth ?? 0))}${i}: ${e.role} ${JSON.stringify(e.name)}${e.actions?.length ? ` [${e.actions.map(a => labels[a]).join(', ')}]` : ''}${e.offscreen ? ' [offscreen]' : ''}${e.enabled === false ? ' [disabled]' : ''}${e.bounds.width <= 0 || e.bounds.height <= 0 ? ' [no pixel bounds]' : ''}`);
    const focusedIndex = result.elements.findIndex(e => e.ref === result.accessibility?.focusedElement || e.focused);
    const selected = lines.filter((_line, i) => result.elements[i]?.selected);
    const accessibility = !includeUi || result.uiUnavailable ? null : {
      truncated: result.uiTruncated ?? null,
      tree: lines.join('\n'),
      ...(result.accessibility?.documentText === undefined ? {} : { document_text: result.accessibility.documentText }),
      ...(focusedIndex < 0 ? {} : { focused_element: lines[focusedIndex] }),
      ...(selected.length ? { selected_elements: selected } : {}),
      ...(result.accessibility?.selectedText === undefined ? {} : { selected_text: result.accessibility.selectedText })
    };
    // Preserve native evidence instead of hiding failed focus/text behind a
    // successful screenshot. Put pointing metadata before the longer UI tree.
    const value: WindowsWindowState = {
      window,
      focused: result.screenshot?.focused ?? (result.window.state ? result.window.state === 'foreground' : null),
      screenshots,
      ...(result.screenshotUnavailable ? { screenshot_error: result.screenshotUnavailable } : {}),
      ...(includeUi && result.uiUnavailable ? { accessibility_error: result.uiUnavailable } : {}),
      accessibility,
      ...(result.verification ? { verification: result.verification } : {})
    };
    return { state, value };
  }
  return {
    target: 'windows' as const,
    invalidateObservations() { states.clear(); },
    pinObservation(window: WindowsWindow): () => void {
      const pending = states.get(window.id);
      const state = stateFor(window);
      return () => {
        if (states.get(window.id) !== pending || pending?.state !== state) {
          throw new ComputerError('STALE_WINDOW_STATE: observation changed before input.');
        }
      };
    },
    async list_windows(input: unknown = {}): Promise<WindowsWindow[]> {
      parse('list_windows', input);
      return targetableWindows((await backend.listWindows()).windows);
    },
    async get_window(input: unknown): Promise<WindowsWindow> {
      const args = parse('get_window', input);
      const found = publicWindow((await backend.getWindowState({ window: args.id, includeScreenshot: false, includeUi: false, includeRelated: false })).window);
      if (args.app !== undefined && args.app !== found.app) throw new ComputerError('WINDOW_NOT_FOUND: app does not own this window.');
      return found;
    },
    async list_apps(input: unknown = {}) {
      parse('list_apps', input);
      const result = await backend.listDesktopApps({ limit: 4096 });
      if (result.truncated) throw new ComputerError('APP_LIST_TRUNCATED: native app catalog exceeded its bounded result.');
      return result.apps.map(app => ({ id: app.id, displayName: app.displayName, isRunning: app.isRunning ?? (app.windows?.length ?? 0) > 0, windows: targetableWindows(app.windows ?? []) }));
    },
    async launch_app(input: unknown): Promise<void> {
      const args = parse('launch_app', input); await mutate(undefined, { type: 'launch_app', app: args.app });
    },
    async get_window_state(input: unknown, guard?: WaitGuard): Promise<WindowsWindowState> {
      const args = parse('get_window_state', input);
      const includeScreenshot = !args.wait && args.include_screenshot !== false;
      const hasTextOptions = args.query !== undefined || args.role !== undefined || args.max_elements !== undefined;
      const includeUi = args.include_text ?? (!!args.wait || hasTextOptions);
      if (hasTextOptions && !includeUi) throw new ComputerError('INVALID_ARGUMENT: query, role and max_elements need include_text:true, or omit include_text.');
      if (!includeScreenshot && !includeUi) throw new ComputerError('At least one of include_screenshot or include_text must be true.');
      const pending = beginObservation(args.window);
      const checkWait = () => {
        guard?.check();
        if (states.get(args.window.id) !== pending) throw new ComputerError('STALE_WINDOW_STATE: observation was superseded.');
      };
      const result = await backend.getWindowState({ window: args.window.id, includeScreenshot, includeUi, includeRelated: includeScreenshot, maxElements: args.max_elements ?? 100,
        ...(args.query === undefined ? {} : { query: args.query }), ...(args.role === undefined ? {} : { role: args.role }),
        ...(args.wait ? { wait: args.wait as WindowsStateWait, expectedApp: args.window.app, check: checkWait, reportWait: guard?.reportWait, deferRefs: true } : {}) });
      if (args.wait) checkWait();
      if (states.get(args.window.id) !== pending) throw new ComputerError('STALE_WINDOW_STATE: observation was superseded.');
      const { state, value } = renderObservation(args.window, result, includeUi);
      if (args.wait) {
        const publish = () => { checkWait(); result.publishRefs?.(); pending.state = state; };
        if (guard) { guard.validateResult(value, publish); checkWait(); }
        else publish();
      } else pending.state = state;
      return value;
    },
    async click(input: unknown, guard?: ObserveGuard): Promise<WindowsObservedInput | void> {
      const a = parse('click', input);
      const button = ({ l: 'left', r: 'right', m: 'middle' } as Record<string, string>)[a.mouse_button ?? 'left'] ?? a.mouse_button ?? 'left';
      if (a.element_index !== undefined) {
        if (a.x !== undefined || a.y !== undefined || a.screenshotId !== undefined) throw new ComputerError('Choose element_index or screenshot coordinates.');
        return mutate(a.window, { type: 'click_ref', ref: element(a.window, a.element_index).ref, button, count: a.click_count ?? 1 }, undefined, a.observe, guard);
      } else {
        if (a.x === undefined || a.y === undefined) throw new ComputerError('Coordinate click requires x and y.');
        const p = coordinate(a.window, a.screenshotId, a.x, a.y);
        return mutate(a.window, { type: 'click', x: p.x, y: p.y, button, count: a.click_count ?? 1 }, p.opts, a.observe, guard);
      }
    },
    async press_key(input: unknown, guard?: ObserveGuard): Promise<WindowsObservedInput | void> {
      const a = parse('press_key', input); const keys = parseWindowsKeyChord(a.key);
      return mutate(a.window, { type: 'keypress', keys }, undefined, a.observe, guard);
    },
    async type_text(input: unknown, guard?: ObserveGuard): Promise<WindowsObservedInput | void> {
      const a = parse('type_text', input); return mutate(a.window, { type: /[\r\n]/.test(a.text) ? 'paste' : 'type', text: a.text }, undefined, a.observe, guard);
    },
    async scroll(input: unknown, guard?: ObserveGuard): Promise<WindowsObservedInput | void> {
      const a = parse('scroll', input); const p = coordinate(a.window, a.screenshotId, a.x, a.y);
      return mutate(a.window, { type: 'scroll', x: p.x, y: p.y, scroll_x: Math.round(a.scrollX), scroll_y: Math.round(a.scrollY), scrollUnit: 'wheel' }, p.opts, a.observe, guard);
    },
    async set_value(input: unknown, guard?: ObserveGuard): Promise<WindowsObservedInput | void> {
      const a = parse('set_value', input); return mutate(a.window, { type: 'set_value', ref: element(a.window, a.element_index).ref, text: a.value }, undefined, a.observe, guard);
    },
    async drag(input: unknown, guard?: ObserveGuard): Promise<WindowsObservedInput | void> {
      const a = parse('drag', input); const from = coordinate(a.window, a.screenshotId, a.from_x, a.from_y); const to = coordinate(a.window, a.screenshotId, a.to_x, a.to_y);
      return mutate(a.window, { type: 'drag', path: [{ x: from.x, y: from.y }, { x: to.x, y: to.y }] }, from.opts, a.observe, guard);
    },
    async perform_secondary_action(input: unknown, guard?: ObserveGuard): Promise<WindowsObservedInput | void> {
      const a = parse('perform_secondary_action', input); const ref = element(a.window, a.element_index);
      const action = ref.actions.find(key => labels[key].toLowerCase() === a.action.trim().toLowerCase());
      if (!action) throw new ComputerError('ACTION_UNAVAILABLE: choose an action label from the latest element.');
      return mutate(a.window, { type: 'ui_action', ref: ref.ref, action }, undefined, a.observe, guard);
    },
    async activate_window(input: unknown, guard?: ObserveGuard): Promise<WindowsObservedInput | void> {
      const a = parse('activate_window', input); return mutate(a.window, { type: 'focus', window: a.window.id }, undefined, a.observe, guard);
    }
  };
}
export type WindowsComputerApi = ReturnType<typeof createWindowsComputerApi>;
