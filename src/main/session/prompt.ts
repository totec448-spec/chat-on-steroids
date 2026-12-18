import path from 'node:path';
import { readFileStream } from '../codex/filesystem.js';
import { effectiveCapabilities, getConfig } from '../config.js';
import { currentCoreInstructions } from '../mcp/instructions.js';
import { getSessionProject, localProjectPath, projectWorkspace, relatedFolderContext, serverRootOf } from '../projects.js';
import { getSession } from './store.js';
import { fsForRoot } from '../remote/project-fs.js';
import { resolvePath } from '../sandbox.js';
import { MAX_CHATGPT_MESSAGE_CHARS, prependUserPrompt } from '../../shared/user-prompt.js';
import { selectedSkillInstructions, type SelectedSkill } from './skill-prompt.js';
import { listSkillLibrary } from '../skill-library.js';
import type { RoutedSkillSelection } from '../../shared/skill-routing.js';
import { captureWorkspaceSnapshot } from './workspace-snapshot.js';

type PromptScope = { sessionId?: string | null; projectId?: string | null; autoSkills?: readonly RoutedSkillSelection[];
  /** Verified broker-owned worker checkout; the selected project is only the source of instructions. */
  workingDirectory?: string;
  /** A sub-agent's opening: it reads its source project's instructions, never the project's related folders. */
  subAgent?: boolean;
};
export type PromptLimits = { maxChars: number; maxBytes: number };
type ProjectInstructions = { directory: string; text: string; truncated: boolean;
  /** Related folders (#1689): available ones only, by their approved names. Context, not a working directory. */
  related?: string[];
  /** A next-turn project note (#1919): an empty list is said, so a folder named earlier no longer applies. */
  relatedNote?: boolean };
const limits: PromptLimits = { maxChars: MAX_CHATGPT_MESSAGE_CHARS, maxBytes: Infinity };
const cutNotice = '\n\n[Cut off because of the message limit. Read AGENTS.md yourself for the remaining instructions.]';

const promptFolder = (scope: PromptScope) => scope.sessionId ? getSessionProject(scope.sessionId)
  : scope.projectId ? projectWorkspace(scope.projectId) : Promise.resolve(null);
/** The related folders of this chat's project (#1689), read when the message is prepared, so never stale. */
const scopeProject = async (scope: PromptScope): Promise<string | null> =>
  (scope.sessionId ? (await getSession(scope.sessionId))?.projectId : scope.projectId) ?? null;
const relatedFolders = async (scope: PromptScope): Promise<string[]> => {
  const project = await scopeProject(scope);
  const related = await relatedFolderContext(project);
  // The chat moved to another project while its folders were read: they are not this message's (CodeRabbit on #2053).
  if (await scopeProject(scope) !== project) throw new Error('The selected project changed during Skill preparation');
  return related;
};
/** The line after the project directory; it says plainly that nothing about the working directory changes. */
export function relatedFoldersLine(related: readonly string[]): string {
  return related.length ? `\nRelated folders (other approved folders this work also uses): ${related.join(', ')}. Your working directory stays the project directory; read a related folder's own AGENTS.md before you change files there.` : '';
}

