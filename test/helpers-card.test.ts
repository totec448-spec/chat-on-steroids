import { JSDOM } from 'jsdom';
import { beforeEach, expect, it, vi } from 'vitest';
import type { AgentInfo, AgentState, SwarmState } from '../src/shared/session.js';
const dom = new JSDOM('<section id="card"></section>');
vi.stubGlobal('window', dom.window); vi.stubGlobal('document', dom.window.document); vi.stubGlobal('HTMLElement', dom.window.HTMLElement); vi.stubGlobal('Element', dom.window.Element); vi.stubGlobal('Node', dom.window.Node);
const { renderHelpersCard } = await import('../src/renderer/helpers-card.js');
const helper = (id: string, state: AgentState, more: Partial<AgentInfo> = {}) => ({ id, runId: 'r', role: 'worker', label: `Job ${id}`, task: 'x', state, createdAt: Date.now() - 65_000,
  activatedAt: null, finishedAt: null, primeConversationId: 'main', conversationId: `chat-${id}`, ...more }) as AgentInfo;
const swarm = (...agents: AgentInfo[]) => ({ enabled: true, running: true, agents }) as SwarmState;
let host: HTMLElement;
beforeEach(() => { host = dom.window.document.getElementById('card')!; host.replaceChildren(); host.hidden = true; delete host.dataset.signature; delete host.dataset.owner; });
const titles = () => [...host.querySelectorAll('.helper-title')].map(node => node.textContent);
const show = (state: SwarmState, chat = 'main', open = () => undefined as void) => renderHelpersCard(host, chat, state, agent => agent.conversationId, open);

it('lists the helpers with work, and takes one away when it has completed its work', () => {
  show(swarm(helper('1', 'active'), helper('2', 'invited')));
  expect(titles()).toEqual(['Job 1', 'Job 2']);
  expect(host.querySelector('.agent-plan-count')!.textContent).toBe('2 working');
  expect([...host.querySelectorAll('.helper-state')].map(node => node.textContent)).toEqual(['Working', 'Starting']);
  show(swarm(helper('1', 'sleeping'), helper('2', 'active')));
  expect(titles()).toEqual(['Job 2']);
  show(swarm(helper('1', 'sleeping'), helper('2', 'finished')));
  expect(host.hidden).toBe(true); expect(host.childElementCount).toBe(0);
  show(swarm(helper('1', 'waking'), helper('2', 'finished')));
  expect(titles()).toEqual(['Job 1']);
});
it('never shows another chat’s helpers', () => { show(swarm(helper('1', 'active')), 'other'); expect(host.hidden).toBe(true); });
it('keeps a folded card folded when helpers change, and opens a helper’s chat', () => {
  const open = vi.fn();
  show(swarm(helper('1', 'active'), helper('2', 'active')), 'main', open);
  const shell = host.querySelector('details')!; expect(shell.open).toBe(true); shell.open = false;
  show(swarm(helper('1', 'active')), 'main', open);
  expect(host.querySelector('details')!.open).toBe(false);
  (host.querySelector('.helper-row') as HTMLButtonElement).click();
  expect(open).toHaveBeenCalledWith('chat-1');
});
it('shows a fresh failure, and lets an old one go', () => {
  show(swarm(helper('1', 'failed', { finishedAt: Date.now() }))); expect(host.querySelector('.helper-state')!.textContent).toBe('Failed');
  show(swarm(helper('1', 'failed', { finishedAt: Date.now() - 3_600_000 }))); expect(host.hidden).toBe(true);
});
it('counts a woken helper’s time from its current job, not from its first', () => {
  show(swarm(helper('1', 'active', { activatedAt: Date.now() - 600_000, wokenAt: Date.now() - 5_000 })));
  expect(host.querySelector('.helper-time')!.textContent).toBe('5s');
});
