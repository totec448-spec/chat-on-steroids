/**
 * The notes the app writes into a chat's timeline that can be shown in the person's language (#2343).
 *
 * The recorded sentence stays English, as the forensic record and for exports. A note that is listed here also carries its
 * key (the English template, which is also its entry in every language catalog) and its arguments, and the timeline shows
 * `t(key, args)`. A note that carries no key, such as one recorded by an older build, is shown as recorded.
 */
export const APP_NOTES = {
  recoveryTabShown: "The browser did not pick up this chat's recovery, so the app is showing its tab to go on.",
  chatStoppedStalled: 'This chat stopped: its last turn ran for ten minutes without producing anything and nothing followed it. Send a message here to start a fresh turn, or continue in a new chat.',
  chatStoppedTransport: 'This chat stopped: its last turn ended in a transport failure and nothing followed it. Send a message here to start a fresh turn, or continue in a new chat.',
  compactionWaiting: "Compact & Resume is still waiting for this chat's handoff: {0} reloads did not collect it. The request was already sent, so it is not sent again. Open the chat to let it finish, or cancel compaction to return to it.",
  goalReachedReviewerHeld: "Goal reached. The reviewer's findings on the last step were not sent to ChatGPT: {0}",
  goalPausedReview: 'Goal paused: the reviewer found a problem Goal cannot safely go past ("{0}"). Check it, then send a message or switch Goal back on.',
  goalPausedRepeat: 'Goal paused: ChatGPT gave the same answer three times in a row ("{0}"). Goal sees answers, not tool results, so asking again would only repeat itself. Check the chat, then send a message or switch Goal back on.',
  goalToolsFreshChat: 'ChatGPT answered {0} times in a row without using its tools, so Goal is moving the work to a fresh chat and goes on there.',
  goalToolsWaiting: 'ChatGPT still does not use its tools, in fresh chats too. Goal stays on and tries again in {0} minutes. A stronger model or more reasoning usually helps.',
  workerProcessEnded: 'Worker {0}: ended background process {1} after more than 30 minutes asleep. The worker chat and history remain available.',
  recoveryGivenUp: 'Stopped trying to recover this chat: {0} attempts were offered to the browser and none was picked up, so this chat has no page to reload. Open its tab again and recovery resumes.',
  recordGap: "This chat's page was away for a while. Turns from that time were added from the page's history, so the record of those turns may be incomplete (tool calls and timing can be missing)."
} as const;

const KEYS: ReadonlySet<string> = new Set(Object.values(APP_NOTES));

export const isAppNoteKey = (key: unknown): key is string => typeof key === 'string' && KEYS.has(key);

/** The English sentence of a template: `{0}`, `{1}` replaced by the arguments, a missing one left as it is. */
export function fillNote(template: string, args: readonly string[] | undefined): string {
  return template.replace(/\{(\d+)\}/g, (placeholder, index: string) => args?.[Number(index)] ?? placeholder);
}
