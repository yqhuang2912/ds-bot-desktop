import { createHash } from 'node:crypto'
import { basename, join, posix } from 'node:path'

export function taskWorkspaceProject(room, root, managed = false, connection = 'local') {
  const folderName = root && (connection === 'local' ? basename(root) : posix.basename(root))
  return { managed, projectName: (managed || !root ? room?.name : folderName) || root || '' }
}

export function managedWorkspacePaths(room, targets) {
  const paths = new Set()
  for (const [connection, target] of Object.entries(targets ?? {})) {
    if (target?.managed !== true || typeof target.root !== 'string') continue
    paths.add(target.root)
    if (typeof target.sharedRoot === 'string') {
      const oldId = createHash('sha256').update(JSON.stringify([room.id, connection])).digest('hex')
      paths.add((connection === 'local' ? join : posix.join)(target.sharedRoot, `task-${oldId}`))
    }
  }
  return [...paths]
}

export function workspacePreviewText(text, paths) {
  for (const path of paths) {
    if (!text.includes(path)) continue
    const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const reference = new RegExp(`(^|[\\s("'\\x60<\\[=])${escaped}([/\\\\]|(?=$|[\\s"'\\x60>\\])：:.,!?，。]))`, 'gu')
    text = text.replace(reference, (_, before, slash) => `${before}${slash ? '' : '.'}`)
  }
  return text
}
