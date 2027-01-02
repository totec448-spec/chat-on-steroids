import { afterEach, expect, it, vi } from 'vitest';
import { UnifiedExecProcessManager, MAX_COMPLETED_EXEC_RESULTS, COMPLETED_EXEC_OUTPUT_BYTES,
  execCommandResponseText, execCommandStructuredOutput } from '../src/main/codex/unified-exec.js';
import { summarizeToolCall } from '../src/main/session/summarize.js';
import { emptyEvidence, noteExec, runInCallContext, type CallContext } from '../src/main/mcp/call-context.js';
import { nonZeroExitIsBenign } from '../src/main/exec-hints.js';
import * as logger from '../src/main/logger.js';

const managers: UnifiedExecProcessManager[] = [];
const policy = { kind: 'tokens' as const, tokens: 10_000 };
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(managers.splice(0).map(m => m.terminateAllProcesses())); });
function manager() { const m = new UnifiedExecProcessManager(5000); managers.push(m); return m; }
function start(m: UnifiedExecProcessManager, code: string, yieldTimeMs = 10000) {
  const processId = m.allocateProcessId();
  return m.execCommand({ processId, command: [process.execPath, '-e', code], shellType: 'bash',
    hookCommand: 'completed-result fixture', cwd: process.cwd(), displayCwd: '.', env: process.env, tty: false,
    yieldTimeMs, maxOutputTokens: undefined, truncationPolicy: policy });
}
function poll(m: UnifiedExecProcessManager, processId: number, input = '') {
  return m.writeStdin({ processId, input, yieldTimeMs: 1000, maxOutputTokens: undefined, truncationPolicy: policy });
}

it('rereads an immediately completed command without executing it again or accepting input', async () => {
  const m = manager();
  const first = await start(m, "console.log('pid=' + process.pid); process.exitCode=7");
  expect(first.exitCode).toBe(7);
  const id = first.completedSessionId!;
  expect(execCommandStructuredOutput(first)).toMatchObject({ completed_session_id: id, exit_code: 7 });
  expect(execCommandStructuredOutput(first)).not.toHaveProperty('session_id');
  expect(execCommandResponseText(first)).toContain(`Completed session ID: ${id}`);
  const [a, b] = await Promise.all([poll(m, id), poll(m, id)]);
  expect(a.rawOutput.equals(first.rawOutput)).toBe(true);
  expect(b.rawOutput.equals(first.rawOutput)).toBe(true);
  expect(a).toMatchObject({ replayed: true, exitCode: 7, processId: null });
  expect(execCommandStructuredOutput(a)).toMatchObject({ output_replayed: true, exit_code: 7 });
  expect(execCommandStructuredOutput(a)).not.toHaveProperty('expected_exit');
  expect(m.backgroundState(new Set([id]))).toEqual({ running: [], exitedUnread: [] });
  await expect(poll(m, id, 'input')).rejects.toThrow('already completed');
  expect((await poll(m, id)).rawOutput.equals(first.rawOutput)).toBe(true);
});

it('keeps an exited command pollable until delayed output streams close', async () => {
  const m = manager();
  const info = vi.spyOn(logger, 'logInfo').mockImplementation(() => undefined);
  // Exercise a real child, injecting the exit/stream-closure ordering: the OS
  // can close inherited handles immediately on Windows, so don't rely on that
  // platform-dependent behavior to reproduce a delayed pipe.
  const first = await start(m, "setTimeout(() => console.log('leader'), 650)", 250);
  expect(first.processId).not.toBeNull();
  const id = first.processId!;
  const child = (m as any).processes.get(id).process;
  const close = child.closeOutput.bind(child);
  child.closeOutput = () => {};
  await expect(first.completion).resolves.toMatchObject({ exitCode: 0 });
  const pending = await poll(m, id);
  expect(pending.processId).toBe(id);
  const waitingForClose = `terminal ${id}: retaining exited session; waiting for output streams to close`;
  expect(info).toHaveBeenCalledWith(waitingForClose);
  // The same hold reason on another status check must not flood diagnostics.
  expect(m['refreshProcessState'](id)).toMatchObject({ kind: 'alive', processId: id });
  expect(info.mock.calls.filter(([line]) => line === waitingForClose)).toHaveLength(1);
  child.pushChunk(Buffer.from('late\n'));
  close();
  // Simulate bytes left waiting after closure but before the next collection.
  const waitingForDrain = `terminal ${id}: retaining exited session; waiting for unread output to drain`;
  expect(m['refreshProcessState'](id)).toMatchObject({ kind: 'alive', processId: id });
  expect(m['refreshProcessState'](id)).toMatchObject({ kind: 'alive', processId: id });
  expect(info.mock.calls.filter(([line]) => line === waitingForDrain)).toHaveLength(1);
  let output = first.rawOutput.toString() + pending.rawOutput.toString();
  const deadline = Date.now() + 10_000;
  let next = first;
  while (next.processId !== null && Date.now() < deadline) {
    next = await poll(m, id);
    output += next.rawOutput.toString();
  }
  expect(next.processId).toBeNull();
  expect(output).toBe('leader\nlate\n');
  const retired = `terminal ${id}: retiring exited session; output drained`;
  expect(info.mock.calls.filter(([line]) => line === retired)).toHaveLength(1);
  expect((await poll(m, id)).rawOutput.toString()).toBe(output);
  expect(info.mock.calls.filter(([line]) => line === retired)).toHaveLength(1);
});

