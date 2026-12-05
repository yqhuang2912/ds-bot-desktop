import { createElement as h, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useWorkspaceQuery } from './workspace-query.js'
import { ESCAPE_PRIORITY, useEscape } from '../../../ds-bot/src/client/overlay-hooks.js'
import { folderName } from '../../../ds-bot/src/client/folder-menu.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import {
  CheckIcon, ChevronDownIcon, ChevronLeftIcon, CloseIcon, ConnectorIcon, DotsIcon, EyeIcon, FolderIcon, LayersIcon, MonitorIcon, PlusIcon,
  RefreshIcon, SearchIcon, SidebarIcon, TerminalIcon,
} from '../../../ds-bot/src/client/icons.js'
import { useAnchoredMenu } from '../../../ds-bot/src/client/model-menu.js'
import { buildWorkspaceTabs, WorkspacePaneBody, WorkspaceTerminalPane } from './right-panel.js'
import { taskBindingErrorText, workbenchText as text } from './task-workbench-text.js'

const FILES_PANEL = { tab: 'files', tabs: ['files'] }
const limit = (value, min, max) => Math.min(max, Math.max(min, value))

function WorkbenchButton({ icon, label, className = '', disabled, onClick, children, ...props }) {
  return h('button', {
    type: 'button', className: `bt-icon-btn dsb-task-icon-btn ${className}`,
    'aria-label': label, title: label, 'data-hint': label, 'aria-disabled': disabled || undefined,
    onClick: disabled ? undefined : onClick, ...props,
  }, h(icon), children)
}

function useCompactLayout(ref) {
  const [compact, setCompact] = useState(false)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return undefined
    const measure = () => setCompact(element.clientWidth < 720)
    measure()
    if (typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref])
  return compact
}

function Splitter({ axis, label, value, min, max, onChange, controls }) {
  const drag = useRef(null)
  const vertical = axis === 'x'
  const decrease = vertical ? 'ArrowRight' : 'ArrowDown'
  const increase = vertical ? 'ArrowLeft' : 'ArrowUp'
  const update = next => onChange(limit(next, min, max()))
  return h('div', {
    className: `dsb-task-split dsb-task-split-${axis}`,
    role: 'separator', tabIndex: 0, 'aria-label': label, 'aria-controls': controls,
    'aria-orientation': vertical ? 'vertical' : 'horizontal',
    'aria-valuemin': min, 'aria-valuemax': max(), 'aria-valuenow': limit(value, min, max()),
    onKeyDown: (event) => {
      const step = event.shiftKey ? 48 : 16
      const current = limit(value, min, max())
      if (event.key === decrease) update(current - step)
      else if (event.key === increase) update(current + step)
      else if (event.key === 'Home') update(min)
      else if (event.key === 'End') update(max())
      else return
      event.preventDefault()
    },
    onPointerDown: (event) => {
      if (event.button !== 0 || !event.isPrimary) return
      const target = event.currentTarget
      const size = vertical ? target.parentElement?.clientWidth : target.parentElement?.clientHeight
      drag.current = { position: vertical ? event.clientX : event.clientY, size: size ?? value }
      target.setPointerCapture(event.pointerId)
      event.preventDefault()
    },
    onPointerMove: (event) => {
      if (!drag.current) return
      update(drag.current.size + drag.current.position - (vertical ? event.clientX : event.clientY))
    },
    onLostPointerCapture: () => { drag.current = null },
  })
}

