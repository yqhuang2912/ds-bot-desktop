import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { devNull } from 'node:os'
import { promisify } from 'node:util'

const exec = promisify(execFile)

/** @returns {Promise<import('../shared/workbench.js').WorktreeInfo>} */
export async function readWorktree(cwd, signal) {
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: devNull,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  }
  const git = async (...args) => {
    const { stdout } = await exec('git', args, { cwd, env, signal, timeout: 3000, maxBuffer: 64 * 1024, windowsHide: true })
    return stdout.replace(/\n$/, '')
  }
  const optionalRef = async (...args) => {
    try {
      return await git(...args)
    } catch (error) {
      if (error.code === 1 && !error.stderr) return null
      throw error
    }
  }
  let root
  try {
    root = await git('rev-parse', '--show-toplevel')
  } catch (error) {
    if (signal?.aborted) throw signal.reason
    if (/not a git repository \(or any of the parent directories\)/.test(error.stderr ?? '')) return { status: 'not-git' }
    if (/must be run in a work tree/.test(error.stderr ?? '')) return { status: 'not-worktree' }
    return { status: 'unavailable' }
  }
  try {
    const [branchRef, head, gitDir, commonDir, worktreeRoot] = await Promise.all([
      optionalRef('symbolic-ref', '--quiet', 'HEAD'),
      optionalRef('rev-parse', '--quiet', '--verify', 'HEAD'),
      git('rev-parse', '--absolute-git-dir'),
      git('rev-parse', '--path-format=absolute', '--git-common-dir'),
      realpath(root),
    ])
    if (branchRef === null && head === null) return { status: 'unavailable' }
    const branch = branchRef?.replace(/^refs\/heads\//, '') ?? null
    return { status: 'worktree', root: worktreeRoot, branch, head, detached: branchRef === null, linked: gitDir !== commonDir }
  } catch {
    if (signal?.aborted) throw signal.reason
    return { status: 'unavailable' }
  }
}
