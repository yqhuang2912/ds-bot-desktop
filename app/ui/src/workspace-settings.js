import { createElement as h, useEffect, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { ChevronRightIcon, ConnectorIcon, FolderIcon, PlusIcon } from '../../../ds-bot/src/client/icons.js'
import { workbenchText as text } from './task-workbench-text.js'
import { useWorkspaceQuery } from './workspace-query.js'

function useSettingsAction() {
  const active = useRef(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  useEffect(() => () => active.current?.abort(), [])
  async function run(action, complete) {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    setError(null)
    try {
      const value = await action(controller.signal)
      if (!controller.signal.aborted) complete(value)
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure)
    } finally {
      if (!controller.signal.aborted) setBusy(false)
      active.current = null
    }
  }
  return { run, busy, error }
}

function Problem({ error, retry }) {
  if (!error) return null
  return h('div', { className: 'dsb-ws-problem', role: 'alert' },
    hostText(error.message), retry ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: retry }, t('Retry')) : null)
}

function RootForm({ currentRoot, readOnly, onDone, onCancel }) {
  const [root, setRoot] = useState(currentRoot)
  const { run, busy, error } = useSettingsAction()
  const folders = useWorkspaceQuery('folders', {})
  return h('form', { className: 'dsb-ws-form', onSubmit: event => {
    event.preventDefault()
    if (!readOnly && root.trim()) void run(signal => call('workspace-root-save', { root: root.trim() }, signal), onDone)
  } },
  h('label', null, text('Local workspace root'),
    h('input', { className: 'bt-input dsb-ws-path', value: root, autoFocus: true, required: true, disabled: busy || readOnly,
      onChange: event => setRoot(event.target.value), spellCheck: false })),
  folders.data?.picker === 'native' ? h('button', { type: 'button', className: 'bt-soft', disabled: busy || readOnly,
    onClick: () => run(signal => call('folder-pick', {}, signal), path => { if (path) setRoot(path) }) }, t('Choose a folder…')) : null,
  h(Problem, { error }),
  h('footer', null, h('button', { type: 'button', className: 'bt-soft', disabled: busy, onClick: onCancel }, t('Cancel')),
    h('button', { className: 'bt-soft bt-soft-sm dsb-ws-primary', disabled: busy || readOnly || !root.trim() || root.trim() === currentRoot }, t('Save'))))
}

export function WorkspaceRootsPage({ readOnly, onWorkspaceSettingsSaved }) {
  const catalog = useWorkspaceQuery('workspace-connections', {})
  const [editing, setEditing] = useState(false)
  const local = catalog.data?.local
  if (!local) return h('div', { className: 'dsb-ws-settings' }, catalog.loading ? t('Loading…') : h(Problem, { error: catalog.error, retry: catalog.reload }))
  return h('div', { className: 'dsb-ws-settings' },
    editing ? h(RootForm, { currentRoot: local.root ?? '', readOnly, onCancel: () => setEditing(false),
      onDone: () => { setEditing(false); catalog.reload(); onWorkspaceSettingsSaved?.() } })
      : h('div', { className: 'dsb-ws-setting-row' }, h(FolderIcon),
        h('div', { className: 'bt-set-copy' }, h('strong', null, text('Local workspace root')),
          h('code', { className: 'dsb-ws-path', title: local.root }, local.root)),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly, onClick: () => setEditing(true) }, t('Edit'))),
    h('p', { className: 'bt-set-hint' }, text('Each new task gets its own folder here.')))
}