function WorkbenchMenu({ popup, id, label, groups, focusKey }) {
  const { button, menu, isOpen, shownPlace, leaving, close } = popup
  useLayoutEffect(() => {
    if (isOpen) (menu.current?.querySelector('[data-initial-focus]') ??
      menu.current?.querySelector('[role^="menuitem"]:not(:disabled)'))?.focus()
  }, [isOpen, menu, focusKey])
  if (!shownPlace) return null
  return createPortal(h('div', {
    id, ref: menu, className: 'bt-menu dsb-task-project-menu', role: 'menu',
    'aria-label': label, style: shownPlace, 'data-leaving': leaving ? '' : undefined,
    inert: leaving || undefined, 'aria-hidden': leaving || undefined,
    onKeyDown: event => {
      if (event.key !== 'Tab') return
      close()
      button.current?.focus()
    },
  }, groups.filter(group => group.length).map((group, index) => h('div', { key: group[0].id, role: 'group' },
    index > 0 ? h('div', { className: 'bt-menu-sep', role: 'separator' }) : null,
    group.map(({ id, icon, label, description, action, checked, role, keepOpen, initialFocus, disabled }) => h('button', {
      key: id, type: 'button', tabIndex: -1, className: 'bt-menu-item',
      'data-initial-focus': initialFocus || undefined, disabled, role: role ?? (checked === undefined ? 'menuitem' : 'menuitemcheckbox'), 'aria-checked': checked,
      onClick: () => {
        if (!keepOpen) { close(); button.current?.focus() }
        action?.()
      },
    }, h(icon), h('span', { className: 'bt-menu-label' }, label, description ? h('small', { className: 'dsb-ws-menu-address' }, description) : null), checked ? h(CheckIcon) : null))))), document.body)
}

function WorkspacePath({ path }) {
  const [expanded, setExpanded] = useState(false)
  const leaf = folderName(path)
  return h('button', { type: 'button', className: 'dsb-ws-path-toggle', 'aria-label': text('Full path') + ' · ' + path,
    'aria-expanded': expanded, title: path, onClick: () => setExpanded(value => !value) },
    h('code', { className: 'dsb-ws-path dsb-ws-preview-path', title: path },
      h('span', { className: 'dsb-ws-parent' }, h('bdi', { dir: 'ltr' }, path.slice(0, -leaf.length))),
      h('span', { className: 'dsb-ws-leaf' }, leaf)),
    h(ChevronDownIcon))
}

function WorkspacePreview({ plan, selected, taskId, profile, onConfirm, onCancel, onEditRoot, busy, disabled, error, focusAction }) {
  const value = plan.data
  const needsRoot = selected !== 'local' && (profile?.root === null && !value?.initialized ||
    plan.error?.code === 'bot/workspace-unconfigured')
  const confirm = useRef(null)
  useEffect(() => {
    if (focusAction && (value?.planId || needsRoot)) confirm.current?.focus()
  }, [focusAction, value?.planId, needsRoot])
  const failure = error ?? plan.error
  const path = value?.root
  const action = value?.initialized ? text('Switch workspace') : text('Initialize workspace')
  return h('section', { className: 'dsb-ws-preview', 'aria-label': text('Workspace') },
    h('div', { className: 'dsb-ws-target' }, h(selected === 'local' ? MonitorIcon : ConnectorIcon),
      h('span', null, selected === 'local' ? text('Local') : profile?.label || profile?.host || text('Remote (SSH)'))),
    path ? h(WorkspacePath, { key: path, path }) : null,
    needsRoot ? h('p', { className: 'bt-set-hint' }, text('Choose a shared root for this SSH connection.'))
      : plan.loading ? h('p', { role: 'status' }, text('Checking workspace…')) : null,
    failure && !(needsRoot && failure.code === 'bot/workspace-unconfigured') ? h('p', { role: 'alert', className: 'dsb-ws-problem' },
      taskBindingErrorText(failure) ?? hostText(failure.message)) : null,
    h('footer', null,
      needsRoot ? h('button', { ref: confirm, type: 'button', className: 'bt-soft bt-soft-sm dsb-ws-primary', disabled, onClick: onEditRoot }, text('Set shared root'))
        : plan.error && !value ? h('button', { type: 'button', className: 'bt-soft', onClick: plan.reload }, t('Retry'))
          : h('button', { ref: confirm, type: 'button', className: 'bt-soft bt-soft-sm dsb-ws-primary', disabled: disabled || !value?.planId || value.taskId !== taskId,
            onClick: () => onConfirm(value) }, busy ? text('Initializing…') : action),
      onCancel ? h('button', { type: 'button', className: 'bt-soft', disabled: busy, onClick: onCancel }, t('Cancel')) : null))
}

