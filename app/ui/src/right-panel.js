// Workspace right-panel body and tab builders hosted inside unified `BotPanel`:
// File Tree, Multi-Format Document Preview, Turn Changes Diff Review, Interactive
// Terminal, and `sidebar.right.pane.tab` plugin slot support.
import { createElement as h, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { call } from '../../../ds-bot/src/client/api.js'
import { fileSizeText, writeClipboard } from '../../../ds-bot/src/client/dsh-primitives.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, CopyIcon, DiffIcon, DotsIcon, EyeIcon, FileIcon, FolderIcon, SearchIcon, TerminalIcon } from '../../../ds-bot/src/client/icons.js'
import { stepMenuFocus, useLinger, useViewport, viewBottom } from '../../../ds-bot/src/client/motion.js'
import { ESCAPE_PRIORITY, useEscape } from '../../../ds-bot/src/client/overlay-hooks.js'
import { ChangesReview } from './changes-review.js'
import { FilePreview } from './file-preview.js'
import { defaultSlots, RIGHT_PANE_TAB_SLOT, SlotErrorBoundary, useSlotEntries } from './slots.js'
import { createChunkLoader, createRetryableLazy } from './retryable-lazy.js'
import { workbenchText as text } from './task-workbench-text.js'
const WorkspaceTerminal = createRetryableLazy(
  createChunkLoader(() => import('./workspace-terminal.js'), /\/workspace-terminal(?:-[^/?#]+)?\.js(?:$|[?#])/i),
  mod => mod.WorkspaceTerminal,
)

const RefreshIcon = () => h('svg', {
  width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('path', { d: 'M15.5 10a5.5 5.5 0 1 1-1.6-3.9' }), h('path', { d: 'M15.5 3.5v3.5H12' }))

const OpenExternalIcon = () => h('svg', {
  width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('path', { d: 'M11 4h5v5' }), h('path', { d: 'M16 4l-7 7' }), h('path', { d: 'M15 11.5V15a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 4 15V6.5A1.5 1.5 0 0 1 5.5 5H9' }))

const MAX_TREE_DEPTH = 32

// Tints file icons by broad kind so a researcher can scan code, data, papers and figures at a glance.
const FILE_KINDS = [
  ['code', /\.(?:js|mjs|cjs|jsx|ts|tsx|py|ipynb|rs|go|java|kt|c|cc|cpp|h|hpp|cs|rb|php|swift|sh|zsh|bash|ps1|lua|r|jl|m|scala|sql)$/i],
  ['doc', /\.(?:md|mdx|markdown|txt|rst|tex|bib|org|docx?|rtf|pptx?)$/i],
  ['pdf', /\.pdf$/i],
  ['data', /\.(?:json|jsonl|ya?ml|toml|ini|env|csv|tsv|xlsx?|parquet|h5|hdf5|npy|npz|pkl|pt|ckpt|safetensors|db|sqlite)$/i],
  ['image', /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|tiff?|heic|eps)$/i],
  ['web', /\.(?:html?|css|scss|less|vue|svelte)$/i],
]

export function fileKind(name) {
  const value = String(name ?? '')
  for (const [kind, re] of FILE_KINDS) if (re.test(value)) return kind
  return 'other'
}

function joinDisplayPath(root, rel) {
  if (!root) return rel || ''
  if (!rel) return root
  const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/'
  const cleanRoot = root.replace(/[\\/]+$/, '')
  const cleanRel = rel.replace(/^[\\/]+/, '').split('/').join(sep)
  return `${cleanRoot}${sep}${cleanRel}`
}

function resolvePluginTabs(pluginEntries) {
  if (!Array.isArray(pluginEntries)) return []
  return pluginEntries
    .filter(entry => entry && typeof entry.id === 'string' && entry.component)
    .map(entry => ({
      id: `plugin:${entry.id}`,
      slotId: entry.id,
      pluginId: entry.pluginId ?? entry.meta?.pluginId ?? null,
      runtime: entry.runtime ?? entry.meta?.runtime ?? null,
      onRetry: typeof entry.onRetry === 'function' ? entry.onRetry : null,
      label: typeof entry.meta?.label === 'function' ? entry.meta.label() : (entry.meta?.label ?? entry.id),
      icon: entry.meta?.icon ?? FileIcon,
      component: entry.component,
      closable: true,
    }))
}

export function buildWorkspacePluginMenuItems(pluginEntries = [], onOpen = null) {
  const plugins = resolvePluginTabs(pluginEntries)
  return plugins.map(plugin => ({
    key: plugin.id,
    icon: plugin.icon,
    label: plugin.label,
    onPick: () => { onOpen?.(plugin.id) },
  }))
}

function isPreviewTabId(id) {
  return id === 'preview' || (typeof id === 'string' && id.startsWith('preview:'))
}

function resolveOpenPreviews(panel) {
  const out = []
  const seen = new Set()
  const previews = panel?.previews && typeof panel.previews === 'object' ? panel.previews : null
  for (const id of openTabIds(panel)) {
    if (seen.has(id) || !isPreviewTabId(id)) continue
    const entry = previews?.[id]
    if (entry && typeof entry.path === 'string' && entry.path !== '') {
      seen.add(id)
      out.push({
        id,
        path: entry.path,
        line: entry.line ?? null,
        lineNonce: entry.lineNonce ?? 0,
        sessionId: entry.sessionId ?? null,
        root: entry.root ?? null,
        fallback: typeof entry.fallback === 'function' ? entry.fallback : null,
      })
    } else if (id === 'preview' && typeof panel?.file === 'string' && panel.file !== '') {
      seen.add(id)
      out.push({
        id: 'preview',
        path: panel.file,
        line: panel.fileLine ?? null,
        sessionId: panel.fileSessionId ?? null,
        root: panel.fileRoot ?? null,
        fallback: typeof panel.fileFallback === 'function' ? panel.fileFallback : null,
      })
    }
  }
  return out
}

function previewBaseName(filePath) {
  return String(filePath).split(/[\\/]/).filter(Boolean).at(-1) || t('Preview')
}

function previewDisambiguatedLabel(filePath) {
  const parts = String(filePath).split(/[\\/]/).filter(Boolean)
  if (parts.length <= 1) return parts[0] || t('Preview')
  return parts.slice(-2).join('/')
}

function openTabIds(panel) {
  if (!panel || typeof panel !== 'object') return []
  if (Array.isArray(panel.tabs)) return panel.tabs.filter(id => typeof id === 'string' && id !== '')
  return typeof panel.tab === 'string' && panel.tab !== '' ? [panel.tab] : []
}

/**
 * Builds the ordered workspace tab descriptors rendered in unified `BotPanel`'s tab strip.
 * Supports multiple preview tabs (with basename disambiguation) and closable plugin tabs
 * (unopened plugin tabs are omitted from the strip and exposed via the `+` menu instead).
 */
export function buildWorkspaceTabs(panel, pluginEntries = []) {
  const plugins = resolvePluginTabs(pluginEntries)
  const pluginById = new Map(plugins.map(tab => [tab.id, tab]))
  const previewEntries = resolveOpenPreviews(panel)
  const previewById = new Map(previewEntries.map(entry => [entry.id, entry]))
  const nameCounts = new Map()
  for (const entry of previewEntries) {
    const base = previewBaseName(entry.path)
    nameCounts.set(base, (nameCounts.get(base) ?? 0) + 1)
  }
  const tabs = []
  const seen = new Set()
  for (const id of openTabIds(panel)) {
    if (seen.has(id)) continue
    if (id === 'files') {
      seen.add(id)
      tabs.push({ id: 'files', label: t('Files'), icon: FolderIcon, closable: true })
    } else if (previewById.has(id)) {
      seen.add(id)
      const entry = previewById.get(id)
      const base = previewBaseName(entry.path)
      const label = (nameCounts.get(base) ?? 0) > 1 ? previewDisambiguatedLabel(entry.path) : base
      tabs.push({ id, label, title: entry.path, icon: FileIcon, closable: true })
    } else if (id === 'changes' && panel?.changes) {
      seen.add(id)
      tabs.push({ id: 'changes', label: t('Changes'), icon: DiffIcon, closable: true })
    } else if (id === 'terminal') {
      seen.add(id)
      tabs.push({ id: 'terminal', label: t('Terminal'), icon: TerminalIcon, closable: true })
    } else if (pluginById.has(id)) {
      seen.add(id)
      const plugin = pluginById.get(id)
      tabs.push({ id: plugin.id, label: plugin.label, icon: plugin.icon, closable: true })
    }
  }
  return tabs
}

function FileTreeRow({ entry, menuOpen, onContextMenu, children, ...row }) {
  const openHere = (event, toggle = false) => {
    const trigger = event.currentTarget
    const rect = trigger?.getBoundingClientRect?.()
    onContextMenu(entry, rect?.left ?? 16, (rect?.bottom ?? 12) + 4, trigger, toggle)
  }
  const openAtPointer = (event) => {
    event.preventDefault()
    event.stopPropagation()
    onContextMenu(entry, event.clientX, event.clientY, event.currentTarget)
  }
  return h('div', { className: 'dsb-ft-entry', role: 'presentation' },
    h('button', {
      type: 'button',
      role: 'treeitem',
      'data-tree-path': entry.path,
      'data-path': entry.path,
      'data-menu-open': menuOpen || undefined,
      'aria-label': entry.name,
      onContextMenu: openAtPointer,
      onKeyDown: event => {
        if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
          event.preventDefault()
          openHere(event)
        }
      },
      ...row,
    }, children),
    h('button', {
      type: 'button',
      className: 'bt-icon-btn dsb-ft-more',
      'aria-label': `${t('Actions')}: ${entry.name}`,
      'aria-haspopup': 'menu',
      'aria-expanded': menuOpen,
      onContextMenu: openAtPointer,
      onClick: event => openHere(event, true),
      onKeyDown: event => {
        if (event.key !== 'ArrowDown' || menuOpen) return
        event.preventDefault()
        event.stopPropagation()
        openHere(event)
      },
    }, h(DotsIcon)))
}

function TreeBranch({
  entries,
  depth,
  ancestors,
  expanded,
  childrenByPath,
  loadingDirs,
  truncatedDirs,
  directoryErrors,
  selectedPath,
  highlightedDir,
  menuPath,
  filter,
  sessionId = '',
  rootPath = '',
  allowNativeDrag = true,
  onToggleDir,
  onRetryDir,
  onSelectFile,
  onContextMenu,
}) {
  if (depth >= MAX_TREE_DEPTH) return []
  const needle = filter.trim().toLowerCase()
  const rows = []
  const indent = Math.min(depth, 6) * 14
  const canDragOut = Boolean(allowNativeDrag && rootPath && typeof window !== 'undefined' && typeof window.dsBotApp?.startDrag === 'function')
  const startDragPath = (event, relPath) => {
    if (!canDragOut) return
    event.preventDefault()
    window.dsBotApp.startDrag({ sessionId: sessionId ?? '', path: relPath, expectedRoot: rootPath })
  }
  for (const entry of entries) {
    if (entry.kind === 'dir') {
      const path = entry.path
      const isCyclic = ancestors.has(path)
      const isOpen = !isCyclic && expanded.has(path)
      const subEntries = childrenByPath[path]
      const matchesSelf = needle === '' || entry.name.toLowerCase().includes(needle)
      let childRows = []
      if (isOpen && Array.isArray(subEntries)) {
        const nextAncestors = new Set(ancestors)
        nextAncestors.add(path)
        childRows = TreeBranch({
          entries: subEntries,
          depth: depth + 1,
          ancestors: nextAncestors,
          expanded,
          childrenByPath,
          loadingDirs,
          truncatedDirs,
          directoryErrors,
          selectedPath,
          highlightedDir,
          menuPath,
          filter,
          sessionId,
          rootPath,
          allowNativeDrag,
          onToggleDir,
          onRetryDir,
          onSelectFile,
          onContextMenu,
        })
      }
      if (!matchesSelf && childRows.length === 0) continue
      rows.push(h(FileTreeRow, {
        key: `dir:${depth}:${path}:${entry.name}`,
        entry: isCyclic ? { ...entry, cyclic: true } : entry,
        menuOpen: menuPath === path,
        onContextMenu,
        className: 'dsb-ft-row is-dir',
        'data-revealed': highlightedDir === path ? '' : undefined,
        style: { paddingInlineStart: `${10 + indent}px` },
        'aria-level': depth + 1,
        'aria-busy': loadingDirs.has(path) || undefined,
        'aria-expanded': isCyclic ? undefined : isOpen,
        draggable: canDragOut || undefined,
        onDragStart: canDragOut ? (event => startDragPath(event, path)) : undefined,
        onClick: () => { if (!isCyclic) onToggleDir(path) },
      },
      h('span', { className: 'dsb-ft-chev', 'data-open': isOpen || undefined, 'aria-hidden': true }, h(ChevronRightIcon)),
      h('span', { className: 'dsb-ft-ico', 'data-kind': 'folder', 'aria-hidden': true }, h(FolderIcon)),
      h('span', { className: 'dsb-ft-name', title: path }, entry.name),
      loadingDirs.has(path) ? h('span', { className: 'dsb-ft-loading' }, t('Loading…')) : null))
      if (isOpen && directoryErrors.has(path)) {
        rows.push(h('div', {
          key: `error:${depth}:${path}`,
          className: 'dsb-ft-branch-error',
          'data-tree-error': path,
          style: { paddingInlineStart: `${26 + indent}px` },
        },
        h('span', { role: 'alert' }, directoryErrors.get(path)),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: loadingDirs.has(path),
          'aria-label': `${t('Retry')}: ${entry.name}`, onClick: () => onRetryDir(path) }, t('Retry'))))
      }
      if (isOpen && childRows.length > 0) rows.push(...childRows)
      if (isOpen && truncatedDirs?.has(path)) {
        rows.push(h('div', {
          key: `trunc:${depth}:${path}`,
          className: 'dsb-pv-note',
          style: { paddingInlineStart: `${26 + indent}px` },
        }, t('Showing first {count} entries', { count: 500 })))
      }
    } else {
      if (needle !== '' && !entry.name.toLowerCase().includes(needle) && !entry.path.toLowerCase().includes(needle)) continue
      rows.push(h(FileTreeRow, {
        key: `file:${depth}:${entry.path}:${entry.name}`,
        entry,
        menuOpen: menuPath === entry.path,
        onContextMenu,
        className: 'dsb-ft-row is-file',
        style: { paddingInlineStart: `${26 + indent}px` },
        'aria-level': depth + 1,
        'aria-current': selectedPath === entry.path ? 'true' : undefined,
        'aria-disabled': onSelectFile ? undefined : true,
        draggable: canDragOut || undefined,
        onDragStart: canDragOut ? (event => startDragPath(event, entry.path)) : undefined,
        onClick: onSelectFile ? () => onSelectFile(entry.path) : undefined,
      },
      h('span', { className: 'dsb-ft-ico', 'data-kind': fileKind(entry.name), 'aria-hidden': true }, h(FileIcon)),
      h('span', { className: 'dsb-ft-name', title: entry.path }, entry.name),
      Number.isFinite(entry.size) ? h('span', { className: 'dsb-ft-meta' }, fileSizeText(entry.size)) : null))
    }
  }
  return rows
}

const WINDOWS_DRIVE_ABS_RE = /^[A-Za-z]:(?:\/|$)/
const REVEAL_HIGHLIGHT_MS = 1800

function hasEscapingDotDot(relPath) {
  let depth = 0
  for (const seg of relPath.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      depth -= 1
      if (depth < 0) return true
    } else {
      depth += 1
    }
  }
  return false
}

function collapseRelativeSegments(relPath) {
  const out = []
  for (const seg of relPath.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (out.length === 0) return null
      out.pop()
    } else {
      out.push(seg)
    }
  }
  return out.join('/')
}

