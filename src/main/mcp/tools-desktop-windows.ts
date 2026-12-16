/** Codex Window2 vocabulary backed by this app's existing native Desktop owner. */
import { z } from 'zod';
import { askBeforeDesktopStep, desktopStepEnded } from '../desktop-ask-window.js';
import { windowsStep } from '../desktop-ask.js';
import { act, getWindowState, ComputerError, type ActionRoute } from '../computer/index.js';
import { createWindowsComputerApi, parseWindowsKeyChord, WINDOWS_API_METHODS, WINDOWS_API_SCHEMAS, type WindowsComputerApi, type WindowsOperationGuard } from '../computer/windows-api.js';
import { browserTabChord, isBrowserProcess } from '../computer/browser-chords.js';
import { currentCall, noteCount } from './call-context.js';
import { getConfig, effectiveCapabilities } from '../config.js';
import { requestCorrelation } from '../session/correlation.js';
import { fail, type SurfaceRegistrar, type ToolContent, type ToolResult } from './kernel.js';
import { WINDOWS_COMPUTER_READ_METHODS, WINDOWS_COMPUTER_STATE_INPUT_METHODS } from '../../shared/windows-computer.js';
import { toolDeclaration } from './tool-declarations.js';

const READ_METHODS = new Set<string>(WINDOWS_COMPUTER_READ_METHODS);
const STATE_INPUT_METHODS = new Set<string>(WINDOWS_COMPUTER_STATE_INPUT_METHODS);
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024 - 64 * 1024;
// Only disposable observation indexes/geometry live here; the native frame/ref owner still
// validates generation, identity and current geometry. Explicitly allowed unattributed
// calls keep a request-scoped context; they never borrow another unresolved request's or an
// identified chat's observations. Late exact proof aliases that context to the durable session.
// No images or userData are persisted.
const contexts = new Map<string, WindowsComputerApi>();
const MAX_CONTEXTS = 32;

function apiForCaller(method: string): WindowsComputerApi {
  const call = currentCall();
  const caller = call?.caller;
  const allowUnattributed = call?.allowUnattributed ?? getConfig().multiAgent.allowUnattributedCalls;
  const principals: string[] = [];
  if (caller?.sessionId) principals.push(`session:${caller.sessionId}`);
  else if (caller?.conversationId) principals.push(`chat:${caller.conversationId}`);
  if (allowUnattributed && caller?.requestId) principals.push(`request:${caller.requestId}`);
  if (allowUnattributed && principals.length === 0) principals.push('unattributed');
  if (!principals.length) {
    contexts.delete('unattributed');
    if (STATE_INPUT_METHODS.has(method)) {
      throw new ComputerError('CALLER_IDENTITY_REQUIRED: indexed and coordinate input requires exact companion identity or Allow unattributed calls enabled in app settings; no input ran.');
    }
    // Unattributed reads/simple exact-window operations remain useful, but never publish
    // an implicit latest-observation authority that another anonymous call could consume.
    return createWindowsComputerApi();
  }
  let api: WindowsComputerApi | undefined;
  for (const principal of principals) {
    api = contexts.get(principal);
    if (api) break;
  }
  // Exact proof may land after the observation call returned. A later turn from that durable
  // session can still adopt the request-scoped observation by consulting the correlation map.
  if (!api && caller?.sessionId) {
    for (const [principal, candidate] of [...contexts.entries()].reverse()) {
      if (!principal.startsWith('request:')) continue;
      if (requestCorrelation(principal.slice('request:'.length))?.sessionId !== caller.sessionId) continue;
      api = candidate;
      break;
    }
  }
  if (!api) api = createWindowsComputerApi();
  for (const principal of principals) {
    contexts.delete(principal);
    contexts.set(principal, api);
  }
  while (contexts.size > MAX_CONTEXTS) contexts.delete(contexts.keys().next().value!);
  return api;
}