/** One selected folder, never cwd inference, global discovery or a recursive document scan. */
async function projectInstructions(scope: PromptScope): Promise<ProjectInstructions | null> {
  if (!scope.sessionId && !scope.projectId) return null;
  // Existing sessions own their project; a caller-provided project cannot replace that binding.
  const folder = scope.sessionId ? await getSessionProject(scope.sessionId)
    : await projectWorkspace(scope.projectId!);
  if (!folder) return null;
  const directoryOnly = { directory: folder.virtual, text: '', truncated: false };
  if (!effectiveCapabilities(getConfig()).read) return directoryOnly;
  // A folder on a server (#1469) keeps its AGENTS.md there: it is resolved by its virtual path,
  // inside the same containment checks, and read over that server's SFTP session.
  const server = serverRootOf(folder.virtual);
  const filename = server ? `${folder.virtual.replace(/\/+$/, '')}/AGENTS.md` : path.join(folder.real, 'AGENTS.md');
  const where = server ? { remote: true } : {};
  try {
    const resolved = await resolvePath(getConfig().roots, filename, { allowMissing: true, ...where });
    // At most four UTF-8 bytes per available UTF-16 code unit, plus one byte to detect overflow.
    // Stream a bounded prefix so even a gigabyte AGENTS.md never becomes a gigabyte allocation.
    const budget = MAX_CHATGPT_MESSAGE_CHARS * 4;
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of server ? fsForRoot(server).readFileStream(resolved.real) : readFileStream(resolved.real)) {
      const kept = chunk.subarray(0, Math.max(0, budget + 1 - bytes));
      chunks.push(kept);
      bytes += kept.length;
      if (bytes > budget) break;
    }
    const data = Buffer.concat(chunks);
    // Streaming decode leaves an incomplete final codepoint out of a shortened prefix.
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, budget), { stream: bytes > budget });
    if (text.includes('\0')) throw new Error('AGENTS.md must be a UTF-8 text file');
    // Permission/path changes during the asynchronous read cannot publish another folder's text.
    const current = scope.sessionId ? await getSessionProject(scope.sessionId) : await projectWorkspace(scope.projectId!);
    const checked = await resolvePath(getConfig().roots, filename, where);
    if (!current || current.real !== folder.real || checked.real !== resolved.real || !effectiveCapabilities(getConfig()).read)
      throw new Error('Project instructions changed location or permission while being read');
    return { directory: current.virtual, text: text.trim() ? text : '', truncated: bytes > budget };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const current = scope.sessionId ? await getSessionProject(scope.sessionId) : await projectWorkspace(scope.projectId!);
      if (current?.real === folder.real) return { ...directoryOnly, directory: current.virtual };
    }
    // Do not expose native filesystem paths through the browser bridge's error response.
    throw new Error('Could not read the selected folder\'s AGENTS.md safely');
  }
}

/** Preserve Core/task; reduce AGENTS to 5k before sharing remaining space across Skills. */
export function fitSessionPrompt(text: string, core: string, agents: ProjectInstructions | null = null, budget = limits, skills: SelectedSkill[] = [], workingDirectory?: string, workspaceSnapshot?: string): string {
  const fits = (value: string): boolean => value.length <= Math.min(MAX_CHATGPT_MESSAGE_CHARS, budget.maxChars) &&
    Buffer.byteLength(value, 'utf8') <= budget.maxBytes;
  const projectHeader = workingDirectory
    ? `Worker working directory (allocated Git worktree): ${workingDirectory}\nUse this directory as your default working directory and keep worker task changes in this allocated worktree. The source project's AGENTS.md supplies instructions only; never use the source project as your working directory. This worktree grants no additional filesystem permissions.`
    : agents ? `Selected project directory: ${agents.directory}\nUse this directory as your default working directory and keep task work there unless the user or task requires another approved location. This project association grants no additional filesystem permissions.${agents.relatedNote && !agents.related?.length
      ? '\nRelated folders: none. A related folder named earlier in this chat no longer applies.' : relatedFoldersLine(agents.related ?? [])}` : '';
  const mandatory = [core, projectHeader].filter(Boolean).join('\n\n');
  const base = prependUserPrompt(text, mandatory);
  if (!fits(base)) throw new Error('The message and main instructions exceed the delivery limit (maximum 96,000 characters). Shorten the message or standing instructions.');
  const content = agents?.text.replace(/\r\n?/g, '\n') ?? '';
  const prefix = (value: string, length: number): string => {
    if (length > 0 && length < value.length && /[\uD800-\uDBFF]/.test(value[length - 1]!)) length--;
    return value.slice(0, length);
  };
  const render = (length: number, skillCap = Infinity, snapshot = ''): string => {
    const sections = skills.map(skill => {
      const body = prefix(skill.text, skillCap);
      const filename = skill.path ?? `/skills/${skill.id}/SKILL.md`;
      const notice = body.length < skill.text.length
        ? `\n\n[Shortened to fit the message. Read ${filename} for the remaining instructions.]` : '';
      return `# Selected skill: /${skill.id}\nPath: ${filename}\n\n<SKILL_INSTRUCTIONS>\n${body}${notice}\n</SKILL_INSTRUCTIONS>`;
    });
    if (agents && content) sections.push(`${projectHeader}\n\n${workingDirectory ? '# Source project AGENTS.md instructions (reference only; not a working directory)' : `# AGENTS.md instructions for ${agents.directory}`}\n\n<INSTRUCTIONS>\n${prefix(content, length)}${length < content.length || agents.truncated ? cutNotice : ''}\n</INSTRUCTIONS>`);
    else if (projectHeader) sections.push(projectHeader);
    if (snapshot) sections.push(snapshot);
    return prependUserPrompt(text, [core, ...sections].filter(Boolean).join('\n\n'));
  };
  const withSnapshot = workspaceSnapshot ? render(content.length, Infinity, workspaceSnapshot) : '';
  if (withSnapshot && fits(withSnapshot)) return withSnapshot;
  const full = render(content.length);
  if (fits(full)) return full;
  const largestFit = (low: number, high: number, candidate: (n: number) => string): string => {
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fits(candidate(middle))) low = middle;
      else high = middle - 1;
    }
    return candidate(low);
  };
  // Without Skills, retain the existing AGENTS-only fitting behavior.
  if (!skills.length) {
    if (!fits(render(0))) return base;
    return largestFit(0, content.length, n => render(n));
  }
  // Include the whole code point crossing the floor rather than dropping below it.
  let floor = Math.min(5_000, content.length);
  if (floor < content.length && /[\uD800-\uDBFF]/.test(content[floor - 1] ?? '')) floor++;
  if (fits(render(floor))) return largestFit(floor, content.length, n => render(n));
  // A common prefix cap shares space across all selected files; later skills never vanish.
  if (!fits(render(floor, 0))) throw new Error('The message, main instructions, 5,000-character AGENTS minimum and selected skill references exceed the delivery limit. Shorten the message or standing instructions.');
  return largestFit(0, Math.max(...skills.map(skill => skill.text.length)), n => render(floor, n));
}