function ProjectHeader({ target, online, open, popup, fileControls }) {
  const menuId = useId()
  const { phase, environment, error } = target
  const root = environment?.root
  const git = environment?.capabilities?.git && environment.git?.status === 'worktree' ? environment.git : null
  const branch = git?.detached ? text('Detached HEAD {head}', { head: git.head?.slice(0, 12) ?? '' }) : git?.branch
  const offline = phase === 'unavailable'
  const ssh = environment?.connection && environment.connection !== 'local'
  const groups = [[
    ...(target.scope?.can('workspace-search') ? [{ id: 'filter', icon: SearchIcon, label: t('Filter files…'), action: fileControls.openFilter }] : []),
    ...(target.scope?.can('workspace-list') ? [{ id: 'hidden', icon: EyeIcon, label: t('Show hidden'), checked: fileControls.includeHidden,
      action: () => fileControls.toggleHidden() }] : []),
    ...(phase === 'ready' ? [{ id: 'refresh', icon: RefreshIcon, label: text('Refresh project'), action: fileControls.refresh }] : []),
  ]]
  return h('div', { className: 'dsb-task-project' },
    root ? h('div', { className: 'dsb-task-project-row' },
      h('div', { className: 'dsb-task-project-name', title: root }, h(FolderIcon),
        h('strong', { className: 'dsb-task-ellipsis' }, folderName(root))),
      branch ? h('div', { className: 'dsb-task-branch', title: git.root + ' · ' + branch }, h(LayersIcon),
        h('span', { className: 'bt-sr' }, text('Git branch')), h('span', { className: 'dsb-task-ellipsis' }, branch)) : null,
      groups[0].length ? h(WorkbenchButton, {
        ref: popup.button, icon: DotsIcon, className: 'dsb-task-project-more', label: text('More project actions'),
        'aria-haspopup': 'menu', 'aria-expanded': popup.isOpen, 'aria-controls': popup.isOpen ? menuId : undefined,
        onClick: popup.isOpen ? popup.close : popup.open,
        onKeyDown: event => { if (event.key === 'ArrowDown' && !popup.isOpen) { event.preventDefault(); popup.open() } },
      }) : null) : null,
    offline || phase === 'loading' ? h('div', { className: 'dsb-task-project-feedback' },
      h('span', { className: 'dsb-task-status', role: 'status', title: error?.message ?? environment?.offlineReason },
        text(offline ? (ssh ? 'SSH disconnected' : 'Workspace unavailable') : 'Checking workspace…')),
      offline && online ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => target.refresh() },
        t(ssh ? 'Reconnect' : 'Retry')) : null) : null,
    open ? h(WorkbenchMenu, { popup, id: menuId, label: text('More project actions'), groups }) : null)
}

function TaskFiles({ team, taskId, panel, scope, readOnly, visible, fileControls }) {
  const tabs = buildWorkspaceTabs(panel)
  const scopedTeam = useMemo(() => ({
    ...team,
    actions: {
      ...team.actions,
      closeWorkspaceTab: id => team.actions.closeTaskWorkspaceTab(taskId, id),
      openFile: input => team.actions.openFile(typeof input === 'string' ? { path: input, sessionId: taskId } : { ...input, sessionId: taskId }),
      revealFolder: input => team.actions.revealFolder({ ...input, sessionId: taskId }),
    },
  }), [team, taskId])
  return h('div', { className: 'dsb-task-file-content' },
    tabs.length > 1 ? h('div', { className: 'dsb-task-tabs', role: 'group', 'aria-label': t('Workspace files') },
      tabs.map(tab => h('div', { key: tab.id, className: 'bt-ptab-wrap bt-ptab-ws', 'data-selected': panel.tab === tab.id || undefined },
        h('button', { type: 'button', className: 'bt-ptab bt-ptab-btn', title: tab.title || tab.label,
          'aria-pressed': panel.tab === tab.id, onClick: () => team.actions.setRightPanelTab(tab.id) },
        h('span', { className: 'bt-ptab-title' }, tab.label)),
        tab.id !== 'files' ? h('button', {
          type: 'button', className: 'bt-ptab-x', 'aria-label': t('Close tab'),
          onClick: () => team.actions.closeTaskWorkspaceTab(taskId, tab.id),
        }, h(CloseIcon)) : null))) : null,
    h(WorkspacePaneBody, { sessionId: taskId, panel, team: scopedTeam, readOnly, visible, taskScope: scope, fileControls }))
}