function normalizeFsPath(value) {
  if (typeof value !== 'string') return ''
  const s = value.trim().replace(/\\/g, '/')
  if (s === '') return ''
  if (/^\/+$/.test(s)) return '/'
  if (/^[A-Za-z]:\/+$/.test(s)) return `${s.slice(0, 2)}/`
  return s.replace(/\/+$/, '')
}

/**
 * Resolves a folder reveal target against the workspace root.
 * Returns `{ status: 'ok', path }` (workspace-relative path, `''` for root)
 * or `{ status: 'outside', raw }` when an absolute path or `..` traversal escapes the root.
 */
export function normalizeRevealPath(raw, rootPath) {
  if (typeof raw !== 'string') return { status: 'ok', path: '' }
  const p = normalizeFsPath(raw)
  if (p === '' || p === '.') return { status: 'ok', path: '' }

  const isWinAbs = WINDOWS_DRIVE_ABS_RE.test(p)
  const isPosixAbs = p.startsWith('/')
  if (isWinAbs || isPosixAbs) {
    const normRoot = normalizeFsPath(rootPath)
    if (normRoot === '') return { status: 'outside', raw: p }
    const caseInsensitive = isWinAbs || WINDOWS_DRIVE_ABS_RE.test(normRoot)
    const cmpPath = caseInsensitive ? p.toLowerCase() : p
    const cmpRoot = caseInsensitive ? normRoot.toLowerCase() : normRoot
    const rootPrefix = cmpRoot.endsWith('/') ? cmpRoot : `${cmpRoot}/`
    if (cmpPath !== cmpRoot && !cmpPath.startsWith(rootPrefix)) {
      return { status: 'outside', raw: p }
    }
    const remainder = p.slice(normRoot.length).replace(/^\/+/, '')
    if (remainder === '') return { status: 'ok', path: '' }
    const collapsed = collapseRelativeSegments(remainder)
    return collapsed === null ? { status: 'outside', raw: p } : { status: 'ok', path: collapsed }
  }

  if (hasEscapingDotDot(p)) return { status: 'outside', raw: p }
  const collapsed = collapseRelativeSegments(p)
  return collapsed === null ? { status: 'outside', raw: p } : { status: 'ok', path: collapsed }
}