const DESCRIPTIONS: Record<string, string> = {
  list_windows: 'List Windows app/window objects with current state (foreground, open or minimized). Choose one returned window before input. A minimized window needs text-only inspection or activation before a screenshot.',
  get_window: 'Resolve a returned window by id and optional app identity.',
  list_apps: 'List installed and running Windows apps with their exact owned windows.',
  launch_app: 'Launch an observed app id or explicit .exe path/name, without command arguments. Observe its window afterward.',
  get_window_state: 'Observe without activation. Image default; include_screenshot:false skips pixels. Text query matches name or AutomationId. Text-only wait: query required for UI conditions.',
  click: 'Click screenshot x/y or element_index.',
  press_key: 'Press a keysym-style key or chord (Control_L+s) in the exact window. The plus key accepts plus, + or Control_L++. Automatically activates its target.',
  type_text: 'Type literal text in the exact window. Multiline text uses clipboard paste and the existing clipboard-write permission.',
  scroll: 'Scroll wheel deltas at screenshot x/y; positive Y scrolls down.',
  set_value: 'Replace the value of an indexed editable control from the latest accessibility state.',
  drag: 'Drag between two screenshot coordinates, then release.',
  perform_secondary_action: 'Perform an advertised accessibility action on an element_index; action labels are case-insensitive.',
  activate_window: 'Activate an exact returned window. Input methods already activate their target automatically. This consumes prior observation indexes and coordinates; get_window_state again before using them.'
};

function desktopResult(method: string, value: unknown): ToolResult {
  const content: ToolContent[] = [];
  let metadata = value;
  if (method === 'get_window_state' && value && typeof value === 'object' && 'screenshots' in value) {
    const state = value as { screenshots: Array<{ url: string; [key: string]: unknown }> };
    metadata = { ...state, screenshots: state.screenshots.map(({ url: _url, ...shot }) => shot) };
    for (const shot of state.screenshots) {
      const match = /^data:image\/png;base64,([A-Za-z0-9+/]*={0,2})$/.exec(shot.url);
      if (!match) throw new ComputerError('IMAGE_INVALID: native screenshot was not a PNG data URL.');
      content.push({ type: 'image', mimeType: 'image/png', data: match[1]! });
    }
  }
  // Pixels have one transport owner: native MCP image blocks. Returning the same
  // data URLs in value made text(state) overflow code mode's text budget and
  // discarded an otherwise successful observation, including its emitted images.
  const normalized = metadata ?? null;
  content.unshift({ type: 'text', text: metadata === undefined ? `${method}: input accepted; observe to verify the result.` : JSON.stringify(metadata) });
  const result: ToolResult = { content, structuredContent: { value: normalized } };
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_RESPONSE_BYTES) {
    throw new ComputerError('DESKTOP_RESULT_TOO_LARGE: this observation exceeds the combined image/metadata limit. Reobserve without text or screenshot.');
  }
  return result;
}

async function refuseBrowserChord(key: string, window: { id: number }, check: () => void, canRead: () => boolean): Promise<string | null> {
  const chord = browserTabChord(parseWindowsKeyChord(key));
  if (!chord) return null;
  // Popup HWNDs may be absent from the ordinary top-level window list.
  check();
  const target = await getWindowState({ window: window.id, includeScreenshot: false, includeUi: false, check }).finally(check).then(state => state.window);
  if (!isBrowserProcess(target.process)) return null;
  return `BROWSER_TAB_CHORD: ${chord} manages browser tabs/windows or history${canRead() ? ` in ${JSON.stringify(target.title)} (${target.process})` : ''}. No keys were sent.${getConfig().mcp.browserToolsEnabled === false ? ' CoS browser MCP tools are disabled; use a separately authorized browser integration if available.' : ' Use browser_tabs list to choose an exact tab; browser_snapshot reads it directly. Use browser_tabs new for a requested test page, or attach then browser_navigate for an existing eligible tab. These operations run in the background without changing the user\'s selected tab.'}`;
}