export function TaskWorkbench({ ref, taskId, taskName, panel, target, team, readOnly, online, terminalSelections, children }) {
  const root = useRef(null)
  const chat = useRef(null)
  const rightPane = useRef(null)
  const rightButton = useRef(null)
  const compact = useCompactLayout(root)
  const paneId = useId()
  const workspaceMenuId = useId()
  const terminalId = useId()
  const popup = useAnchoredMenu(208)
  const workspaceMenu = useAnchoredMenu(224)
  const open = panel?.workbenchOpen ?? !compact
  const terminalOpen = open && panel?.terminalOpen === true
  const [remoteMenu, setRemoteMenu] = useState(false)
  const [draftTarget, setDraftTarget] = useState(null)
  const [bindingError, setBindingError] = useState(null)
  const returnKey = useRef(null)
  const pending = useRef(false)
  const catalog = useWorkspaceQuery('workspace-connections', {}, online && open)
  const connection = target.environment?.connection ?? target.connectionHint
  const initiallyEmpty = target.environment?.status === 'uninitialized'
  const candidate = draftTarget ?? (initiallyEmpty ? 'local' : null)
  const displayedTarget = connection || candidate
  const plan = useWorkspaceQuery('workspace-environment', { taskId, candidateConnection: candidate }, Boolean(online && open && candidate))
  const profiles = catalog.data?.connections ?? []
  const profile = profiles.find(item => item.id === candidate)
  const currentProfile = profiles.find(item => item.id === connection)
  const changingWorkspace = target.phase === 'loading' || target.phase === 'binding'
  const hasBindingVersion = !connection || connection === 'local' || Boolean(target.environment?.environmentId)
  const canChangeWorkspace = online && !readOnly && !changingWorkspace && hasBindingVersion
  useEffect(() => {
    // The roster can publish a completed bind before its RPC response arrives.
    if (draftTarget && connection === draftTarget && target.phase === 'ready') {
      setDraftTarget(null)
      setBindingError(null)
    }
  }, [draftTarget, connection, target.phase])
  const chooseTarget = selected => {
    setBindingError(null)
    setDraftTarget(connection === selected && !initiallyEmpty ? null : selected)
  }
  const confirmTarget = async value => {
    if (pending.current || !canChangeWorkspace || value.connection !== candidate || value.taskId !== taskId) return
    pending.current = true
    setBindingError(null)
    try {
      team.actions.assertTaskBindingAvailable(taskId)
      const result = await target.bind({ connection: value.connection, planId: value.planId, environmentId: value.environmentId })
      if (result?.connection === value.connection) setDraftTarget(null)
    } catch (error) {
      setBindingError(error)
      if (error.code === 'bot/stale') plan.reload()
    } finally {
      pending.current = false
    }
  }
  const openSshEditor = (id = 'new') => {
    const key = crypto.randomUUID()
    returnKey.current = key
    team.actions.openSettings('dsh', 'ssh-connections:' + id + '/' + key)
  }
  const settingsSaved = (key, entry) => {
    catalog.reload()
    plan.reload()
    if (key && key === returnKey.current && entry) {
      returnKey.current = null
      chooseTarget(entry.id)
    }
  }
  const openWorkspaceMenu = () => {
    setRemoteMenu(false)
    catalog.reload()
    workspaceMenu.open()
  }
  useEscape(() => setRemoteMenu(false), remoteMenu && workspaceMenu.isOpen, { priority: ESCAPE_PRIORITY.MENU + 1 })
  const menuGroups = remoteMenu ? [
    [{ id: 'back', icon: ChevronLeftIcon, label: text('Workspace'), keepOpen: true, action: () => setRemoteMenu(false) }],
    profiles.map((item, index) => ({ id: item.id, icon: ConnectorIcon, label: item.label || item.host,
      description: item.username + '@' + item.host, checked: connection === item.id, role: 'menuitemradio',
      initialFocus: index === 0, action: () => chooseTarget(item.id) })),
    [...(catalog.error ? [{ id: 'retry', icon: RefreshIcon, label: t('Retry'), keepOpen: true, action: catalog.reload }] : []),
      { id: 'add', icon: PlusIcon, label: text('New SSH connection'), initialFocus: profiles.length === 0, action: () => openSshEditor() }],
  ] : [[
    { id: 'local', icon: MonitorIcon, label: text('Local'), checked: connection === 'local', role: 'menuitemradio', action: () => chooseTarget('local') },
    { id: 'remote', icon: ConnectorIcon, label: text('Remote (SSH)'), checked: Boolean(connection && connection !== 'local'),
      role: 'menuitemradio', keepOpen: true, action: () => setRemoteMenu(true) },
  ]]
  const scope = target.scope
  const terminalReady = scope?.can('terminal-list') && !readOnly
  const terminalUnavailable = readOnly ? t('Terminals are disabled in a read-only window')
    : text(scope && !scope.local ? 'Choose an SSH connection that allows terminals' : 'Terminals are unavailable for this task')
  const width = panel?.workbenchWidth ?? 320
  const maxWidth = () => Math.max(240, (root.current?.clientWidth || 740) - 380)
  const height = panel?.terminalHeight ?? 244
  const maxHeight = () => Math.max(126, Math.floor((root.current?.clientHeight || 740) * .64))
  const updatePanel = useCallback(update => team.actions.updateTaskPanel(taskId, update), [team.actions, taskId])
  const focusTerminalButton = useRef(null)
  const terminalBody = useRef(null)
  const terminalFocused = useRef(false)
  const filePanel = panel?.workspaceKey === scope?.key ? panel : null
  const filesSelected = open && (filePanel?.tab ?? panel?.tab ?? 'files') === 'files'
  const filterInput = useRef(null)
  const focusFilter = useRef(false)
  const filter = filePanel?.workspaceFilter ?? null
  const setIncludeHidden = useCallback(includeHidden => {
    updatePanel(prev => ({ ...prev, workspaceIncludeHidden: includeHidden }))
  }, [updatePanel])
  const setFilter = useCallback(value => {
    updatePanel(prev => prev.workspaceFilter == null ? prev : { ...prev, workspaceFilter: value })
  }, [updatePanel])
  const fileControls = {
    includeHidden: filePanel?.workspaceIncludeHidden === true,
    setIncludeHidden,
    toggleHidden: () => updatePanel(prev => ({ ...prev, workspaceIncludeHidden: !prev.workspaceIncludeHidden })),
    filter,
    setFilter,
    filterInput,
    openFilter: () => {
      if (filesSelected && filterInput.current) {
        filterInput.current.focus()
        return
      }
      focusFilter.current = true
      team.actions.openFiles()
      updatePanel(prev => ({ ...prev, workspaceFilter: prev.workspaceFilter ?? '' }))
    },
    closeFilter: () => {
      popup.button.current?.focus()
      updatePanel(prev => ({ ...prev, workspaceFilter: null }))
    },
    refreshNonce: filePanel?.workspaceRefreshNonce ?? 0,
    refresh: () => {
      updatePanel(prev => ({ ...prev, workspaceRefreshNonce: (prev.workspaceRefreshNonce ?? 0) + 1 }))
      void target.refresh({ quiet: true })
    },
  }
  useLayoutEffect(() => {
    if (!filesSelected || filter === null || !focusFilter.current || !filterInput.current) return
    focusFilter.current = false
    filterInput.current.focus()
  }, [filesSelected, filter])
  useLayoutEffect(() => {
    if (!open && popup.isOpen) popup.close()
    if ((!open || !canChangeWorkspace) && workspaceMenu.isOpen) workspaceMenu.close()
  }, [open, canChangeWorkspace, popup.isOpen, popup.close, workspaceMenu.isOpen, workspaceMenu.close])
  const toggleRightPane = () => {
    const hiding = open ? rightPane.current : compact ? chat.current : null
    const active = document.activeElement
    if (hiding?.contains(active) || (open && (
      popup.menu.current?.contains(active) || workspaceMenu.menu.current?.contains(active)
      || terminalBody.current?.contains(active) || active === workspaceMenu.button.current || active === focusTerminalButton.current
    ))) {
      rightButton.current?.focus()
    }
    updatePanel(prev => ({ ...prev, workbenchOpen: !(prev.workbenchOpen ?? !compact) }))
  }
  const toggleTerminal = (focus) => {
    if (initiallyEmpty) {
      if (!open) toggleRightPane()
      return
    }
    if (terminalOpen && terminalBody.current?.contains(document.activeElement)) focusTerminalButton.current?.focus()
    team.actions.toggleTaskTerminal(taskId, { focus, forceOpen: !open })
  }
  useImperativeHandle(ref, () => ({ toggleRightPane, toggleTerminal: () => toggleTerminal(true), settingsSaved }))
  const selectTerminal = useMemo(() => scope
    ? id => terminalSelections.current.set(scope.key, id)
    : null, [scope, terminalSelections])
  const [terminalSeen, setTerminalSeen] = useState(false)
  useLayoutEffect(() => {
    if (terminalOpen && terminalReady) setTerminalSeen(true)
  }, [terminalOpen, terminalReady])
  useLayoutEffect(() => {
    if (!scope) return
    updatePanel(prev => {
      if (prev.workspaceKey === scope.key) return prev
      return { ...prev, ...FILES_PANEL, workspaceKey: scope.key, previews: {}, changes: null,
        revealDir: null, terminalNonce: 0, terminalFocusNonce: 0,
        workspaceFilter: null, workspaceIncludeHidden: false, workspaceRefreshNonce: 0 }
    })
  }, [scope, updatePanel])
  useLayoutEffect(() => {
    if ((!terminalOpen || !terminalReady) && terminalFocused.current
      && (document.activeElement === document.body || terminalBody.current?.contains(document.activeElement))) {
      terminalFocused.current = false
      const button = focusTerminalButton.current ?? rightButton.current
      button?.focus()
    }
  }, [terminalOpen, terminalReady])

  return h('div', {
    ref: root, className: 'dsb-task-area',
    'data-compact': compact || undefined, 'data-workbench-open': open || undefined,
    style: { '--dsb-task-width': `${width}px`, '--dsb-task-terminal-height': `${height}px` },
  },
  h('div', { ref: chat, className: 'dsb-task-chat', hidden: compact && open }, children),
  compact && open ? h('h1', { className: 'dsb-task-compact-title dsb-task-ellipsis', title: taskName }, taskName) : null,
  h('div', { className: 'dsb-task-tools', role: 'group', 'aria-label': text('Task workbench') },
    open ? h(WorkbenchButton, {
      ref: focusTerminalButton, icon: TerminalIcon, label: t('Terminal'), disabled: initiallyEmpty, 'aria-controls': terminalId,
      'aria-expanded': terminalOpen, onClick: () => toggleTerminal(false),
    }) : null,
    open ? h(WorkbenchButton, {
      ref: workspaceMenu.button, icon: displayedTarget && displayedTarget !== 'local' ? ConnectorIcon : FolderIcon, className: 'dsb-task-workspace-picker', label: text('Workspace'), disabled: !canChangeWorkspace,
      'aria-haspopup': 'menu', 'aria-expanded': workspaceMenu.isOpen,
      'aria-controls': workspaceMenu.isOpen ? workspaceMenuId : undefined,
      onClick: workspaceMenu.isOpen ? workspaceMenu.close : openWorkspaceMenu,
      onKeyDown: event => {
        if (event.key !== 'ArrowDown' || !canChangeWorkspace || workspaceMenu.isOpen) return
        event.preventDefault()
        openWorkspaceMenu()
      },
    }, h('span', { className: 'dsb-ws-trigger-name' }, displayedTarget === 'local' ? text('Local') :
      displayedTarget ? (compact ? 'SSH' : currentProfile?.label || profile?.label || target.environment?.label || 'SSH') : text('Workspace')), h(ChevronDownIcon)) : null,
    h(WorkbenchButton, {
      ref: rightButton, icon: SidebarIcon, className: 'dsb-task-right-icon', label: text('Right panel'),
      'aria-controls': paneId, 'aria-expanded': open, onClick: toggleRightPane,
    })),
  open && canChangeWorkspace ? h(WorkbenchMenu, { popup: workspaceMenu, id: workspaceMenuId, label: text('Workspace'),
    focusKey: remoteMenu ? 'remote-' + profiles.length : 'environment', groups: menuGroups }) : null,
  h('aside', { ref: rightPane, id: paneId, className: 'dsb-task-workbench', 'aria-label': text('Task workbench'), hidden: !open },
    compact ? null : h(Splitter, { axis: 'x', label: text('Resize workbench'), value: width, min: 240, max: maxWidth,
      onChange: value => updatePanel(prev => ({ ...prev, workbenchWidth: value })), controls: paneId }),
    h('div', { className: 'dsb-task-side-scroll' },
      candidate ? h(WorkspacePreview, { taskId, selected: candidate, profile, plan, busy: target.phase === 'binding',
        disabled: !canChangeWorkspace, onConfirm: confirmTarget, onEditRoot: () => openSshEditor(candidate),
        onCancel: draftTarget && (connection || candidate !== 'local') ? () => { setDraftTarget(null); setBindingError(null); workspaceMenu.button.current?.focus() } : null,
        error: bindingError, focusAction: Boolean(draftTarget) && open })
        : h(ProjectHeader, { target, online, open, popup, fileControls }),
      h('div', { className: 'dsb-task-files', hidden: Boolean(candidate) },
        scope ? h(TaskFiles, { key: scope.key, team, taskId, panel: filePanel ?? FILES_PANEL, scope, readOnly,
          visible: open, fileControls }) : null))),
  h('section', { id: terminalId, className: 'dsb-task-terminal', hidden: !terminalOpen, 'aria-label': t('Terminal') },
    terminalOpen ? h(Splitter, { axis: 'y', label: text('Resize terminal'), value: height, min: 126, max: maxHeight,
      onChange: value => updatePanel(prev => ({ ...prev, terminalHeight: value })), controls: terminalId }) : null,
    h('div', { ref: terminalBody, className: 'dsb-task-terminal-body',
      onFocusCapture: () => { terminalFocused.current = true },
      onBlurCapture: event => { if (!event.currentTarget.contains(event.relatedTarget)) terminalFocused.current = false } },
      terminalReady ? (terminalSeen || terminalOpen ? h(WorkspaceTerminalPane, {
        key: scope.key, resetKey: scope.key, taskScope: scope, sessionId: taskId,
        feed: team.chat, active: terminalOpen, preferredId: terminalSelections.current.get(scope.key),
        onSelectTerminal: selectTerminal,
        autoOpenNonce: filePanel?.terminalNonce,
        focusNonce: filePanel?.terminalFocusNonce,
        onConsumeAutoOpenNonce: nonce => updatePanel(prev => (prev.terminalNonce === nonce ? { ...prev, terminalNonce: 0 } : prev)),
        onConsumeFocusNonce: nonce => updatePanel(prev => (prev.terminalFocusNonce === nonce ? { ...prev, terminalFocusNonce: 0 } : prev)),
      }) : null)
        : h('div', { className: 'dsb-rp-empty', role: 'status' }, terminalUnavailable))))
}