/** Opening normal/worker messages only. Callers own first-message eligibility;
 * follow-ups, helpers, handoff requests and resumed bootstraps never call this. */
export async function prepareSessionPrompt(text: string, scope: PromptScope = {}, budget = limits, authored = text): Promise<string> {
  const folder = await promptFolder(scope);
  const skillScope = { projectPath: localProjectPath(folder) };
  // Automatic routing has already frozen its decision from the app's published Skill catalog at
  // admission, so those Skills come from that catalog: only the selected body is read below. Every
  // other Skill the chat can use is still listed, exactly as without routing.
  const library = await listSkillLibrary(scope.autoSkills !== undefined ? { ...skillScope, managedFromCatalog: true } : skillScope);
  const core = await currentCoreInstructions(library);
  const skills = await selectedSkillInstructions(authored, skillScope, library, scope.autoSkills);
  fitSessionPrompt(text, core, null, budget, [], scope.workingDirectory); // Only Core/task overflow is mandatory.
  const found = await projectInstructions(scope);
  // A worker, in its own worktree or not, keeps only its directory line: its source project's related
  // folders are the person's context for the project's chats, not a worker's (CodeRabbit on #2053).
  const agents = found && !scope.workingDirectory && !scope.subAgent ? { ...found, related: await relatedFolders(scope) } : found;
  if ((await promptFolder(scope))?.real !== folder?.real) throw new Error('The selected project changed during Skill preparation');
  let snapshotDir = !scope.workingDirectory && !scope.subAgent ? localProjectPath(folder) : null;
  if (scope.workingDirectory && !scope.subAgent) {
    try {
      const resolvedWorkdir = await resolvePath(getConfig().roots, scope.workingDirectory);
      if (!serverRootOf(scope.workingDirectory)) snapshotDir = resolvedWorkdir.real;
    } catch {
      snapshotDir = null;
    }
  }
  const rawSnapshot = snapshotDir && effectiveCapabilities(getConfig()).read
    ? await captureWorkspaceSnapshot(snapshotDir)
    : '';
  const snapshot = rawSnapshot && effectiveCapabilities(getConfig()).read ? rawSnapshot : '';
  return fitSessionPrompt(text, core, agents, budget, skills, scope.workingDirectory, snapshot);
}

/**
 * Explicit follow-up selection adds Skills only, never repeats opening setup. `projectNote` (#1919):
 * the chat was moved into a project since its last message from the person, so this one carries the
 * project's folder line once, the same line a new chat there starts with.
 */
export async function prepareSkillFollowup(text: string, authored: string, budget = limits, scope: PromptScope = {}, projectNote = false): Promise<string> {
  const folder = await promptFolder(scope);
  const skills = await selectedSkillInstructions(authored, { projectPath: localProjectPath(folder) }, undefined, scope.autoSkills);
  const note = projectNote && folder ? { directory: folder.virtual, text: '', truncated: false, related: await relatedFolders(scope), relatedNote: true } : null;
  if ((await promptFolder(scope))?.real !== folder?.real) throw new Error('The selected project changed during Skill preparation');
  return skills.length || note ? fitSessionPrompt(text, '', note, budget, skills) : text;
}