/** Describe a usable next observation without dispatching another action. */
function nativeFailure(error: unknown): ToolResult | null {
  if (!(error instanceof ComputerError)) return null;
  // Partial completion wraps the native code. Keep the original message and exact
  // completed-action evidence; zero completed actions does not prove zero effects.
  const code = /^(?:PARTIAL_BATCH:[^\r\n]*?\. )?([A-Z][A-Z0-9_]*):/.exec(error.message)?.[1] ?? (error.inputStatus ? 'DESKTOP_ACTION_FAILED' : undefined);
  if (!code) return null;
  let recovery: string;
  switch (code) {
    case 'CAPTURE_FAILED':
      recovery = 'Use get_window_state({window,include_screenshot:false,include_text:true}) for accessible controls. Inspect list_windows for the current state. A minimized target can be restored with activate_window when needed for the task, then observed again. Repeating the same capture cannot restore it.';
      break;
    case 'WINDOW_NOT_FOUND':
    case 'STALE_WINDOW':
    case 'WINDOW_APP_MISMATCH':
    case 'RELATED_WINDOW_GONE':
      recovery = 'Call list_windows and select the current returned app/window identity. A closed window or dialog needs a new target; do not reuse its old id.';
      break;
    case 'FOCUS_FAILED':
      recovery = 'Call list_windows to inspect the foreground and get_window_state on the target and its owned dialogs. Resolve the relevant dialog or window state before another action.';
      break;
    case 'STALE_FRAME':
    case 'STALE_SCREENSHOT':
    case 'STALE_WINDOW_STATE':
    case 'STALE_REF':
    case 'STALE_UI_REF':
    case 'STALE_UI_SNAPSHOT':
    case 'UNKNOWN_UI_REF':
      recovery = 'Call get_window_state on the current target and inspect the result. Choose fresh screenshot coordinates or indexes from include_text:true; the previous observation no longer authorizes input.';
      break;
    case 'ELEMENT_NOT_FOUND':
      recovery = 'Use get_window_state with include_text:true and query (control name or automation id) or role to locate the control beyond a truncated tree. Use an index from that new result.';
      break;
    case 'UIA_FAILED':
      recovery = 'Use get_window_state({window,include_text:false}) to inspect the target pixels. An unavailable accessibility provider does not imply screenshots or other tools are disabled.';
      break;
    case 'VERIFY_TIMEOUT':
    case 'VERIFY_INDETERMINATE':
    case 'VERIFY_CANCELLED':
    case 'POSTCONDITION_FAILED':
    case 'CAPTURE_AFTER_FAILED':
    case 'TOOL_DISABLED':
      recovery = 'Observe the current window again when permitted. A failed or cancelled observation does not undo input.';
      break;
    default:
      if (!error.inputStatus) return null;
      recovery = 'Inspect the current window before deciding whether another action is needed.';
  }
  const detail = { code, message: error.message, recovery, completed_count: error.completedCount ?? null,
    failed_index: error.failedIndex ?? null, completed_routes: error.completedRoutes ?? null,
    ...(error.inputStatus ? { input_status: error.inputStatus } : {}), ...(error.causeCode ? { cause_code: error.causeCode } : {}) };
  const evidence = error.inputStatus ? `\ninput_status=${error.inputStatus}; completed_count=${detail.completed_count}; completed_routes=${JSON.stringify(detail.completed_routes)}.` : '';
  return { ...fail(`${error.message}${evidence}\nNext step: ${recovery}\nDo not repeat completed input. Inspect the current result before deciding which action is still needed.`),
    structuredContent: { error: detail } };
}