function FileTreeContextMenu({ menu, expanded, isSearchMode = false, openApps = [], defaultAppId = null, onOpen, onToggleDir, onOpenSearchDir = null, onReveal, onOpenDefault, onOpenInApp, onCopyPath, onCopyRelativePath, onClose }) {
  const open = Boolean(menu)
  const [shown, leaving] = useLinger(open, 120)
  const lastMenuRef = useRef(menu)
  if (menu) lastMenuRef.current = menu
  const activeMenu = menu ?? lastMenuRef.current

  const ref = useRef(null)
  const triggerRef = useRef(null)
  const [place, setPlace] = useState(() => ({ left: activeMenu?.x ?? 16, top: activeMenu?.y ?? 16 }))
  const tick = useViewport(shown)

  useLayoutEffect(() => {
    if (!open) return
    triggerRef.current = menu?.trigger ?? (typeof document === 'undefined' ? null : document.activeElement)
    ref.current?.querySelector?.('[role="menuitem"]')?.focus?.({ preventScroll: true })
  }, [open, menu])

  const closeWithFocus = useCallback(() => {
    const prev = triggerRef.current
    onClose()
    if (prev && prev.isConnected !== false && typeof prev.focus === 'function') {
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => prev.focus({ preventScroll: true }))
      else prev.focus({ preventScroll: true })
    }
  }, [onClose])

  useEscape(closeWithFocus, open, { priority: ESCAPE_PRIORITY.MENU })

  useEffect(() => {
    if (!open) return undefined
    const onDown = (event) => {
      if (!ref.current?.contains?.(event.target) && !triggerRef.current?.contains?.(event.target)) onClose()
    }
    const onKey = (event) => {
      if (event.key === 'Tab' && ref.current?.contains?.(document.activeElement)) {
        triggerRef.current?.focus?.({ preventScroll: true })
        onClose()
        return
      }
      stepMenuFocus(ref.current, event, triggerRef.current)
    }
    window.addEventListener('pointerdown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', onDown)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open, onClose])

  useLayoutEffect(() => {
    if (!shown || !activeMenu) return
    const box = ref.current?.getBoundingClientRect?.()
    if (!box) {
      setPlace({ left: activeMenu.x, top: activeMenu.y })
      return
    }
    const maxHeight = Math.max(0, viewBottom() - 16)
    setPlace({
      left: Math.max(8, Math.min(activeMenu.x, window.innerWidth - box.width - 8)),
      top: Math.max(8, Math.min(activeMenu.y, viewBottom() - Math.min(maxHeight, box.height) - 8)),
      maxHeight,
    })
  }, [shown, activeMenu, tick])

  if (!shown || !activeMenu) return null
  const entry = activeMenu.entry
  const isDir = entry.kind === 'dir'
  const isOpen = isDir && expanded.has(entry.path)
  const run = fn => () => { closeWithFocus(); fn() }

  const appItems = openApps.length > 0 && typeof onOpenInApp === 'function'
    ? [
        { sep: true },
        ...openApps.map(app => ({
          key: `app:${app.id}`,
          icon: app.category === 'terminal' ? TerminalIcon : OpenExternalIcon,
          label: t('Open in {app}', { app: app.name }),
          checked: app.id === defaultAppId,
          onClick: run(() => onOpenInApp(app.id, entry.path, activeMenu.root, entry.kind)),
        })),
      ]
    : []

  const items = isDir
    ? [
        isSearchMode && onOpenSearchDir
          ? { key: 'open-in-tree', icon: FolderIcon, label: t('Open'), onClick: run(() => onOpenSearchDir(entry.path)) }
          : (!entry.cyclic ? { key: 'toggle', icon: ChevronRightIcon, label: isOpen ? t('Collapse') : t('Expand'), onClick: run(() => onToggleDir(entry.path)) } : null),
        ...(onReveal ? [{ key: 'reveal', icon: FolderIcon, label: t('Show in folder'), onClick: run(() => onReveal(entry.path, activeMenu.root)) }] : []),
        ...appItems,
        { sep: true },
        { key: 'copy-path', icon: CopyIcon, label: t('Copy path'), onClick: run(() => onCopyPath(entry.path, activeMenu.root)) },
        { key: 'copy-rel', icon: CopyIcon, label: t('Copy relative path'), onClick: run(() => onCopyRelativePath(entry.path)) },
      ]
    : [
        ...(onOpen ? [{ key: 'open', icon: FileIcon, label: t('Open'), onClick: run(() => onOpen(entry.path)) }] : []),
        ...(onReveal ? [{ key: 'reveal', icon: FolderIcon, label: t('Show in folder'), onClick: run(() => onReveal(entry.path, activeMenu.root)) }] : []),
        ...(onOpenDefault ? [{ key: 'open-app', icon: OpenExternalIcon, label: t('Open in default app'), onClick: run(() => onOpenDefault(entry.path, activeMenu.root)) }] : []),
        ...appItems,
        { sep: true },
        { key: 'copy-path', icon: CopyIcon, label: t('Copy path'), onClick: run(() => onCopyPath(entry.path, activeMenu.root)) },
        { key: 'copy-rel', icon: CopyIcon, label: t('Copy relative path'), onClick: run(() => onCopyRelativePath(entry.path)) },
      ]

  const node = h('div', {
    ref,
    className: 'bt-menu dsb-ft-menu',
    role: 'menu',
    'aria-label': entry.name,
    'data-leaving': leaving ? '' : undefined,
    inert: leaving || undefined,
    style: place,
  },
  items.filter(Boolean).filter((item, idx, visibleItems) => !item.sep || (
    idx > 0 && idx < visibleItems.length - 1 && !visibleItems[idx - 1].sep
  )).map((item, idx) => (item.sep
    ? h('div', { key: `sep:${idx}`, className: 'bt-menu-sep', role: 'separator' })
    : h('button', {
      key: item.key,
      type: 'button',
      role: 'menuitem',
      className: 'bt-menu-item',
      'data-ft-action': item.key,
      'data-default': item.checked ? '' : undefined,
      onClick: item.onClick,
    },
    h(item.icon),
    h('span', { className: item.checked !== undefined ? 'dsb-ft-openapp-item-name' : undefined }, item.label),
    item.checked ? h(CheckIcon) : null))))

  const target = typeof document !== 'undefined' && document?.body ? document.body : null
  return target ? createPortal(node, target) : node
}

function OpenInAppMenu({ open, anchorRef, apps, defaultAppId, onSelect, onClose }) {
  const [shown, leaving] = useLinger(open, 120)
  const menuRef = useRef(null)
  const [place, setPlace] = useState({ left: 16, top: 16, maxHeight: 320 })
  const tick = useViewport(shown)

  useEscape(onClose, open, { priority: ESCAPE_PRIORITY.MENU })

  useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined
    const down = (event) => {
      if (menuRef.current?.contains?.(event.target)) return
      if (anchorRef?.current?.contains?.(event.target)) return
      onClose()
    }
    const key = (event) => {
      if (event.key === 'Tab') { onClose(); return }
      if (stepMenuFocus(menuRef.current, event)) event.preventDefault()
    }
    document.addEventListener?.('pointerdown', down, true)
    document.addEventListener?.('keydown', key)
    return () => {
      document.removeEventListener?.('pointerdown', down, true)
      document.removeEventListener?.('keydown', key)
    }
  }, [open, anchorRef, onClose])

  useEffect(() => {
    if (!open) return undefined
    const raf = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(() => { menuRef.current?.querySelector?.('[role="menuitem"]')?.focus?.() })
      : null
    return () => {
      if (raf !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
      anchorRef?.current?.focus?.()
    }
  }, [open, anchorRef])

  useLayoutEffect(() => {
    if (!shown) return
    const trigger = anchorRef?.current?.getBoundingClientRect?.()
    const box = menuRef.current?.getBoundingClientRect?.()
    const vw = typeof window !== 'undefined' ? window.innerWidth : 800
    const vh = viewBottom()
    const width = box?.width || 196
    const rawHeight = box?.height || Math.min(320, Math.max(44, apps.length * 34 + 12))
    const margin = 8
    const anchorRight = trigger?.right ?? (vw - margin)
    const anchorBottom = trigger?.bottom ?? 48
    const anchorTop = trigger?.top ?? 20
    const spaceBelow = Math.max(0, vh - anchorBottom - 4 - margin)
    const spaceAbove = Math.max(0, anchorTop - 4 - margin)
    const openUp = rawHeight > spaceBelow && spaceAbove > spaceBelow
    const maxHeight = Math.max(80, Math.min(360, openUp ? spaceAbove : spaceBelow))
    const renderedHeight = Math.min(rawHeight, maxHeight)
    const top = openUp
      ? Math.max(margin, anchorTop - 4 - renderedHeight)
      : Math.max(margin, Math.min(anchorBottom + 4, vh - renderedHeight - margin))
    const left = Math.max(margin, Math.min(anchorRight - width, vw - width - margin))
    setPlace({ left, top, maxHeight })
  }, [shown, anchorRef, apps.length, tick])

  if (!shown || apps.length === 0) return null

  const node = h('div', {
    ref: menuRef,
    className: 'bt-menu dsb-ft-openapp-menu',
    role: 'menu',
    'aria-label': t('Open in app'),
    'data-leaving': leaving ? '' : undefined,
    style: place,
  },
  apps.map(app => h('button', {
    key: app.id,
    type: 'button',
    role: 'menuitem',
    className: 'bt-menu-item',
    'data-app-id': app.id,
    onClick: () => onSelect(app.id),
  },
  h('span', { className: 'dsb-ft-openapp-item-name' }, app.name),
  app.id === defaultAppId ? h(CheckIcon) : null)))

  const target = typeof document !== 'undefined' && document?.body ? document.body : null
  return target ? createPortal(node, target) : node
}

const AUTO_REFRESH_STORAGE_KEY = 'dsb.preview.autoRefresh'

function readSavedAutoRefresh() {
  try { return globalThis.localStorage?.getItem(AUTO_REFRESH_STORAGE_KEY) === '1' } catch { return false }
}

function writeSavedAutoRefresh(value) {
  try { globalThis.localStorage?.setItem(AUTO_REFRESH_STORAGE_KEY, value ? '1' : '0') } catch { /* ignore storage errors */ }
}

function parentRelDir(relPath) {
  if (typeof relPath !== 'string' || relPath === '') return ''
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const slash = norm.lastIndexOf('/')
  return slash > 0 ? norm.slice(0, slash) : ''
}

function navigateFileRows(event) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  const row = event.target.closest('[role="treeitem"]')
  if (!row) return
  const rows = Array.from(event.currentTarget.querySelectorAll('[role="treeitem"]'))
  const index = rows.indexOf(row)
  const level = Number(row.getAttribute('aria-level') || 1)
  const expanded = row.getAttribute('aria-expanded')
  let target
  switch (event.key) {
    case 'ArrowDown': target = rows[index + 1]; break
    case 'ArrowUp': target = rows[index - 1]; break
    case 'Home': target = rows[0]; break
    case 'End': target = rows.at(-1); break
    case 'ArrowRight':
      if (expanded === 'false') row.click()
      else if (expanded === 'true' && Number(rows[index + 1]?.getAttribute('aria-level')) > level) target = rows[index + 1]
      break
    case 'ArrowLeft':
      if (expanded === 'true') row.click()
      else if (level > 1) target = rows.slice(0, index).findLast(item => Number(item.getAttribute('aria-level')) < level)
      break
    default: return
  }
  event.preventDefault()
  target?.focus()
}

function resolvePreviewRelPath(entry, fileState, activeWatchRoot) {
  const loaded = fileState?.path === entry?.path && typeof fileState?.data?.path === 'string'
    ? fileState.data.path
    : ''
  if (loaded !== '') return loaded.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const raw = typeof entry?.path === 'string' ? entry.path : ''
  if (raw === '') return ''
  const norm = normalizeRevealPath(raw, entry?.root || activeWatchRoot || '')
  return norm.status === 'ok' ? norm.path : ''
}