function ConnectionEditor({ entry, requireRoot, readOnly, onDone, onCancel }) {
  const { run, busy, error } = useSettingsAction()
  const [confirmDelete, setConfirmDelete] = useState(false)
  const occupied = entry?.usageCount > 0
  const locked = readOnly || busy
  const save = event => {
    event.preventDefault()
    if (locked) return
    const form = new FormData(event.currentTarget)
    const body = {
      label: form.get('label').trim(), root: form.get('root').trim() || null,
      terminalAllowed: form.has('terminalAllowed'),
    }
    if (entry) body.id = entry.id
    if (!occupied) Object.assign(body, {
      host: form.get('host').trim(), port: Number(form.get('port')),
      username: form.get('username').trim(), hostKey: form.get('hostKey').trim(),
    })
    void run(signal => call('workspace-connection-save', body, signal), result => onDone(result.connection))
  }
  const field = (name, label, props = {}) => h('label', null, label,
    h('input', { className: 'bt-input', name, defaultValue: entry?.[name] ?? '', required: true, disabled: locked,
      autoComplete: 'off', spellCheck: false, ...props }))
  const taskNames = (entry?.tasks ?? []).map(task => task.name).filter(Boolean)
  return h('form', { className: 'dsb-ws-form', onSubmit: save },
    h('h3', null, text(entry ? 'Edit SSH connection' : 'New SSH connection')),
    occupied ? h('p', { className: 'bt-set-hint' }, text('In use by {tasks}', {
      tasks: taskNames.length === entry.usageCount ? taskNames.join(', ') : text('{n} tasks', { n: entry.usageCount }),
    })) : null,
    field('label', t('Name'), { autoFocus: true }),
    h('div', { className: 'dsb-ws-host-fields' },
      field('username', text('SSH user'), { readOnly: occupied }),
      field('host', text('SSH host'), { readOnly: occupied })),
    field('hostKey', text('Verified server public key'), { readOnly: occupied, placeholder: 'ssh-ed25519 AAAA…' }),
    field('root', text('Remote workspace root'), { required: requireRoot, pattern: '/.*', placeholder: '/path/to/workspaces' }),
    h('details', { className: 'dsb-ws-advanced', open: entry && (entry.port !== 22 || entry.terminalAllowed) ? true : undefined },
      h('summary', null, t('Advanced')),
      field('port', text('Port'), { defaultValue: entry?.port ?? 22, type: 'number', min: 1, max: 65535, readOnly: occupied }),
      h('label', { className: 'dsb-ws-check' },
        h('input', { type: 'checkbox', name: 'terminalAllowed', defaultChecked: entry?.terminalAllowed ?? false, disabled: locked }),
        text('Allow terminal access'))),
    h(Problem, { error }),
    h('footer', null,
      entry && !occupied ? h('button', { type: 'button', className: 'bt-soft dsb-ws-delete', disabled: locked,
        onClick: () => setConfirmDelete(true) }, t('Delete')) : null,
      h('button', { type: 'button', className: 'bt-soft', disabled: busy, onClick: onCancel }, t('Cancel')),
      h('button', { className: 'bt-soft bt-soft-sm dsb-ws-primary', disabled: locked }, t('Save'))),
    confirmDelete ? h('div', { role: 'group', className: 'dsb-ws-confirm' }, h('span', null, text('Delete this SSH connection?')),
      h('button', { type: 'button', autoFocus: true, className: 'bt-soft', disabled: busy, onClick: () => setConfirmDelete(false) }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-soft bt-danger', disabled: locked,
        onClick: () => run(signal => call('workspace-connection-delete', { id: entry.id }, signal), () => onDone(null)) }, t('Delete'))) : null)
}

export function SshConnectionsPage({ subTarget, ...props }) {
  return h(ConnectionList, { key: subTarget ?? 'list', subTarget, ...props })
}

function ConnectionList({ subTarget, close, readOnly, onWorkspaceSettingsSaved }) {
  const catalog = useWorkspaceQuery('workspace-connections', {})
  const [requestedId, requestKey] = (subTarget ?? '').split('/')
  const [editing, setEditing] = useState(requestedId || null)
  const [search, setSearch] = useState('')
  const entries = catalog.data?.connections
  if (!entries) return h('div', { className: 'dsb-ws-settings' }, catalog.loading ? t('Loading…') : h(Problem, { error: catalog.error, retry: catalog.reload }))
  const entry = entries.find(item => item.id === editing)
  const back = () => requestKey ? close() : setEditing(null)
  if (editing && (editing === 'new' || entry)) return h('div', { className: 'dsb-ws-settings' },
    h(ConnectionEditor, { key: editing, entry, requireRoot: Boolean(requestKey), readOnly, onCancel: back, onDone: connection => {
      onWorkspaceSettingsSaved?.(requestKey, connection)
      if (requestKey) close()
      else { setEditing(null); catalog.reload() }
    } }))
  const rows = entries.filter(item => [item.label, item.host, item.username].join(' ').toLowerCase().includes(search.trim().toLowerCase()))
  return h('div', { className: 'dsb-ws-settings' },
    h('div', { className: 'dsb-ws-list-actions' },
      entries.length > 0 ? h('input', { className: 'bt-input', type: 'search', 'aria-label': t('Search'), placeholder: t('Search'),
        value: search, onChange: event => setSearch(event.target.value) }) : null,
      h('button', { type: 'button', className: 'bt-soft bt-with-icon', disabled: readOnly, onClick: () => setEditing('new') },
        h(PlusIcon), text('New SSH connection'))),
    rows.map(item => h('button', { type: 'button', key: item.id, className: 'dsb-ws-setting-row', onClick: () => setEditing(item.id) },
      h(ConnectorIcon), h('span', { className: 'bt-set-copy' }, h('strong', null, item.label || item.host),
        h('small', null, sshAddress(item))), item.usageCount ? h('small', null, text('{n} tasks', { n: item.usageCount })) : null, h(ChevronRightIcon))),
    rows.length ? null : h('p', { className: 'bt-set-hint' }, text(search ? 'No matching connections' : 'No SSH connections yet')))
}

function sshAddress(entry) {
  return entry.username + '@' + entry.host + (Number(entry.port) === 22 ? '' : ':' + entry.port)
}