it('rereads all retained output after automatic delivery and a later receipt', async () => {
  const m = manager();
  const info = vi.spyOn(logger, 'logInfo').mockImplementation(() => undefined);
  const first = await start(m, "console.log('early'); setTimeout(()=>console.log('late'), 700)", 250);
  const id = first.processId!;
  expect(id).not.toBeNull();
  const owned = new Set([id]);
  const published = { completedAt: null as number | null, failed: false };
  // The child needs about 0.7 s after Node has started, and a loaded full-suite run can delay that
  // start past expect.poll's 1 s default; the test is about delivery, not speed.
  await expect.poll(() => m.offerCompletedOutput(owned, published, 1000), { timeout: 10_000 }).toMatchObject({ output: 'late\n' });
  // A status check can encounter the already-exited, closed process while its offered output
  // still has no receipt. Completion must report the receipt, not claim the bytes were drained.
  expect(m['refreshProcessState'](id)).toMatchObject({ kind: 'alive', processId: id });
  published.completedAt = 100;
  await m.acknowledgeCompletedOutput(owned, 101);
  expect(info.mock.calls.filter(([line]) => line === `terminal ${id}: retiring exited session; final output acknowledged`)).toHaveLength(1);
  const reread = await poll(m, id);
  expect(reread.rawOutput.toString()).toBe('early\nlate\n');
  expect(await m.offerCompletedOutput(owned, { completedAt: null, failed: false }, 1000)).toBeNull();
});

it('bounds reread output, releases oldest completed custody, and keeps unread results separate', async () => {
  const m = manager();
  const released = vi.fn(); m.setProcessReleaseListener(released);
  const first = await start(m, `process.stdout.write('a'.repeat(${COMPLETED_EXEC_OUTPUT_BYTES * 2})+'TAIL')`);
  const id = first.completedSessionId!;
  const output = (await poll(m, id)).rawOutput.toString();
  expect(Buffer.byteLength(output)).toBeLessThan(COMPLETED_EXEC_OUTPUT_BYTES + 200);
  expect(output).toContain('omitted'); expect(output.endsWith('TAIL')).toBe(true);
  // Real fast children exercise admission beyond the old active-process cap.
  for (let i = 0; i < MAX_COMPLETED_EXEC_RESULTS; i++) await start(m, '');
  expect(released).toHaveBeenCalledWith(id);
  await expect(poll(m, id)).rejects.toThrow('Unknown process id');
}, 30000);

it('keeps benign exit classification, batch labels and numeric wait ids consistent', () => {
  const context: CallContext = { startedAt: 0, transportKey: null, agent: null, outcome: null,
    caller: { requestId: null, transportKey: null, conversationId: null }, evidence: emptyEvidence() };
  const command = "C:/tools/rg.exe needle file.txt | Select-Object -First 40";
  const benign = nonZeroExitIsBenign(command, 4294967295, 'needle\n');
  expect(benign).toBe(true);
  runInCallContext(context, () => noteExec({ exitCode: 4294967295, benignExit: benign, running: false }));
  const summary = summarizeToolCall({ tool: 'exec_command', args: { cmds: ['git diff', command] },
    evidence: context.evidence, outcome: context.outcome ?? 'ok', durationMs: 10 });
  expect(summary.tone).toBe('good'); expect(summary.title).toContain('2 commands: git diff');
  expect(summary.title).not.toContain('a command');
  for (const exitCode of [1, 2]) {
    const wait = summarizeToolCall({ tool: 'write_stdin', args: { session_id: 1234 },
      evidence: { ...emptyEvidence(), exitCode }, outcome: 'process_exit_nonzero', durationMs: 1 });
    expect(wait).toMatchObject({ title: 'Waited on session 1234', tone: 'bad', metric: `✕ exit ${exitCode}` });
  }
});