function previewMatchesChange(entry, changeData, activeWatchRoot, fileState = null) {
  if (!entry?.path || !changeData) return false
  const entryRoot = fileState?.data?.root || entry.root || activeWatchRoot || ''
  if (changeData.root && entryRoot && changeData.root !== entryRoot) return false
  if (changeData.overflow === true) return true
  const paths = Array.isArray(changeData.paths) ? changeData.paths : []
  if (paths.length === 0) return true
  const normTarget = resolvePreviewRelPath(entry, fileState, changeData.root || activeWatchRoot)
  if (normTarget === '') return false
  const targetParent = parentRelDir(normTarget)
  for (const raw of paths) {
    const p = String(raw ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (p === '' || p === normTarget || (targetParent !== '' && p === targetParent)) return true
  }
  return false
}

function searchIncompleteMessage(searchState) {
  if (searchState.cancelled) return t('Search cancelled — showing partial results')
  const reasons = Array.isArray(searchState.incompleteReasons) ? searchState.incompleteReasons : []
  if (reasons.includes('permission') || reasons.includes('unreadable')) {
    return t('Some folders could not be read — results may be incomplete')
  }
  return t('Results may be incomplete')
}

function FileTree({ sessionId, feed, actions, selectedPath, revealDir = null, revealNonce = 0, onOpenFile, active = true, taskScope = null, fileControls = null, readOnly = false }) {
  const request = taskScope?.request ?? call
  const canSearch = !taskScope || taskScope.can('workspace-search')
  const canWatch = !taskScope || taskScope.can('workspace-watch')
  const canOpen = !readOnly && (!taskScope || (taskScope.local && taskScope.can('workspace-open')))
  const [rootInfo, setRootInfo] = useState({ root: '', rootName: '', missing: false, truncated: false })
  const [childrenByPath, setChildrenByPath] = useState({})
  const [truncatedDirs, setTruncatedDirs] = useState(() => new Set())
  const [directoryErrors, setDirectoryErrors] = useState(() => new Map())
  const [expanded, setExpanded] = useState(() => new Set())
  const [loadingDirs, setLoadingDirs] = useState(() => new Set())
  const [localIncludeHidden, setLocalIncludeHidden] = useState(false)
  const [localFilter, setLocalFilter] = useState('')
  const includeHidden = fileControls?.includeHidden ?? localIncludeHidden
  const setIncludeHidden = fileControls?.setIncludeHidden ?? setLocalIncludeHidden
  const filter = canSearch ? (fileControls ? fileControls.filter ?? '' : localFilter) : ''
  const setFilter = fileControls?.setFilter ?? setLocalFilter
  const projectRefreshNonce = fileControls?.refreshNonce ?? 0
  const [searchRefreshNonce, setSearchRefreshNonce] = useState(0)
  const [searchState, setSearchState] = useState({
    query: '',
    entries: [],
    searching: false,
    done: true,
    cancelled: false,
    incomplete: false,
    incompleteReasons: [],
    error: '',
  })
  const [highlightedDir, setHighlightedDir] = useState(null)
  const [revealNotice, setRevealNotice] = useState('')
  const [error, setError] = useState('')
  const [menu, setMenu] = useState(null)
  const [openApps, setOpenApps] = useState([])
  const [dirDefaults, setDirDefaults] = useState(() => ({}))
  const [appMenuOpen, setAppMenuOpen] = useState(false)
  const appMenuRef = useRef(null)
  const genRef = useRef(0)
  const directoryRequests = useRef(new Map())
  const searchRunRef = useRef(0)
  const searchAbortRef = useRef(null)
  const searchIdRef = useRef(null)
  const listRef = useRef(null)
  const handledRevealNonceRef = useRef(0)
  const pendingHiddenRevealRef = useRef(null)
  const highlightTimerRef = useRef(null)
  const watchIdRef = useRef(null)
  const watchRecursiveRef = useRef(true)
  const syncedDirsKeyRef = useRef('')
  const prevSessionRef = useRef(sessionId)
  const prevActiveRef = useRef(active)
  const prevProjectRefresh = useRef(projectRefreshNonce)

  const rootPathRef = useRef('')
  rootPathRef.current = rootInfo.root
  const expandedRef = useRef(expanded)
  expandedRef.current = expanded

  const flashHighlightedDir = useCallback((dirPath) => {
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current)
      highlightTimerRef.current = null
    }
    setHighlightedDir(dirPath)
    if (dirPath !== null) {
      highlightTimerRef.current = setTimeout(() => {
        highlightTimerRef.current = null
        setHighlightedDir(cur => (cur === dirPath ? null : cur))
      }, REVEAL_HIGHLIGHT_MS)
    }
  }, [])

  useEffect(() => () => {
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current)
      highlightTimerRef.current = null
    }
  }, [])

  useLayoutEffect(() => () => {
    genRef.current += 1
    directoryRequests.current.clear()
  }, [sessionId, taskScope?.key])

  const loadDir = useCallback(async (dirPath, gen, { silent = false, hiddenOverride } = {}) => {
    const showHidden = hiddenOverride ?? includeHidden
    const token = Symbol()
    if (dirPath !== '') directoryRequests.current.set(dirPath, token)
    const currentRequest = () => genRef.current === gen && (dirPath === '' || directoryRequests.current.get(dirPath) === token)
    if (!silent) setLoadingDirs(current => new Set(current).add(dirPath))
    try {
      const expectedRoot = dirPath !== '' && rootPathRef.current ? rootPathRef.current : undefined
      const res = await request('workspace-list', { sessionId, path: dirPath, includeHidden: showHidden, ...(expectedRoot ? { expectedRoot } : {}) })
      if (!currentRequest()) return { ok: false }
      if (dirPath === '') {
        rootPathRef.current = res.root ?? ''
        setRootInfo({
          root: res.root ?? '',
          rootName: res.rootName ?? '',
          missing: res.missing === true,
          truncated: res.truncated === true,
        })
        setError('')
      } else {
        setTruncatedDirs((current) => {
          const isTrunc = res.truncated === true
          if (current.has(dirPath) === isTrunc) return current
          const next = new Set(current)
          if (isTrunc) next.add(dirPath)
          else next.delete(dirPath)
          return next
        })
        setDirectoryErrors(current => {
          if (!current.has(dirPath)) return current
          const next = new Map(current)
          next.delete(dirPath)
          return next
        })
      }
      setChildrenByPath(current => ({ ...current, [dirPath]: res.entries ?? [] }))
      return { ok: true, root: res.root ?? '', res }
    } catch (failure) {
      if (!currentRequest()) return { ok: false }
      const message = hostText(failure?.message ?? String(failure))
      if (dirPath === '') setError(message)
      else setDirectoryErrors(current => new Map(current).set(dirPath, message || t('Could not open folder')))
      return { ok: false, error: message, stale: failure?.code === 'bot/stale' }
    } finally {
      if (currentRequest()) {
        directoryRequests.current.delete(dirPath)
        setLoadingDirs((current) => {
          if (!current.has(dirPath)) return current
          const next = new Set(current)
          next.delete(dirPath)
          return next
        })
      }
    }
  }, [sessionId, includeHidden, request])

  const refreshTree = useCallback(async ({ silent = false, reset = false } = {}) => {
    const gen = ++genRef.current
    directoryRequests.current.clear()
    setLoadingDirs(current => current.size ? new Set() : current)
    const scrollTop = listRef.current?.scrollTop ?? 0
    const prevRoot = rootPathRef.current
    if (reset) {
      rootPathRef.current = ''
      expandedRef.current = new Set()
      setChildrenByPath({})
      setTruncatedDirs(new Set())
      setDirectoryErrors(new Map())
      setExpanded(new Set())
      flashHighlightedDir(null)
      setError('')
      await loadDir('', gen, { silent: false })
      return
    }
    const rootRes = await loadDir('', gen, { silent })
    if (genRef.current !== gen || !rootRes?.ok) return
    if (prevRoot && rootRes.root && rootRes.root !== prevRoot) {
      // Workspace root changed (e.g. working_directory moved); reset stale expanded paths.
      expandedRef.current = new Set()
      setExpanded(new Set())
      setTruncatedDirs(new Set())
      setDirectoryErrors(new Map())
      flashHighlightedDir(null)
      setChildrenByPath(current => (Object.hasOwn(current, '') ? { '': current[''] } : {}))
      return
    }
    // Drop cached listings of collapsed folders so reopening them never serves stale entries.
    const openDirs = [...expandedRef.current].sort((a, b) => a.split('/').length - b.split('/').length)
    setChildrenByPath((current) => {
      const next = {}
      if (Object.hasOwn(current, '')) next[''] = current['']
      for (const dir of openDirs) {
        if (Object.hasOwn(current, dir)) next[dir] = current[dir]
      }
      return next
    })
    if (openDirs.length > 0) {
      await Promise.all(openDirs.map(dir => loadDir(dir, gen, { silent: true })))
    }
    if (listRef.current && scrollTop > 0) {
      const el = listRef.current
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => { el.scrollTop = scrollTop })
      } else {
        el.scrollTop = scrollTop
      }
    }
  }, [loadDir, flashHighlightedDir])

  const refreshTreeRef = useRef(refreshTree)
  refreshTreeRef.current = refreshTree

  useEffect(() => {
    const sessionChanged = prevSessionRef.current !== sessionId
    prevSessionRef.current = sessionId
    if (prevProjectRefresh.current !== projectRefreshNonce) {
      prevProjectRefresh.current = projectRefreshNonce
      setRevealNotice('')
    }
    setMenu(null)
    void refreshTree({ silent: false, reset: sessionChanged })
  }, [sessionId, includeHidden, refreshTree, projectRefreshNonce])

  useEffect(() => {
    setRevealNotice('')
    pendingHiddenRevealRef.current = null
    setAppMenuOpen(false)
  }, [sessionId])

  // Load installed editors/terminals and workspace-root default when the Electron bridge is available.
  useEffect(() => {
    const bridge = typeof window !== 'undefined' ? window.dsBotApp?.openInApp : null
    if (!canOpen || taskScope || !bridge || typeof bridge.list !== 'function' || !rootInfo.root) {
      setOpenApps([])
      setDirDefaults({})
      return undefined
    }
    let alive = true
    setDirDefaults({})
    void bridge.list({ sessionId: sessionId ?? '', path: '', expectedRoot: rootInfo.root }).then((res) => {
      if (!alive) return
      setOpenApps(Array.isArray(res?.apps) ? res.apps : [])
      const rootDefault = typeof res?.defaultId === 'string' ? res.defaultId : null
      setDirDefaults(prev => ({ ...prev, '': rootDefault }))
    }).catch(() => {})
    return () => { alive = false }
  }, [sessionId, rootInfo.root, taskScope, canOpen])

  // Load the per-directory default app for the right-clicked entry's own folder (via Host canonicalization).
  const menuDirRel = menu?.entry
    ? (menu.entry.kind === 'dir' ? (menu.entry.path || '') : parentRelDir(menu.entry.path))
    : null
  useEffect(() => {
    if (!canOpen || taskScope || menuDirRel === null || menuDirRel === '') return undefined
    const bridge = typeof window !== 'undefined' ? window.dsBotApp?.openInApp : null
    const expectedRoot = menu?.root || rootInfo.root
    if (!bridge || typeof bridge.list !== 'function' || !expectedRoot) return undefined
    let alive = true
    void bridge.list({ sessionId: sessionId ?? '', path: menuDirRel, expectedRoot }).then((res) => {
      if (!alive) return
      const dirDefault = typeof res?.defaultId === 'string' ? res.defaultId : null
      setDirDefaults(prev => (prev[menuDirRel] === dirDefault ? prev : { ...prev, [menuDirRel]: dirDefault }))
    }).catch(() => {})
    return () => { alive = false }
  }, [menuDirRel, menu?.root, sessionId, rootInfo.root, taskScope, canOpen])

  // When returning from a hidden tab (e.g. Preview/Terminal), refresh once cleanly.
  useEffect(() => {
    const wasActive = prevActiveRef.current
    prevActiveRef.current = active
    if (!active) {
      setMenu(null)
      setAppMenuOpen(false)
      return
    }
    if (!wasActive) {
      void refreshTreeRef.current({ silent: true, reset: false })
    }
  }, [active])

  // Watch the active workspace folder while Files tab is visible; rebind on root changes,
  // renew the watch and refresh on unresumed SSE `hello` reconnects (e.g. after >30 s orphan
  // watch cleanup or Host restart), skip redundant reloads on resumed 6 s rotations, and release on unload.
  useEffect(() => {
    if (!active || !canWatch) return undefined
    let alive = true
    let activeWatchId = null
    let watchGen = 0
    watchIdRef.current = null
    watchRecursiveRef.current = true
    const registerWatch = () => {
      const myWatchGen = ++watchGen
      const initialDirs = [...expandedRef.current].sort()
      syncedDirsKeyRef.current = initialDirs.join('\0')
      void request('workspace-watch', {
        sessionId,
        dirs: initialDirs,
        ...(rootInfo.root ? { expectedRoot: rootInfo.root } : {}),
      })
        .then((res) => {
          if (!alive || myWatchGen !== watchGen) {
            if (res?.watchId) void request('workspace-unwatch', { watchId: res.watchId }).catch(() => {})
            return
          }
          const prevWatchId = activeWatchId
          activeWatchId = res?.watchId ?? null
          watchIdRef.current = activeWatchId
          watchRecursiveRef.current = res?.recursive === true
          if (prevWatchId && prevWatchId !== activeWatchId) {
            void request('workspace-unwatch', { watchId: prevWatchId }).catch(() => {})
          }
          // Sync folders expanded while the initial non-recursive watch request was still in flight.
          if (activeWatchId && !watchRecursiveRef.current) {
            const currentDirs = [...expandedRef.current].sort()
            const currentKey = currentDirs.join('\0')
            if (currentKey !== syncedDirsKeyRef.current) {
              syncedDirsKeyRef.current = currentKey
              void request('workspace-watch', {
                sessionId,
                watchId: activeWatchId,
                dirs: currentDirs,
              }).catch(() => {})
            }
          }
        })
        .catch(() => {})
    }
    registerWatch()

    const off = typeof feed?.on === 'function'
      ? feed.on((event, data) => {
        if (!alive) return
        if (event === 'hello') {
          if (data?.resumed !== true) {
            registerWatch()
            if (rootPathRef.current) void refreshTreeRef.current({ silent: true, reset: false })
          }
          return
        }
        if (event !== 'workspace-changed') return
        const ids = Array.isArray(data?.watchIds) ? data.watchIds : (data?.watchId ? [data.watchId] : [])
        if (taskScope && !taskScope.owns(data)
          && (data?.taskId || data?.environmentId || !activeWatchId || !ids.includes(activeWatchId))) return
        if (activeWatchId && ids.length > 0 && !ids.includes(activeWatchId)) return
        if (!activeWatchId && data?.root && rootPathRef.current && data.root !== rootPathRef.current) return
        void refreshTreeRef.current({ silent: true, reset: false })
      })
      : () => {}

    const onUnload = () => {
      const toClose = activeWatchId ?? watchIdRef.current
      if (!toClose || typeof fetch !== 'function') return
      try {
        void fetch('api/bot', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ endpoint: 'workspace-unwatch', payload: taskScope?.payload('workspace-unwatch', { watchId: toClose }) ?? { watchId: toClose } }),
          keepalive: true,
        })
      } catch { /* unload best-effort */ }
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', onUnload)
      window.addEventListener('beforeunload', onUnload)
    }

    return () => {
      alive = false
      off()
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('pagehide', onUnload)
        window.removeEventListener('beforeunload', onUnload)
      }
      const toClose = activeWatchId ?? watchIdRef.current
      watchIdRef.current = null
      syncedDirsKeyRef.current = ''
      if (toClose) void request('workspace-unwatch', { watchId: toClose }).catch(() => {})
    }
  }, [sessionId, active, rootInfo.root, feed, taskScope, request, canWatch])

  // On platforms without recursive fs.watch (e.g. Linux), keep expanded directories registered with the watch.
  useEffect(() => {
    if (!active || watchRecursiveRef.current || !watchIdRef.current) return
    const currentDirs = [...expanded].sort()
    const currentKey = currentDirs.join('\0')
    if (currentKey === syncedDirsKeyRef.current) return
    syncedDirsKeyRef.current = currentKey
    void request('workspace-watch', {
      sessionId,
      watchId: watchIdRef.current,
      dirs: currentDirs,
    }).catch(() => {})
  }, [sessionId, active, expanded, request])

  // Reveal a referenced folder in the tree: consume each `revealNonce` once so later
  // Hide-dotfiles toggles never replay an old dotfolder reveal.
  useEffect(() => {
    let targetDir = null
    let usingPendingHidden = false
    if (pendingHiddenRevealRef.current !== null && includeHidden) {
      targetDir = pendingHiddenRevealRef.current
      pendingHiddenRevealRef.current = null
      usingPendingHidden = true
    } else if (revealNonce && revealDir !== null && revealNonce !== handledRevealNonceRef.current) {
      handledRevealNonceRef.current = revealNonce
      pendingHiddenRevealRef.current = null
      targetDir = revealDir
    } else {
      return undefined
    }

    let alive = true
    const run = async () => {
      setRevealNotice('')
      if (!rootPathRef.current) {
        let rootRes
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const stepGen = genRef.current
          rootRes = await loadDir('', stepGen)
          if (!alive) return
          if (rootRes.ok || genRef.current === stepGen) break
        }
        if (!rootRes?.ok && rootRes?.error) {
          setRevealNotice(rootRes.error)
          return
        }
      }
      const norm = normalizeRevealPath(targetDir, rootPathRef.current)
      setFilter('')
      if (norm.status === 'outside') {
        flashHighlightedDir(null)
        setRevealNotice(t('Path is outside the workspace folder: {path}', { path: targetDir }))
        return
      }
      const rel = norm.path
      if (rel === '') {
        flashHighlightedDir(null)
        return
      }
      const segments = rel.split('/').filter(Boolean)
      const needsHidden = segments.some(seg => seg.startsWith('.'))
      if (needsHidden && !includeHidden && !usingPendingHidden) {
        pendingHiddenRevealRef.current = targetDir
        setIncludeHidden(true)
        return
      }
      const prefixes = segments.map((_, idx) => segments.slice(0, idx + 1).join('/'))
      const nextExpanded = new Set(expandedRef.current)
      for (const p of prefixes) nextExpanded.add(p)
      expandedRef.current = nextExpanded
      setExpanded((current) => {
        const next = new Set(current)
        for (const p of prefixes) next.add(p)
        return next
      })
      for (const p of prefixes) {
        if (!alive) return
        let loaded
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const stepGen = genRef.current
          loaded = await loadDir(p, stepGen, { hiddenOverride: needsHidden ? true : undefined })
          if (!alive) return
          if (loaded.ok || genRef.current === stepGen) break
        }
        if (!loaded?.ok) {
          if (loaded?.stale && !taskScope) void refreshTreeRef.current({ silent: false, reset: false })
          flashHighlightedDir(null)
          return
        }
      }
      if (!alive) return
      flashHighlightedDir(rel)
      const scrollToRow = () => {
        const rows = listRef.current?.querySelectorAll?.('[data-tree-path]') ?? []
        for (const el of rows) {
          if (el.getAttribute('data-tree-path') === rel) {
            el.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
            break
          }
        }
      }
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(scrollToRow)
      else scrollToRow()
    }
    void run()
    return () => { alive = false }
  }, [revealDir, revealNonce, includeHidden, loadDir, flashHighlightedDir, setFilter, setIncludeHidden, taskScope])

  const retryDir = useCallback((dirPath) => {
    if (!expandedRef.current.has(dirPath)) return
    void loadDir(dirPath, genRef.current)
  }, [loadDir])

  const toggleDir = useCallback((dirPath) => {
    setRevealNotice('')
    const isOpen = expandedRef.current.has(dirPath)
    const nextExpanded = new Set(expandedRef.current)
    if (isOpen) nextExpanded.delete(dirPath)
    else nextExpanded.add(dirPath)
    expandedRef.current = nextExpanded
    setExpanded((current) => {
      const next = new Set(current)
      if (isOpen) next.delete(dirPath)
      else next.add(dirPath)
      return next
    })
    if (!isOpen) {
      const hasCached = Object.hasOwn(childrenByPath, dirPath)
      void loadDir(dirPath, genRef.current, { silent: hasCached }).then((res) => {
        if (res?.stale && !taskScope) void refreshTree({ silent: false, reset: false })
      })
    }
  }, [childrenByPath, loadDir, refreshTree, taskScope])

  const cancelActiveSearch = useCallback((markCancelled = false) => {
    searchRunRef.current += 1
    if (searchAbortRef.current) {
      searchAbortRef.current.abort()
      searchAbortRef.current = null
    }
    const sid = searchIdRef.current
    searchIdRef.current = null
    if (sid) {
      void request('workspace-search', { sessionId, searchId: sid, cancel: true }).catch(() => {})
    }
    if (markCancelled) {
      setSearchState(cur => (cur.searching
        ? { ...cur, searching: false, done: true, cancelled: true, incomplete: true, incompleteReasons: [...new Set([...cur.incompleteReasons, 'cancelled'])] }
        : cur))
    }
  }, [sessionId, request])

  // Full-workspace search via `workspace-search`: streams batches progressively without an
  // artificial match cap, respects `.gitignore`, reports incomplete results, and cancels cleanly.
  useEffect(() => {
    const trimmed = filter.trim()
    cancelActiveSearch(false)
    if (trimmed === '') {
      setSearchState({
        query: '',
        entries: [],
        searching: false,
        done: true,
        cancelled: false,
        incomplete: false,
        incompleteReasons: [],
        error: '',
      })
      return undefined
    }
    const runId = ++searchRunRef.current
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    searchAbortRef.current = controller
    setSearchState({
      query: trimmed,
      entries: [],
      searching: true,
      done: false,
      cancelled: false,
      incomplete: false,
      incompleteReasons: [],
      error: '',
    })

    const run = async () => {
      let nextSearchId = ''
      try {
        while (searchRunRef.current === runId) {
          const expectedRoot = rootPathRef.current || undefined
          const payload = nextSearchId
            ? { sessionId, searchId: nextSearchId, ...(expectedRoot ? { expectedRoot } : {}) }
            : { sessionId, query: trimmed, includeHidden, ...(expectedRoot ? { expectedRoot } : {}) }
          const res = await request('workspace-search', payload, controller?.signal)
          if (searchRunRef.current !== runId) {
            if (res?.searchId && !res.done) {
              void request('workspace-search', { sessionId, searchId: res.searchId, cancel: true }).catch(() => {})
            }
            return
          }
          const batchEntries = Array.isArray(res?.entries) ? res.entries : []
          const done = res?.done !== false
          nextSearchId = !done && typeof res?.searchId === 'string' ? res.searchId : ''
          searchIdRef.current = nextSearchId || null
          const reasons = Array.isArray(res?.incompleteReasons) ? res.incompleteReasons : []
          const incomplete = res?.incomplete === true || res?.truncated === true || reasons.length > 0
          setSearchState(cur => ({
            query: trimmed,
            entries: batchEntries.length > 0 ? [...cur.entries, ...batchEntries] : cur.entries,
            searching: !done,
            done,
            cancelled: res?.cancelled === true,
            incomplete: cur.incomplete || incomplete,
            incompleteReasons: reasons.length > 0 ? [...new Set([...cur.incompleteReasons, ...reasons])] : cur.incompleteReasons,
            error: '',
          }))
          if (done || nextSearchId === '') break
        }
      } catch (failure) {
        if (searchRunRef.current !== runId || failure?.name === 'AbortError') return
        setSearchState(cur => ({
          ...cur,
          searching: false,
          done: true,
          error: hostText(failure?.message ?? String(failure)),
        }))
      } finally {
        if (searchRunRef.current === runId) {
          searchAbortRef.current = null
          searchIdRef.current = null
        }
      }
    }
    void run()
    return () => {
      if (searchRunRef.current === runId) {
        cancelActiveSearch(false)
      }
    }
  }, [filter, sessionId, includeHidden, rootInfo.root, searchRefreshNonce, projectRefreshNonce, cancelActiveSearch, request])

  const openFileTarget = useCallback((path) => {
    setRevealNotice('')
    onOpenFile?.(rootPathRef.current ? { path, root: rootPathRef.current } : path)
  }, [onOpenFile])

  const openSearchDir = useCallback((dirPath) => {
    setFilter('')
    actions?.revealFolder?.({ path: dirPath, sessionId })
  }, [actions, sessionId, setFilter])

  const runOpenAction = useCallback((path, action, capturedRoot) => {
    const expectedRoot = capturedRoot || rootPathRef.current || undefined
    if (!canOpen) return
    const gen = genRef.current
    void request('workspace-open', {
      sessionId,
      path,
      action,
      ...(expectedRoot ? { expectedRoot } : {}),
    }).catch((failure) => {
      if (genRef.current !== gen) return
      if (!taskScope && failure?.code === 'bot/stale') {
        void refreshTreeRef.current({ silent: false, reset: false })
      }
      const msg = hostText(failure?.message ?? String(failure))
      if (!taskScope && actions?.reportError) actions.reportError(failure, 'workspace-open')
      else setRevealNotice(msg)
    })
  }, [sessionId, actions, request, taskScope, canOpen])

  const copyPath = useCallback((path, relativeOnly, capturedRoot) => {
    const text = relativeOnly ? path : joinDisplayPath(capturedRoot || rootPathRef.current, path)
    void writeClipboard(text).then((ok) => {
      if (ok) actions?.notice?.(relativeOnly ? t('Relative path copied') : t('Path copied'))
    })
  }, [actions])

  const openInAppTarget = useCallback((appId, relPath = '', capturedRoot = '', entryKind = 'dir') => {
    const bridge = typeof window !== 'undefined' ? window.dsBotApp?.openInApp : null
    if (!canOpen || taskScope || !bridge || typeof bridge.open !== 'function') return
    const root = capturedRoot || rootPathRef.current
    if (!root) return
    const targetDirRel = entryKind === 'dir' ? (relPath || '') : parentRelDir(relPath)
    setAppMenuOpen(false)
    void bridge.open(appId, { sessionId: sessionId ?? '', path: relPath || '', dirPath: '', expectedRoot: root }).then((res) => {
      const nextDefault = typeof res?.defaultId === 'string' ? res.defaultId : appId
      setDirDefaults(prev => (prev[targetDirRel] === nextDefault ? prev : { ...prev, [targetDirRel]: nextDefault }))
    }).catch((failure) => {
      const msg = hostText(failure?.message ?? String(failure))
      if (actions?.reportError) actions.reportError(failure, 'open-in-app')
      else setError(msg)
    })
  }, [sessionId, actions, taskScope, canOpen])

  const closeAppMenu = useCallback(() => setAppMenuOpen(false), [])
  const closeMenu = useCallback(() => setMenu(null), [])
  const showMenu = useCallback((entry, x, y, trigger, toggle) => {
    setMenu(current => toggle && current?.entry.path === entry.path
      ? null
      : { entry, x, y, trigger, root: rootPathRef.current })
  }, [])
  const rootDefaultAppId = dirDefaults[''] ?? null
  const defaultApp = openApps.find(app => app.id === rootDefaultAppId) ?? openApps[0] ?? null
  const menuDefaultAppId = menuDirRel !== null && Object.hasOwn(dirDefaults, menuDirRel)
    ? dirDefaults[menuDirRel]
    : (defaultApp?.id ?? null)

  const canDragOut = Boolean(canOpen && !taskScope && rootInfo.root && typeof window !== 'undefined' && typeof window.dsBotApp?.startDrag === 'function')
  const isSearchingMode = filter.trim() !== ''
  const normalizedSelection = normalizeRevealPath(selectedPath, rootInfo.root)
  const selectedRelativePath = normalizedSelection.status === 'ok' ? normalizedSelection.path : null
  const rootEntries = childrenByPath[''] ?? []
  const rows = isSearchingMode
    ? searchState.entries.map((entry) => {
      const isDir = entry.kind === 'dir'
      const parent = parentRelDir(entry.path)
      return h(FileTreeRow, {
        key: `sr:${entry.kind}:${entry.path}`,
        entry,
        menuOpen: menu?.entry?.path === entry.path,
        onContextMenu: showMenu,
        className: isDir ? 'dsb-ft-row is-dir is-search-hit' : 'dsb-ft-row is-file is-search-hit',
        'aria-current': !isDir && selectedRelativePath === entry.path ? 'true' : undefined,
        'aria-disabled': !isDir && !onOpenFile ? true : undefined,
        draggable: canDragOut || undefined,
        onDragStart: canDragOut ? ((event) => {
          event.preventDefault()
          window.dsBotApp.startDrag({ sessionId: sessionId ?? '', path: entry.path, expectedRoot: rootInfo.root })
        }) : undefined,
        onClick: isDir ? () => openSearchDir(entry.path) : onOpenFile ? () => openFileTarget(entry.path) : undefined,
      },
      h('span', { className: 'dsb-ft-ico', 'data-kind': isDir ? 'folder' : fileKind(entry.name), 'aria-hidden': true }, isDir ? h(FolderIcon) : h(FileIcon)),
      h('span', { className: 'dsb-ft-hit-text' },
        h('span', { className: 'dsb-ft-name', title: entry.path }, entry.name),
        parent ? h('span', { className: 'dsb-ft-sub', title: entry.path }, parent) : null),
      !isDir && Number.isFinite(entry.size) ? h('span', { className: 'dsb-ft-meta' }, fileSizeText(entry.size)) : null)
    })
    : TreeBranch({
      entries: rootEntries,
      depth: 0,
      ancestors: new Set(['']),
      expanded,
      childrenByPath,
      loadingDirs,
      truncatedDirs,
      directoryErrors,
      selectedPath: selectedRelativePath,
      highlightedDir,
      menuPath: menu?.entry?.path ?? null,
      filter: '',
      sessionId,
      rootPath: rootInfo.root,
      allowNativeDrag: canDragOut,
      onToggleDir: toggleDir,
      onRetryDir: retryDir,
      onSelectFile: onOpenFile ? openFileTarget : null,
      onContextMenu: showMenu,
    })

  return h('div', { className: 'dsb-ft' },
    !fileControls ? h('div', { className: 'dsb-ft-bar' },
      h('span', { className: 'dsb-ft-root', title: rootInfo.root }, rootInfo.rootName || t('Workspace')),
      h('div', { className: 'dsb-ft-actions' },
        defaultApp ? h('div', { className: 'dsb-ft-openapp' },
          h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm dsb-ft-openapp-btn',
            title: t('Open in {app}', { app: defaultApp.name }),
            onClick: () => openInAppTarget(defaultApp.id, '', rootInfo.root),
          }, h(OpenExternalIcon), h('span', { className: 'dsb-ft-openapp-label' }, defaultApp.name)),
          openApps.length > 1 ? h('button', {
            ref: appMenuRef,
            type: 'button',
            className: 'bt-icon-btn dsb-ft-openapp-caret',
            'aria-label': t('Open in app'),
            'aria-haspopup': 'menu',
            'aria-expanded': appMenuOpen,
            title: t('Open in app'),
            onClick: () => setAppMenuOpen(v => !v),
          }, h(ChevronDownIcon)) : null,
          h(OpenInAppMenu, {
            open: appMenuOpen && openApps.length > 1,
            anchorRef: appMenuRef,
            apps: openApps,
            defaultAppId: defaultApp.id,
            onSelect: appId => openInAppTarget(appId, '', rootInfo.root),
            onClose: closeAppMenu,
          })) : null,
        h('button', {
          type: 'button',
          className: 'bt-icon-btn dsb-ft-hidden-btn',
          'aria-pressed': includeHidden,
          'aria-label': includeHidden ? t('Hide dotfiles') : t('Show hidden'),
          title: includeHidden ? t('Hide dotfiles') : t('Show hidden'),
          onClick: () => {
            pendingHiddenRevealRef.current = null
            setRevealNotice('')
            setIncludeHidden(v => !v)
          },
        }, h(EyeIcon), h('span', { className: 'dsb-sr' }, includeHidden ? t('Hide dotfiles') : t('Show hidden'))),
        h('button', {
          type: 'button',
          className: 'bt-icon-btn',
          'aria-label': t('Refresh'),
          title: t('Refresh'),
          onClick: () => {
            setRevealNotice('')
            void refreshTree({ silent: false, reset: false })
            if (isSearchingMode) setSearchRefreshNonce(n => n + 1)
          },
        }, h(RefreshIcon)))) : null,
    canSearch && (!fileControls || fileControls.filter !== null) ? h('div', {
      className: 'dsb-ft-search',
      onKeyDown: fileControls && (event => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
        event.preventDefault()
        event.stopPropagation()
        fileControls.closeFilter()
      }),
    },
      h('span', { className: 'dsb-ft-search-ico', 'aria-hidden': true }, h(SearchIcon)),
      h('input', {
        ref: fileControls?.filterInput,
        type: 'search',
        className: 'dsb-ft-search-input',
        value: filter,
        placeholder: t('Filter files…'),
        'aria-label': t('Filter files…'),
        onChange: (event) => {
          setRevealNotice('')
          setFilter(event.target.value)
        },
      }),
      isSearchingMode && searchState.searching
        ? h('button', {
          type: 'button',
          className: 'dsb-ft-search-cancel',
          onClick: () => cancelActiveSearch(true),
        }, t('Cancel')) : null,
      fileControls ? h('button', {
        type: 'button', className: 'bt-icon-btn dsb-task-filter-close',
        'aria-label': text('Close file filter'), title: text('Close file filter'), onClick: fileControls.closeFilter,
      }, t('Close')) : null) : null,
    isSearchingMode && (searchState.searching || searchState.incomplete || searchState.entries.length > 0)
      ? h('div', { className: 'dsb-ft-search-status', role: 'status' },
        searchState.searching
          ? h('span', null, t('Searching…'))
          : h('span', null, searchState.entries.length === 1 ? t('1 match') : t('{count} matches', { count: searchState.entries.length })),
        searchState.incomplete
          ? h('span', { className: 'dsb-ft-search-incomplete' }, searchIncompleteMessage(searchState))
          : null)
      : null,
    revealNotice ? h('div', { className: 'dsb-rp-error dsb-ft-notice', role: 'alert' }, h('p', null, revealNotice)) : null,
    (isSearchingMode ? searchState.error : error) ? h('div', { className: 'dsb-rp-error', role: 'alert' }, h('p', null, isSearchingMode ? searchState.error : error))
      : rootInfo.missing ? h('div', { className: 'dsb-rp-empty' }, t('Workspace folder is empty'))
        : (isSearchingMode ? (searchState.searching && rows.length === 0) : (loadingDirs.has('') && rootEntries.length === 0))
          ? h('div', { className: 'dsb-rp-empty' }, isSearchingMode ? t('Searching…') : t('Loading…'))
          : rows.length === 0 ? h('div', { className: 'dsb-rp-empty' }, isSearchingMode ? t('No matching files') : t('Workspace folder is empty'))
            : h('div', { ref: listRef, className: 'dsb-ft-list', role: 'tree', 'aria-label': t('Files'), onKeyDown: navigateFileRows },
              rows,
              !isSearchingMode && rootInfo.truncated ? h('p', { className: 'dsb-pv-note' }, t('Showing first {count} entries', { count: 500 })) : null),
    h(FileTreeContextMenu, {
      menu,
      expanded,
      isSearchMode: isSearchingMode,
      openApps: canOpen ? openApps : [],
      defaultAppId: menuDefaultAppId,
      onOpen: onOpenFile ? openFileTarget : null,
      onToggleDir: toggleDir,
      onOpenSearchDir: openSearchDir,
      onReveal: canOpen ? (path, root) => runOpenAction(path, 'reveal', root) : null,
      onOpenDefault: canOpen ? (path, root) => runOpenAction(path, 'open', root) : null,
      onOpenInApp: openInAppTarget,
      onCopyPath: (path, root) => copyPath(path, false, root),
      onCopyRelativePath: path => copyPath(path, true),
      onClose: closeMenu,
    }))
}

