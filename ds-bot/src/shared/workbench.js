/**
 * @typedef {{ taskId: string, environmentId: string }} TaskScope
 * @typedef {{ status: 'not-git' | 'not-worktree' | 'unavailable' } |
 *   { status: 'worktree', root: string, branch: string | null, head: string | null, detached: boolean, linked: boolean }} WorktreeInfo
 * @typedef {Partial<Record<'git' | 'workspaceList' | 'workspaceRead' | 'workspaceSearch' | 'workspaceWatch' |
 *   'workspaceOpen' | 'workspaceChanges' | 'terminal' | 'botRead' | 'botWrite' | 'botCommand' |
 *   'localAgent' | 'background', boolean>>} WorkbenchCapabilities
 * @typedef {TaskScope & { connection: string, root: string, terminalAllowed: boolean, git: WorktreeInfo,
 *   capabilities: WorkbenchCapabilities, botCommandPermission?: string }} TaskEnvironment
 */

/** @returns {TaskScope} */
export function taskScope({ taskId, environmentId }) {
  return { taskId, environmentId }
}