it('keeps a command duration from reading 1000ms or 60.0s at a unit boundary', () => {
  const shown = (durationMs: number) => summarizeToolCall({ tool: 'exec_command', args: { cmd: 'x' },
    evidence: { ...emptyEvidence(), durationMs, running: false, exitCode: 0 }, outcome: 'ok', durationMs }).metric;
  expect(shown(999.4)).toBe('✓ 999ms');
  expect(shown(999.5)).toBe('✓ 1.0s');
  expect(shown(59_940)).toBe('✓ 59.9s');
  expect(shown(59_960)).toBe('✓ 1m 0s');
  expect(shown(60_000)).toBe('✓ 1m 0s');
});

it('carries the same proven classification through asynchronous completion and rereads', async () => {
  const m = manager(), id = m.allocateProcessId();
  const first = await m.execCommand({ processId: id,
    command: [process.execPath, '-e', "setTimeout(()=>{ console.log('needle'); process.exitCode=1; },700)"],
    shellType: 'bash', hookCommand: 'reporting fixture', cwd: process.cwd(), displayCwd: '.', env: process.env,
    tty: false, yieldTimeMs: 250, maxOutputTokens: undefined, truncationPolicy: policy,
    classifyExit: (exit, output) => nonZeroExitIsBenign('C:/tools/rg.exe needle file | Select-Object -First 1', exit, output) });
  expect(first.processId).toBe(id);
  await expect(first.completion).resolves.toMatchObject({ exitCode: 1, benignExit: true });
  await expect(poll(m, id)).resolves.toMatchObject({ exitCode: 1, benignExit: true });
  const reread = await poll(m, id);
  expect(reread).toMatchObject({ exitCode: 1, benignExit: true, replayed: true });
  expect(execCommandStructuredOutput(reread)).toMatchObject({ exit_code: 1, expected_exit: true, output_replayed: true });
  expect(execCommandStructuredOutput(reread)).not.toHaveProperty('benign_exit');
  // The first draw hits the id whose completed result is still kept: the allocator draws again.
  const draws = [id, 99_999];
  const draw = vi.fn(() => draws.shift()!);
  expect(m.allocateProcessId(draw)).toBe(99_999);
  expect(draw).toHaveBeenCalledTimes(2);
  await m.terminateAllProcesses();
  await expect(poll(m, id)).rejects.toThrow('Unknown process id');
});

it('marks only a command that recorded its own end as ended, so the browser may show its duration (#2239)', () => {
  const summarize = (evidence: Partial<ReturnType<typeof emptyEvidence>>, durationMs = 1200) =>
    summarizeToolCall({ tool: 'exec_command', args: { cmd: 'npm run verify' }, evidence: { ...emptyEvidence(), durationMs, ...evidence },
      outcome: 'ok', durationMs });
  // Recorded as finished with exit 0: the duration is the command's own.
  expect(summarize({ running: false, exitCode: 0 })).toMatchObject({ metric: '✓ 1.2s', ended: true });
  // The yield window of a command that is still alive: no completion claim.
  expect(summarize({ running: true })).toMatchObject({ metric: 'started' });
  expect(summarize({ running: true })).not.toHaveProperty('ended');
  // Legacy evidence (nothing recorded about the process) stays ambiguous.
  expect(summarize({ running: null })).not.toHaveProperty('ended');
  // A failed or timed-out command shows its failure, never an ended duration.
  expect(summarize({ running: false, exitCode: 2 })).not.toHaveProperty('ended');
  expect(summarize({ running: false, timedOut: true })).not.toHaveProperty('ended');
  // A command killed by a signal has no exit code: its end is known, its success is not.
  expect(summarize({ running: false, exitCode: null })).not.toHaveProperty('ended');
});