/**
 * Inner workspace body mounted inside unified `BotPanel`'s `.bt-panel-workspace` view.
 * Keeps `FileTree`, open `FilePreview` tabs, `WorkspaceTerminal`, and opened plugin tabs
 * mounted while their tabs stay open so expanded folders, preview state, live PTY sessions,
 * and plugin state survive switching across Details, Side chat, Browser, and workspace tabs.
 */
export function WorkspaceTerminalPane({ resetKey, ...props }) {
  return h(SlotErrorBoundary, {
    slotName: 'workspace:terminal',
    resetKey,
    onError: () => { WorkspaceTerminal.reset?.() },
  },
  h(Suspense, { fallback: h('div', { className: 'dsb-rp-empty', role: 'status' }, t('Loading…')) },
    h(WorkspaceTerminal, props)))
}

export function WorkspacePaneBody({ sessionId, panel, team, registry = defaultSlots, readOnly = false, visible = true, terminalFocusNonce = 0, onConsumeTerminalFocus = null, taskScope = null, fileControls = null }) {
  const { actions, chat: feed } = team
  const request = taskScope?.request ?? call
  const canList = !taskScope || taskScope.can('workspace-list')
  const canRead = !taskScope || taskScope.can('workspace-read')
  const canWatch = !taskScope || taskScope.can('workspace-watch')
  const canChanges = !taskScope || taskScope.can('workspace-changes')
  const [fileStates, setFileStates] = useState({})
  const fileStatesRef = useRef(fileStates)
  fileStatesRef.current = fileStates
  const [autoRefresh, setAutoRefresh] = useState(readSavedAutoRefresh)
  const [mountedPluginIds, setMountedPluginIds] = useState(() => new Set())
  const pluginEntries = useSlotEntries(registry, RIGHT_PANE_TAB_SLOT)
  const fileReqsRef = useRef(new Map())
  const loadedKeysRef = useRef(new Map())
  const projectRefreshNonce = fileControls?.refreshNonce ?? 0
  const prevProjectRefresh = useRef(projectRefreshNonce)
  const autoRefreshRef = useRef(autoRefresh)
  autoRefreshRef.current = autoRefresh
  const previewWatchRootRef = useRef('')

  const openIds = useMemo(() => openTabIds(panel), [panel])
  const openSet = useMemo(() => new Set(openIds), [openIds])
  const previewEntries = useMemo(() => (canRead ? resolveOpenPreviews(panel) : []), [panel, canRead])
  const previewEntriesRef = useRef(previewEntries)
  previewEntriesRef.current = previewEntries
  const changes = panel?.changes ?? null
  const terminalNonce = panel?.terminalNonce ?? 0

  const hasFiles = openSet.has('files')
  const hasChanges = openSet.has('changes') && Boolean(changes)
  const hasTerminal = !taskScope && openSet.has('terminal')

  const pluginTabs = useMemo(() => resolvePluginTabs(pluginEntries), [pluginEntries])
  const pluginById = useMemo(() => new Map(pluginTabs.map(tab => [tab.id, tab])), [pluginTabs])
  const rawTab = panel?.tab ?? openIds[0] ?? null
  const activePreview = previewEntries.find(entry => entry.id === rawTab) ?? null
  const activeTab = isPreviewTabId(rawTab) && !activePreview
    ? (hasFiles ? 'files' : openIds.find(id => !isPreviewTabId(id) || previewEntries.some(e => e.id === id)) ?? null)
    : rawTab
  const activePlugin = pluginById.get(activeTab) ?? null
  const treeKey = taskScope?.key ?? sessionId
  const lastSelection = useRef(null)
  useLayoutEffect(() => {
    if (activePreview) lastSelection.current = { key: treeKey, path: activePreview.path }
  }, [treeKey, activePreview])
  const selectedFilePath = activePreview?.path
    ?? (lastSelection.current?.key === treeKey ? lastSelection.current?.path : null)
    ?? panel?.file ?? null

  const openWorkspaceFile = useCallback((path) => {
    actions.openFile?.(path)
  }, [actions])
  const consumeAutoOpenNonce = useCallback((nonce) => {
    actions.consumeTerminalNonce?.(nonce)
  }, [actions])

  const toggleAutoRefresh = useCallback(() => {
    setAutoRefresh((cur) => {
      const next = !cur
      writeSavedAutoRefresh(next)
      return next
    })
  }, [])

  const loadPreviewEntry = useCallback((entry, { silent = false, retry = false } = {}) => {
    const reqId = {}
    fileReqsRef.current.set(entry.id, reqId)
    const effectiveSessionId = entry.sessionId ?? sessionId
    const entryKey = `${effectiveSessionId ?? ''}:${entry.root ?? ''}:${entry.path}`
    loadedKeysRef.current.set(entry.id, entryKey)
    if (!silent) {
      setFileStates(current => ({
        ...current,
        [entry.id]: {
          key: entryKey,
          path: entry.path,
          data: current[entry.id]?.path === entry.path ? current[entry.id].data : null,
          loading: true,
          error: '',
          updated: false,
        },
      }))
    }
    const expectedRoot = !retry && entry.root ? entry.root : undefined
    void request('workspace-read', { sessionId: effectiveSessionId, path: entry.path, ...(expectedRoot ? { expectedRoot } : {}) })
      .then((res) => {
        if (fileReqsRef.current.get(entry.id) !== reqId) return
        if (res?.kind === 'dir') {
          actions.revealFolder?.({ path: res.path ?? entry.path, sessionId: effectiveSessionId })
          actions.closeWorkspaceTab?.(entry.id)
          return
        }
        setFileStates(current => ({
          ...current,
          [entry.id]: {
            key: entryKey,
            path: entry.path,
            data: res,
            loading: false,
            error: '',
            updated: false,
          },
        }))
      })
      .catch((failure) => {
        if (fileReqsRef.current.get(entry.id) !== reqId) return
        if (!taskScope && failure?.code === 'bot/refused' && entry.fallback !== null) {
          void Promise.resolve().then(() => entry.fallback()).catch(() => {
            actions.notice?.(t('Could not save this file'))
          })
          actions.closeWorkspaceTab?.(entry.id)
          return
        }
        setFileStates(current => ({
          ...current,
          [entry.id]: {
            key: entryKey,
            path: entry.path,
            data: silent ? (current[entry.id]?.data ?? null) : null,
            loading: false,
            error: hostText(failure?.message ?? String(failure)),
            updated: false,
          },
        }))
      })
  }, [sessionId, actions, taskScope, request])
  useLayoutEffect(() => () => {
    if (taskScope) fileReqsRef.current.clear()
  }, [taskScope])
  const loadPreviewEntryRef = useRef(loadPreviewEntry)
  loadPreviewEntryRef.current = loadPreviewEntry

  useEffect(() => {
    const refresh = prevProjectRefresh.current !== projectRefreshNonce
    prevProjectRefresh.current = projectRefreshNonce
    const activeIds = new Set(previewEntries.map(entry => entry.id))
    for (const id of [...loadedKeysRef.current.keys()]) {
      if (!activeIds.has(id)) {
        loadedKeysRef.current.delete(id)
        fileReqsRef.current.delete(id)
      }
    }
    setFileStates((current) => {
      const keys = Object.keys(current)
      if (keys.every(id => activeIds.has(id))) return current
      const next = {}
      for (const id of keys) if (activeIds.has(id)) next[id] = current[id]
      return next
    })
    for (const entry of previewEntries) {
      const effectiveSessionId = entry.sessionId ?? sessionId
      const entryKey = `${effectiveSessionId ?? ''}:${entry.root ?? ''}:${entry.path}`
      if (refresh || loadedKeysRef.current.get(entry.id) !== entryKey) {
        loadPreviewEntry(entry, { silent: false, retry: false })
      }
    }
  }, [previewEntries, sessionId, loadPreviewEntry, projectRefreshNonce])

  // Watch the active preview tab's workspace so external edits show "Updated · Reload"
  // or auto-refresh silently when enabled, even if the Files tab is hidden or closed.
  const activePreviewId = activePreview?.id ?? null
  const activePreviewPath = activePreview?.path ?? ''
  const activePreviewState = activePreviewId ? fileStates[activePreviewId] : null
  const activePreviewSessionId = activePreview?.sessionId ?? sessionId
  const activePreviewRoot = activePreviewState?.data?.root || activePreview?.root || ''
  const activePreviewRelPath = activePreview
    ? resolvePreviewRelPath(activePreview, activePreviewState, activePreviewRoot)
    : ''
  const activePreviewWatchParent = parentRelDir(activePreviewRelPath)
  useEffect(() => {
    if (!visible || !activePreviewId || !activePreviewPath || !canWatch) return undefined
    let alive = true
    let watchId = null
    let watchReq = 0
    const dirs = activePreviewWatchParent ? [activePreviewWatchParent] : []

    const previewDataChanged = (prev, next) => {
      if (!prev || !next) return Boolean(prev || next)
      if (prev.kind !== next.kind || prev.size !== next.size || prev.truncated !== next.truncated) return true
      if (typeof prev.text === 'string' || typeof next.text === 'string') return prev.text !== next.text
      if (typeof prev.base64 === 'string' || typeof next.base64 === 'string') return prev.base64 !== next.base64
      if (prev.sheets || next.sheets) return JSON.stringify(prev.sheets) !== JSON.stringify(next.sheets)
      return false
    }

    const registerWatch = () => {
      const req = ++watchReq
      const prevWatchId = watchId
      watchId = null
      if (prevWatchId) void request('workspace-unwatch', { watchId: prevWatchId }).catch(() => {})
      void request('workspace-watch', {
        sessionId: activePreviewSessionId,
        dirs,
        ...(activePreviewRoot ? { expectedRoot: activePreviewRoot } : {}),
      })
        .then((res) => {
          if (!alive || req !== watchReq) {
            if (res?.watchId) void request('workspace-unwatch', { watchId: res.watchId }).catch(() => {})
            return
          }
          watchId = res?.watchId ?? null
          previewWatchRootRef.current = res?.root ?? activePreviewRoot ?? ''
        })
        .catch(() => {})
    }
    registerWatch()

    const checkPreviewAfterReconnect = () => {
      const entry = previewEntriesRef.current.find(item => item.id === activePreviewId)
      if (!entry) return
      if (autoRefreshRef.current) {
        loadPreviewEntryRef.current(entry, { silent: true, retry: true })
        return
      }
      const prevState = fileStatesRef.current[entry.id]
      if (!prevState?.data || prevState.updated) return
      const effectiveSessionId = entry.sessionId ?? sessionId
      void request('workspace-read', { sessionId: effectiveSessionId, path: entry.path })
        .then((res) => {
          if (!alive) return
          const latest = fileStatesRef.current[entry.id]
          if (!latest?.data || latest.updated) return
          if (previewDataChanged(latest.data, res)) {
            setFileStates((current) => {
              const prev = current[entry.id]
              if (!prev || prev.updated) return current
              return { ...current, [entry.id]: { ...prev, updated: true } }
            })
          }
        })
        .catch(() => {
          if (!alive) return
          setFileStates((current) => {
            const prev = current[entry.id]
            if (!prev || prev.updated) return current
            return { ...current, [entry.id]: { ...prev, updated: true } }
          })
        })
    }

    const off = typeof feed?.on === 'function'
      ? feed.on((event, data) => {
        if (!alive) return
        if (event === 'hello') {
          if (data?.resumed !== true) {
            registerWatch()
            checkPreviewAfterReconnect()
          }
          return
        }
        if (event !== 'workspace-changed') return
        const ids = Array.isArray(data?.watchIds) ? data.watchIds : (data?.watchId ? [data.watchId] : [])
        if (taskScope && !taskScope.owns(data)
          && (data?.taskId || data?.environmentId || !watchId || !ids.includes(watchId))) return
        const entries = previewEntriesRef.current
        const states = fileStatesRef.current
        for (const entry of entries) {
          if (!previewMatchesChange(entry, data, previewWatchRootRef.current, states[entry.id])) continue
          if (autoRefreshRef.current) {
            loadPreviewEntryRef.current(entry, { silent: true, retry: true })
          } else {
            setFileStates((current) => {
              const prev = current[entry.id]
              if (!prev || prev.updated) return current
              return { ...current, [entry.id]: { ...prev, updated: true } }
            })
          }
        }
      })
      : () => {}

    return () => {
      alive = false
      watchReq += 1
      off()
      if (watchId) void request('workspace-unwatch', { watchId }).catch(() => {})
    }
  }, [visible, activePreviewId, activePreviewPath, activePreviewWatchParent, activePreviewSessionId, activePreviewRoot, sessionId, feed, canWatch, taskScope, request])

  // Lazily mount plugin tabs only once opened/activated, keep them mounted while open,
  // and unmount them as soon as their tab is closed or unregistered.
  useEffect(() => {
    setMountedPluginIds((current) => {
      let changed = false
      const next = new Set()
      for (const id of current) {
        if (openSet.has(id) && pluginById.has(id)) next.add(id)
        else changed = true
      }
      if (activePlugin && openSet.has(activePlugin.id) && !next.has(activePlugin.id)) {
        next.add(activePlugin.id)
        changed = true
      }
      return changed ? next : current
    })
  }, [activePlugin, openSet, pluginById])

  const mountedPlugins = useMemo(() => {
    const out = []
    const seen = new Set()
    for (const id of mountedPluginIds) {
      const plugin = pluginById.get(id)
      if (plugin && openSet.has(id) && !seen.has(id)) {
        seen.add(id)
        out.push(plugin)
      }
    }
    if (activePlugin && openSet.has(activePlugin.id) && !seen.has(activePlugin.id)) {
      out.push(activePlugin)
    }
    return out
  }, [mountedPluginIds, pluginById, openSet, activePlugin])

  // Notify terminal layout whenever the terminal pane becomes visible again after hiding.
  useEffect(() => {
    if (!visible || !hasTerminal || activeTab !== 'terminal') return undefined
    if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function' || typeof Event !== 'function') return undefined
    const fire = () => { window.dispatchEvent(new Event('resize')) }
    if (typeof requestAnimationFrame === 'function') {
      const raf = requestAnimationFrame(fire)
      return () => { if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf) }
    }
    fire()
    return undefined
  }, [visible, hasTerminal, activeTab])

  if (!panel && mountedPlugins.length === 0) return null

  return h('div', { className: 'dsb-ws-body' },
    hasFiles
      ? h('div', { className: 'dsb-ws-pane', hidden: !visible || activeTab !== 'files' },
        canList ? h(FileTree, {
          key: treeKey,
          sessionId,
          feed,
          actions,
          taskScope,
          fileControls,
          selectedPath: selectedFilePath,
          revealDir: panel?.revealDir ?? null,
          revealNonce: panel?.revealNonce ?? 0,
          onOpenFile: canRead ? openWorkspaceFile : null,
          active: visible && activeTab === 'files',
          readOnly,
        }) : h('div', { className: 'dsb-rp-empty', role: 'status' }, text('Files are unavailable for this task')))
      : null,
    previewEntries.map((entry) => {
      const state = fileStates[entry.id] ?? { data: null, loading: true, error: '', updated: false }
      return h('div', {
        key: entry.id,
        className: 'dsb-ws-pane',
        'data-preview-tab': entry.id,
        hidden: !visible || activeTab !== entry.id,
      },
      h(FilePreview, {
        tabbed: Boolean(taskScope),
        file: state.data,
        line: entry.line ?? null,
        lineNonce: entry.lineNonce ?? 0,
        loading: state.loading,
        error: state.error,
        updated: state.updated === true,
        onReload: () => loadPreviewEntry(entry, { silent: true, retry: true }),
        autoRefresh,
        onToggleAutoRefresh: canWatch ? toggleAutoRefresh : null,
        onRetry: () => loadPreviewEntry(entry, { silent: false, retry: true }),
      }))
    }),
    hasChanges
      ? h('div', { className: 'dsb-ws-pane', hidden: !visible || activeTab !== 'changes' },
        canChanges ? h(ChangesReview, { changes, request, onOpenFile: canRead ? openWorkspaceFile : null })
          : h('div', { className: 'dsb-rp-empty', role: 'status' }, text('Changes are unavailable for this task')))
      : null,
    hasTerminal
      ? h('div', { className: 'dsb-ws-pane', hidden: !visible || activeTab !== 'terminal' },
        h(WorkspaceTerminalPane, {
          resetKey: `terminal:${sessionId ?? ''}`,
          sessionId,
          feed,
          readOnly,
          autoOpenNonce: terminalNonce,
          onConsumeAutoOpenNonce: consumeAutoOpenNonce,
          active: visible && activeTab === 'terminal',
          focusNonce: terminalFocusNonce,
          onConsumeFocusNonce: onConsumeTerminalFocus,
        }))
      : null,
    mountedPlugins.map(plugin => h('div', {
      key: plugin.id,
      className: 'dsb-ws-pane',
      'data-plugin-tab': plugin.id,
      hidden: !visible || activeTab !== plugin.id,
    },
    h(SlotErrorBoundary, {
      slotName: `${RIGHT_PANE_TAB_SLOT}:${plugin.slotId}`,
      resetKey: `${plugin.id}:${sessionId ?? ''}`,
      pluginId: plugin.pluginId,
      runtime: plugin.runtime,
      onRetry: (typeof plugin.component?.reset === 'function' || typeof plugin.onRetry === 'function')
        ? () => {
          plugin.component?.reset?.()
          plugin.onRetry?.()
        }
        : undefined,
    },
    h(plugin.component, { sessionId, team, actions })))))
}

export function RightPanel(props) {
  return h(WorkspacePaneBody, props)
}
