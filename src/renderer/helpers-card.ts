import { el, elapsedDurationText, icon } from './dom.js';
import { t, tn, ui } from './i18n.js';
import { workerOwnTask } from '../shared/worker-brief.js';
import type { AgentInfo, SwarmState } from '../shared/session.js';

/** A helper that failed stays long enough to be seen, then goes too. */
const FAILED_SHOWN_MS = 10 * 60_000;

/**
 * The chat's helpers that still have work, for the card above the message box. One that reported (`sleeping`) or ended
 * (`finished`) has completed its work and is not listed; it comes back only when its chat gives it more.
 */
export function workingHelpers(swarm: SwarmState | null, conversationId: string | null | undefined, now = Date.now()): AgentInfo[] {
  if (!swarm?.agents || !conversationId) return [];
  const mine = swarm.agents.filter(agent => agent.role === 'worker' && agent.primeConversationId === conversationId);
  return mine.filter(agent => ['invited', 'active', 'waking', 'detached'].includes(agent.state) ||
    (agent.state === 'failed' && agent.finishedAt !== null && now - agent.finishedAt < FAILED_SHOWN_MS));
}

export function helperStatus(agent: AgentInfo): string {
  return agent.state === 'invited' ? t('Starting') : agent.state === 'waking' ? t('Waking up') : agent.state === 'failed' ? t('Failed')
    : agent.state === 'detached' ? t('Working, its tab is closed') : t('Working');
}
function helperTitle(agent: AgentInfo): string {
  const task = workerOwnTask(agent.task).trim().split('\n')[0] ?? '';
  return agent.label.trim() || agent.jobTitle?.trim() || task || agent.id;
}

/** Rebuilt only when a helper, its job or its state changes, so an open card keeps its place; times tick by themselves. */
export function renderHelpersCard(host: HTMLElement, conversationId: string | null | undefined, swarm: SwarmState | null,
  chatOf: (agent: AgentInfo) => string | null, open: (sessionId: string) => void): void {
  const owner = conversationId ?? '';
  const helpers = workingHelpers(swarm, conversationId);
  if (!helpers.length) {
    host.hidden = true;
    host.replaceChildren();
    delete host.dataset.signature;
    return;
  }
  const signature = JSON.stringify([owner, helpers.map(agent => [agent.runId, agent.id, agent.state, agent.label, agent.jobTitle, agent.task, agent.wokenAt, chatOf(agent)])]);
  if (host.dataset.signature === signature) { tickHelpersCard(host); return; }
  const previous = host.dataset.owner === owner ? host.querySelector<HTMLDetailsElement>('.agent-plan-shell') : null;
  const focused = (document.activeElement?.closest('[data-helper]') as HTMLElement | null)?.dataset.helper;
  const shell = el('details', 'agent-plan-shell') as HTMLDetailsElement;
  shell.open = previous?.open ?? true;
  const working = helpers.filter(agent => agent.state !== 'failed').length;
  const heading = el('summary', 'agent-plan-heading');
  heading.append(icon('i-agents'), el('span', 'agent-plan-title', () => t('Helpers')),
    el('span', 'agent-plan-count', () => tn('{0} working', '{0} working', working, [working])));
  const body = el('div', 'agent-plan-body');
  for (const agent of helpers) {
    const row = el('button', 'helper-row') as HTMLButtonElement;
    row.type = 'button';
    row.dataset.helper = agent.id;
    row.dataset.state = agent.state;
    const target = chatOf(agent);
    row.disabled = !target;
    if (target) { row.addEventListener('click', () => open(target)); ui(row, 'title', () => t('Open this helper’s chat')); }
    const time = el('span', 'helper-time');
    time.dataset.since = String(agent.wokenAt ?? agent.activatedAt ?? agent.createdAt);
    if (agent.state === 'failed') time.hidden = true;
    row.append(el('span', 'helper-dot'), el('span', 'helper-title', helperTitle(agent)), el('span', 'helper-state', () => helperStatus(agent)), time);
    body.append(row);
    if (focused === agent.id) queueMicrotask(() => { if (row.isConnected) row.focus(); });
  }
  shell.append(heading, body);
  host.hidden = false;
  host.replaceChildren(shell);
  host.dataset.signature = signature;
  host.dataset.owner = owner;
  tickHelpersCard(host);
}

export function tickHelpersCard(host: HTMLElement, now = Date.now()): void {
  for (const time of host.querySelectorAll<HTMLElement>('.helper-time')) {
    const text = elapsedDurationText(Math.max(0, Math.floor((now - Number(time.dataset.since)) / 1000)), 2);
    if (time.textContent !== text) time.textContent = text;
  }
}