export function registerWindowsDesktopTools(reg: SurfaceRegistrar): void {
  for (const method of WINDOWS_API_METHODS) {
    const read = READ_METHODS.has(method);
    const capability = read ? 'screen' : 'control';
    if (!reg.exposedCaps[capability]) continue;
    reg.register(method, toolDeclaration(method, () => ({
      description: DESCRIPTIONS[method]! + (!read && method !== 'launch_app'
        ? ' observe:{query?,role?,max_elements?,wait?} text; wait: get_window_state.' : ''),
      inputSchema: WINDOWS_API_SCHEMAS[method],
      annotations: { readOnlyHint: read, destructiveHint: !read, idempotentHint: read, openWorldHint: true }
    }), 'windows'), input => reg.guarded(capability, method, async () => {
      const observedInput = !read && 'observe' in input && input.observe !== undefined;
      const step = read ? null : windowsStep(method, input as Record<string, unknown>);
      let stepEnded = false;
      let prepared: ToolResult | undefined;
      let publish: (() => void) | undefined;
      const canRead = () => reg.caps.screen && effectiveCapabilities(getConfig()).screen;
      const checkCancelled = () => {
        if (currentCall()?.signal?.aborted) throw new ComputerError('VERIFY_CANCELLED: the observation request was cancelled.');
      };
      const check = () => {
        checkCancelled();
        const live = effectiveCapabilities(getConfig());
        if (!reg.caps.screen || !live.screen || (observedInput && (!reg.caps.control || !live.control))) {
          throw new ComputerError('TOOL_DISABLED: observation requires live Screen permission and observed input also needs Control.');
        }
      };
      const guard: WindowsOperationGuard = {
        checkObservation: check,
        checkInput: () => {
          checkCancelled();
          if (!reg.caps.control || !effectiveCapabilities(getConfig()).control) throw new ComputerError('TOOL_DISABLED: input requires live Control permission.');
          if (observedInput) check();
          if (method === 'type_text' && 'text' in input && /[\r\n]/.test(String(input.text)) &&
              (!reg.caps.clipboardWrite || !effectiveCapabilities(getConfig()).clipboardWrite)) {
            throw new ComputerError('TOOL_DISABLED: multiline text needs the existing Replace clipboard text permission.');
          }
        },
        actionsDone: () => { if (step && !stepEnded) { stepEnded = true; desktopStepEnded(); } },
        validateResult: (value, commit) => { prepared = desktopResult(method, value); publish = commit; }
      };
      {
        try { read ? guard.checkObservation() : guard.checkInput(); }
        catch (error) { const failure = nativeFailure(error); if (failure) return failure; throw error; }
      }
      if (method === 'press_key') {
        const keys = input as { key: string; window: { id: number } };
        try {
          const refusal = await refuseBrowserChord(keys.key, keys.window, guard.checkInput, canRead);
          if (refusal) return fail(refusal);
        } catch (error) {
          const failure = nativeFailure(error);
          if (failure) return failure;
          throw error;
        }
      }
      const api = apiForCaller(method);
      const pinned = STATE_INPUT_METHODS.has(method) && 'window' in input
        ? api.pinObservation(input.window as Parameters<typeof api.pinObservation>[0]) : undefined;
      // #1804: a step that takes the real mouse or keyboard may first ask the person at the computer.
      if (step) {
        const refusal = await askBeforeDesktopStep(step.words, step.app);
        if (refusal) return fail(refusal);
      }
      const invoke = api[method] as (args: unknown, guard?: WindowsOperationGuard) => Promise<unknown>;
      let value: unknown;
      try {
        if (pinned && apiForCaller(method) !== api) throw new ComputerError('STALE_WINDOW_STATE: caller observation context changed.');
        pinned?.();
        read ? guard.checkObservation() : guard.checkInput();
        value = await invoke(input, guard);
        if (read || observedInput) guard.checkObservation();
        const result = prepared ?? desktopResult(method, value);
        publish?.();
        if (Array.isArray(value)) noteCount(value.length);
        return result;
      }
      catch (error) {
        if (observedInput && value) {
          const completed = value as { completed_count: number; completed_routes: ActionRoute[] };
          const message = error instanceof Error ? error.message : String(error);
          return nativeFailure(new ComputerError(`CAPTURE_AFTER_FAILED: ${message}`, {
            completedCount: completed.completed_count, completedRoutes: completed.completed_routes, inputStatus: 'completed',
            causeCode: /^([A-Z][A-Z0-9_]*):/.exec(message)?.[1]
          }))!;
        }
        const failure = nativeFailure(error);
        if (failure) return failure;
        throw error;
      } finally {
        if (step && !stepEnded) desktopStepEnded();
      }
    }));
  }

  function clipboardGuard(cap: 'clipboardRead' | 'clipboardWrite') {
    return () => {
      if (currentCall()?.signal?.aborted) throw new ComputerError('VERIFY_CANCELLED: clipboard request cancelled.');
      if (!reg.caps[cap] || !effectiveCapabilities(getConfig())[cap]) {
        throw new ComputerError('TOOL_DISABLED: clipboard permission revoked.');
      }
    };
  }
  if (reg.exposedCaps.clipboardRead) reg.register('read_clipboard', toolDeclaration('read_clipboard', () => ({
    description: 'Read this computer’s clipboard text.', inputSchema: z.object({}).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  })), () => reg.guarded('clipboardRead', 'read_clipboard', async () => {
    const checkInput = clipboardGuard('clipboardRead');
    const value = (await act([{ type: 'read_clipboard' }], { checkInput })).clipboard[0] ?? '';
    checkInput();
    if (value.length > 64_000) throw new ComputerError('CLIPBOARD_TOO_LARGE: clipboard text exceeds the response limit.');
    return desktopResult('read_clipboard', value);
  }));
  if (reg.exposedCaps.clipboardWrite) reg.register('write_clipboard', toolDeclaration('write_clipboard', () => ({
    description: 'Replace this computer’s clipboard text.', inputSchema: z.object({ text: z.string().max(100_000) }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }
  })), input => reg.guarded('clipboardWrite', 'write_clipboard', async () => {
    await act([{ type: 'write_clipboard', text: input.text }], { checkInput: clipboardGuard('clipboardWrite') });
    return { content: [{ type: 'text', text: 'Clipboard text replaced.' }], structuredContent: { value: null } };
  }));
}
