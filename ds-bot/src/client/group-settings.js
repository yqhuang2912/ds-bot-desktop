import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import { ROOM_MAX_MEMBERS, ROOM_NAME_MAX } from '../host/constants.js'
import { taskRoomIssue } from '../shared/task-room.js'
import { accountManagerOf, isMainOf } from './sources.js'
import { PlusIcon, ChevronRightIcon, PencilIcon } from './icons.js'
import { AdminStar, BotAvatar, BotMark, RoomAvatar } from './mark.js'
import { AvatarEditor, Card, Row, InlineText, SwitchRow } from './bot-settings.js'
import { Segmented, useLinger } from './motion.js'
import { ExtraFolders, FolderMenu } from './folder-menu.js'
import { PermissionPicker } from './permission-picker.js'
import { ChatBackgroundSection } from './appearance-page.js'
import { hostText, t } from './i18n.js'
import { ApprovalSettings } from './approval-settings.js'
import { SelectMenu } from './select-menu.js'

export const ROOM_MODES = [
  ['admin', 'Admin leads', 'Plain messages go to the admin, who calls others with @Name.'],
  ['everyone', 'Everyone', 'Every member answers in turn, admin first.'],
]

// Without an admin the host answers as everyone, whatever the stored mode says.
export const shownMode = (room, roster) => (roster.byId[room.admin] ? room.mode : 'everyone')

export function roomSubtitle(room, roster) {
  const admin = room.members.includes(room.admin) ? roster.byId[room.admin] : undefined
  return [t('{count} members', { count: room.members.length }), admin ? t('Admin {name}', { name: admin.name }) : t('No admin')].join(' · ')
}

export function memberManagerLabel(room, roster, memberId) {
  if (room?.taskGroup !== true || room.admin === memberId) return undefined
  const supervisor = roster.byId[memberSupervisorId(room, memberId)]
  if (supervisor) return t('Direct supervisor · {name}', { name: supervisor.name })
  const manager = accountManagerOf(room, roster)
  return manager ? t('Reports to {name}', { name: manager.name }) : undefined
}

function memberSupervisorId(room, memberId) {
  const supervisorId = room.memberSupervisors?.[memberId]
  return supervisorId !== memberId && room.members.includes(supervisorId) ? supervisorId : undefined
}

function MemberSupervisor({ room, member, members, update, readOnly }) {
  const saved = memberSupervisorId(room, member.id)
  const [draft, setDraft] = useState(undefined)
  const [saving, setSaving] = useState(false)
  const options = members.filter(bot => bot.id !== member.id).map(bot => ({ value: bot.id, label: bot.name }))
  const canSave = !readOnly && !saving && draft !== saved && options.some(option => option.value === draft)
  const save = async () => {
    if (!canSave) return
    setSaving(true)
    try {
      if (await update({ memberSupervisor: { memberId: member.id, supervisorId: draft } })) setDraft(undefined)
    } finally {
      setSaving(false)
    }
  }
  return h('div', { className: 'bt-gs-supervisor' },
    h(SelectMenu, {
      value: draft ?? saved, options, onChange: setDraft, variant: 'compact', disabled: readOnly || saving,
      placeholder: t('Choose a supervisor'), 'aria-label': t('Direct supervisor for {name}', { name: member.name }),
    }),
    h('button', {
      type: 'button', className: 'bt-mini', disabled: !canSave, onClick: save,
      'aria-label': t('Save direct supervisor for {name}', { name: member.name }),
    }, t('Save')))
}

// One preset for every member in the group, or each member's own. Turning it on starts
// from DSH's default preset.
function GroupPermission({ room, catalog, update, disabled = false }) {
  if (!catalog?.options?.length) return null
  const shared = room.permission !== undefined
  return h(Card, { title: t('Permissions') },
    h(SwitchRow, {
      label: t('Same for every member'), hint: t("Replaces each member's own permissions in this group."), on: shared, disabled,
      onChange: on => update({ permission: on ? catalog.defaultPreset ?? catalog.options[0].value : null }),
    }),
    shared ? h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack bt-gs-perm bt-veil' },
      h(PermissionPicker, { catalog, saved: room.permission, wide: true, disabled, onPick: permission => update({ permission }) })) : null)
}

// A group's shared to-do list, shown in its details: every member sees the same items,
// open ones first. The user ticks, deletes, or clears the completed ones here. Adding
// is a Bot tool (`group_todo`), so this panel keeps no input of its own.
export function GroupTodos({ room, actions }) {
  const todos = [...(room.todos ?? [])].sort((a, b) => Number(a.done === true) - Number(b.done === true) || (a.createdAt ?? 0) - (b.createdAt ?? 0))
  const open = todos.filter(item => item.done !== true).length
  const done = todos.length - open
  return h('div', { className: 'bt-gt' },
    h('div', { className: 'bt-gt-head' },
      h('div', { className: 'bt-section-title' }, t('Shared to-do'), open > 0 ? h('span', { className: 'bt-note' }, ` ${t('{count} open', { count: open })}`) : null),
      done > 0 ? h('button', { type: 'button', className: 'bt-mini', onClick: () => { void actions.roomTodoClear?.(room.id).catch(() => {}) } }, t('Clear completed')) : null),
    todos.length === 0
      ? h('div', { className: 'bt-gt-empty' }, t('No shared to-dos yet. Ask a Bot in this group to add one.'))
      : todos.map(item => h('div', { key: item.id, className: `bt-gt-row${item.done === true ? ' is-done' : ''}` },
        h('label', { className: 'bt-gt-main' },
          h('input', {
            type: 'checkbox',
            checked: item.done === true,
            onChange: () => { void actions.roomTodoCheck?.(room.id, item.id, item.done !== true).catch(() => {}) },
          }),
          h('span', { className: 'bt-gt-text' }, item.text)),
        h('button', {
          type: 'button', className: 'bt-x', 'aria-label': t('Delete'), title: t('Delete'),
          onClick: () => { void actions.roomTodoRemove?.(room.id, item.id).catch(() => {}) },
        }, '×'))))
}

// A group chat's settings as grouped cards: its name and notice, who answers, its
// members and admin, its permissions, its sidebar place, and deleting it. The user may
// change all of it; the host enforces what Bots may change.
export function GroupSettingsForm({ room, roster, actions, run, onDeleted }) {
  const readOnly = Boolean(roster?.readOnly)
  const [editing, setEditing] = useState(false)
  const [editorShown, editorLeaving] = useLinger(editing && !readOnly, 120)
  const closeEditor = useCallback(() => setEditing(false), [])
  const [adding, setAdding] = useState(false)
  const [confirming, setConfirming] = useState(false)
  useEffect(() => {
    if (!confirming) return undefined
    const timer = setTimeout(() => setConfirming(false), 4000)
    return () => clearTimeout(timer)
  }, [confirming])
  const taskGroup = room.taskGroup === true
  const members = room.members.map(id => roster.byId[id]).filter(Boolean)
  const outside = roster.bots.filter(bot => !room.members.includes(bot.id) && (!taskGroup || bot.private !== true))
  const admin = members.find(bot => bot.id === room.admin)
  const taskIssue = taskRoomIssue(room, id => roster.byId[id])
  const canAdd = outside.length > 0 && (!taskGroup || (members.length < ROOM_MAX_MEMBERS && (members.length === 0 || !taskIssue)))
  const mode = shownMode(room, roster)
  const modeHint = ROOM_MODES.find(([id]) => id === mode)?.[2] ?? ''
  const update = patch => (readOnly ? undefined : run(actions.updateRoom(room.id, patch)))
  const openBot = (id) => { actions.closeSettings(); actions.openSession(id) }
  const remove = () => {
    if (readOnly) return
    if (!confirming) { setConfirming(true); return }
    void Promise.resolve(run(actions.deleteRoom(room.id))).then((done) => { if (done) onDeleted?.() })
  }
  return h('div', { className: 'bt-bs' },
    h('div', { className: 'bt-bs-hero' },
      h('div', { className: 'bt-avatar-anchor' },
        h('button', { type: 'button', className: 'bt-avatar-trigger', disabled: readOnly, 'aria-label': t('Edit group avatar'), 'aria-expanded': editing && !readOnly, onClick: () => { if (!readOnly) setEditing(value => !value) } },
          h(RoomAvatar, { room, roster, size: 64 }),
          h('span', { className: 'bt-avatar-pencil', 'aria-hidden': true }, h(PencilIcon))),
        editorShown ? h(AvatarEditor, { room, actions, run, onClose: closeEditor, leaving: editorLeaving }) : null),
      h('div', { className: 'bt-bs-who' },
        h('span', { className: 'bt-bs-name' }, room.name),
        h('span', { className: 'bt-bs-sub' }, roomSubtitle(room, roster)))),
    h(Card, { title: t('Profile') },
      h(Row, { label: t('Name'), hint: t('Leave it empty to name the group after its members.') },
        h(InlineText, { label: t('Group name'), value: room.named ? room.name : '', placeholder: t('Name after members'), maxLength: 60, disabled: readOnly, onSave: name => update({ name }) })),
      h(Row, { label: t('Notice'), hint: t('Every member reads it before speaking in this group.'), stack: true },
        h(InlineText, { label: t('Group notice'), value: room.notice, multiline: true, maxLength: 2000, disabled: readOnly, placeholder: t('Shared instructions every member reads before speaking…'), onSave: notice => update({ notice }) }))),
    taskGroup ? null : h(Card, { title: t('Who answers') },
      h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
        h(Segmented, { label: t('Who answers'), value: mode }, ROOM_MODES.map(([id, label]) => h('button', {
          key: id, type: 'button', 'aria-pressed': mode === id, disabled: readOnly || (id === 'admin' && !admin),
          title: id === 'admin' && !admin ? t('Choose an admin first') : undefined,
          onClick: () => { if (!readOnly && mode !== id) void update({ mode: id }) },
        }, t(label)))),
        h('span', { key: mode, className: 'bt-set-hint bt-veil' }, `${t(modeHint)} ${t('@mentions always pick who answers.')}`))),
    h(Card, { title: t('Working folder') },
      room.taskWorkspaceManaged ? null : h('div', { className: 'bt-set-row bt-bs-row' },
        h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Folder'))),
        h(FolderMenu, { value: room.workDir, group: true, actions, run, disabled: readOnly, onPick: workDir => update({ workDir }) })),
      h(ExtraFolders, { value: room.extraDirs, group: true, actions, run, disabled: readOnly, onSave: extraDirs => update({ extraDirs }) })),
    h(GroupPermission, { room, catalog: roster.permissions, update, disabled: readOnly }),
    h(ApprovalSettings, { target: room, group: true, roster, Card }),
    h(Card, { title: t('Members · {count}', { count: members.length }) },
      members.map((member) => {
        const leads = room.admin === member.id
        const managerLabel = memberManagerLabel(room, roster, member.id)
        return h('div', { key: member.id, className: 'bt-set-row bt-bs-row bt-gs-member' },
          h('button', { type: 'button', className: 'bt-gs-who', title: t("Open {name}'s chat", { name: member.name }), onClick: () => openBot(member.id) },
            h(BotAvatar, { bot: member, size: 26, main: isMainOf(roster, member.id), admin: leads, live: false }),
            h('span', { className: 'bt-row-title' }, member.name),
            leads ? h('span', { className: 'bt-tag' }, t('Admin')) : null),
          leads
            ? (taskGroup ? null : h('button', { type: 'button', className: 'bt-mini', disabled: readOnly, title: t('Leave the group without an admin'), onClick: () => update({ admin: null }) }, t('Unset')))
            : h('button', { type: 'button', className: 'bt-mini', disabled: readOnly || (taskGroup && member.private === true), onClick: () => update({ admin: member.id }) }, t('Make admin')),
          (taskGroup ? (members.length > 1 && (members.length === 2 || (!leads && !taskIssue))) : members.length > 2)
            ? h('button', { type: 'button', className: 'bt-x', disabled: readOnly, 'aria-label': t('Remove {name} from the group', { name: member.name }), title: t('Remove from group'), onClick: () => update({ remove: [member.id] }) }, '×') : null,
          managerLabel ? h('span', { className: 'bt-set-hint bt-gs-manager' }, managerLabel) : null,
          room.taskGroup === true && !leads
            ? h(MemberSupervisor, { key: room.id, room, member, members, update, readOnly })
            : null)
      }),
      adding && !readOnly && canAdd
        ? [...outside.map(bot => h('button', { key: bot.id, type: 'button', className: 'bt-set-row bt-bs-row bt-gs-pick', onClick: () => { setAdding(false); void update({ add: [bot.id] }) } },
            h(BotMark, { bot, size: 22 }),
            h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, bot.name)),
            h('span', { className: 'bt-set-hint' }, t('Add')))),
          h('button', { key: 'cancel', type: 'button', className: 'bt-set-row bt-bs-row bt-gs-add', onClick: () => setAdding(false) }, t('Cancel'))]
        : canAdd
          ? h('button', { type: 'button', className: 'bt-set-row bt-bs-row bt-gs-add', disabled: readOnly, onClick: () => { if (!readOnly) setAdding(true) } }, h(PlusIcon), t('Add member'))
          : null,
      h('div', { className: 'bt-set-row bt-gs-note' }, h('span', { className: 'bt-set-hint' },
        taskIssue ? t(taskIssue)
          : !taskGroup && members.length < 2 ? t('Add a Bot first: a group chat needs at least two.')
          : admin ? t('{name} leads this group: it can call members with @Name, change the group, and post here.', { name: admin.name })
            : t('No admin yet. An admin can call members with @Name, change the group, and post here.')))),
    h(ChatBackgroundSection, { owner: room, ownerKind: 'room', actions, run, Section: Card, disabled: readOnly }),
    h(Card, { title: t('Sidebar') },
      h(SwitchRow, { label: t('Pin'), hint: t('Kept above the other chats.'), on: room.pinned === true, disabled: readOnly, onChange: pinned => run(actions.setFlags(room.id, { pinned })) }),
      h(SwitchRow, { label: t('Hide from sidebar'), hint: t('Search still finds it.'), on: room.hidden === true, disabled: readOnly, onChange: hidden => run(actions.setFlags(room.id, { hidden })) })),
    h(Card, { title: t('Manage') },
      h('button', { type: 'button', className: 'bt-set-row bt-bs-row bt-bs-danger', disabled: readOnly, 'data-confirm': confirming || undefined, onClick: remove },
        h('span', { className: 'bt-set-copy' },
          h('span', { className: 'bt-bs-label' }, confirming ? t('Delete {name}?', { name: room.name }) : t('Delete group')),
          h('span', { className: 'bt-set-hint' }, confirming ? t('Click again to delete. Its history is archived.') : t('Removes the group chat. Its members stay on the team.'))),
        h('span', { className: 'bt-chevron' }, h(ChevronRightIcon)))))
}

export function NewGroupForm({ roster, actions, onCreated, onCancel, sectionId, taskGroup = true }) {
  const pending = taskGroup ? actions.pendingTaskCreation?.() : undefined
  const [selectedAdmin, setAdmin] = useState(pending?.admin ?? null)
  const [selectedMembers, setMembers] = useState(() => pending?.members ?? [])
  const [name, setName] = useState(pending?.name ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submitting = useRef(false)
  const candidates = roster.bots.filter(bot => bot.private !== true)
  const minimum = taskGroup ? 1 : 2
  const onlyCandidate = taskGroup && !pending && candidates.length === 1 ? candidates[0] : undefined
  const members = onlyCandidate ? [onlyCandidate.id] : selectedMembers.filter(id => candidates.some(bot => bot.id === id))
  const adminChoices = taskGroup ? candidates.filter(bot => members.includes(bot.id)) : candidates
  const admin = taskGroup && members.length === 1 ? members[0] : (adminChoices.some(bot => bot.id === selectedAdmin) ? selectedAdmin : null)
  const full = members.length >= (taskGroup ? ROOM_MAX_MEMBERS : ROOM_MAX_MEMBERS - 1)
  const blocked = Boolean(roster.readOnly) || busy || (!pending && (admin === null || (!taskGroup && members.length === 0)))
  const toggle = id => {
    if (taskGroup && selectedAdmin === id) setAdmin(null)
    setMembers(list => (list.includes(id) ? list.filter(item => item !== id) : [...list, id]))
  }
  const pickAdmin = (id) => { setAdmin(id); setMembers(list => list.filter(item => item !== id)) }
  const create = async () => {
    if (blocked || submitting.current) return
    if (pending && actions.pendingTaskCreation?.()?.requestId !== pending.requestId) return
    submitting.current = true
    setError('')
    setBusy(true)
    try {
      const options = {
        admin,
        ...(sectionId ? { sectionId } : {}),
        ...(name.trim() ? { name: name.trim() } : {}),
      }
      if (taskGroup) await actions.createTaskRoom(members, options, onCreated)
      else onCreated(await actions.createRoom([admin, ...members], { ...options, greet: true }))
    } catch (failure) {
      setError(hostText(failure?.message ?? String(failure)))
      submitting.current = false
      setBusy(false)
    }
  }
  const chip = (bot, on, onClick, role, disabled = false) => h('button', {
    key: bot.id, type: 'button', role, className: 'bt-ng-chip', 'aria-label': bot.name, 'aria-checked': on, onClick, disabled: busy || Boolean(pending) || disabled,
  }, h(BotAvatar, { bot, size: 22, badge: false, live: false }), h('span', { className: 'bt-ng-name' }, bot.name), on && role === 'radio' ? h(AdminStar) : null)
  if (roster.readOnly || (!pending && candidates.length < minimum)) return h('div', { className: 'bt-set-card bt-ng' },
    h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
      h('span', { className: 'bt-set-hint', role: 'status' }, roster.readOnly ? hostText(roster.readOnly) : t(taskGroup ? 'A task needs at least one non-private Bot.' : 'Add a Bot first: a group chat needs at least two.'))),
    h('div', { className: 'bt-set-row bt-task-foot' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onCancel }, t('Cancel')),
      candidates.length < minimum ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.openSettings('bots') }, t('Manage team')) : null))
  const memberPicker = h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack bt-ng-step' },
    h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Members'))),
    onlyCandidate ? h('span', { className: 'bt-ng-label' },
      h(BotAvatar, { bot: onlyCandidate, size: 22, badge: false, live: false }), onlyCandidate.name)
      : h('div', { className: 'bt-ng-picks', role: 'group', 'aria-label': t('Members') },
        candidates.filter(bot => taskGroup || bot.id !== admin).map(bot => {
          const selected = members.includes(bot.id)
          return chip(bot, selected, () => toggle(bot.id), 'checkbox', full && !selected)
        })))
  const adminLabel = t(taskGroup ? 'Account manager' : 'Admin')
  const adminPicker = h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
    h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label bt-ng-label' }, h(AdminStar), adminLabel)),
    h('div', { className: 'bt-ng-picks', role: 'radiogroup', 'aria-label': adminLabel },
      adminChoices.map(bot => chip(bot, admin === bot.id, () => taskGroup ? setAdmin(bot.id) : pickAdmin(bot.id), 'radio'))))
  const nameField = h('label', { className: 'bt-set-row bt-bs-row bt-ng-step' },
    h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t(taskGroup ? 'Task name (optional)' : 'Group name'))),
    h('input', { className: 'bt-bs-input', value: name, maxLength: ROOM_NAME_MAX, disabled: busy || Boolean(pending), placeholder: t('Name after members'), onChange: event => setName(event.target.value) }))
  return h('div', { className: 'bt-set-card bt-ng', 'aria-busy': busy || undefined },
    taskGroup ? nameField : null,
    taskGroup ? memberPicker : adminPicker,
    taskGroup ? (members.length > 1 ? adminPicker : null) : (admin === null ? null : memberPicker),
    !taskGroup && members.length > 0 ? nameField : null,
    error ? h('div', { className: 'bt-error', role: 'alert' }, error) : null,
    h('div', { className: 'bt-set-row bt-task-foot' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onCancel }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: blocked, onClick: () => void create() }, busy ? t('Creating…') : t(pending ? 'Retry' : taskGroup ? 'Create task' : 'Create group chat'))))
}

export const GROUP_SETTINGS_CSS = `
.bt-ng{animation:bt-q-in .4s cubic-bezier(.22,1,.36,1),bt-veil-in .2s ease-out}
.bt-ng-step{animation:bt-veil-in .22s ease-out}
.bt-ng-label{display:inline-flex;align-items:center;gap:6px}
.bt-ng-picks{display:flex;flex-wrap:wrap;gap:6px}
.bt-ng-chip{display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 10px 0 5px;border-radius:999px;border:.5px solid var(--bt-line);background:var(--bt-card);color:var(--bt-ink-2);font:inherit;font-size:13px;cursor:pointer;transition:background-color .12s ease,color .12s ease,border-color .12s ease,scale .3s cubic-bezier(.34,1.56,.64,1)}
.bt-ng-chip:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-ng-chip:disabled{opacity:.5;cursor:default}
.bt-ng-chip:active{scale:.96}
.bt-ng-chip[aria-checked=true]{background:var(--bt-active);border-color:var(--bt-line-2);color:var(--bt-ink)}
.bt-ng-chip .bt-admin-star{animation:bt-check-pop .4s cubic-bezier(.34,1.56,.64,1)}
.bt-ng-name{max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
@media (prefers-reduced-motion:reduce){.bt-ng,.bt-ng-step,.bt-ng-chip .bt-admin-star{animation:none}}
.bt-gs-member{gap:8px}
.bt-gs-member:has(>:is(.bt-gs-manager,.bt-gs-supervisor)){flex-wrap:wrap;row-gap:3px}
.bt-gs-member>:is(.bt-gs-manager,.bt-gs-supervisor){flex:0 0 100%;padding-inline-start:34px;box-sizing:border-box}
.bt-gs-manager{overflow-wrap:anywhere}
.bt-gs-supervisor{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px}
.bt-gs-who{flex:1;display:flex;align-items:center;gap:8px;min-width:0;padding:0;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.bt-gs-who .bt-row-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-gs-who:hover .bt-row-title{text-decoration:underline;text-underline-offset:2px}
.bt-gs-add{gap:8px;color:var(--bt-ink-2)}
.bt-gs-pick{gap:10px;animation:bt-rise .16s ease-out}
.bt-bs-stack .bt-seg{align-self:stretch}
.bt-gt{display:flex;flex-direction:column;gap:4px}
.bt-gt-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px}
.bt-gt-head>.bt-section-title{margin:0}
.bt-gt-head>.bt-mini{flex:none}
.bt-gt-row{display:flex;align-items:flex-start;gap:4px;padding:3px 0;font-size:13px;line-height:18px;color:var(--bt-ink)}
.bt-gt-main{flex:1;display:flex;align-items:flex-start;gap:8px;min-width:0;cursor:pointer}
.bt-gt-row input{margin:2px 0 0;flex:none;accent-color:var(--bt-accent);cursor:pointer}
.bt-gt-text{min-width:0;overflow-wrap:anywhere}
.bt-gt-row.is-done .bt-gt-text{color:var(--bt-ink-3);text-decoration:line-through}
.bt-gt-row .bt-x{flex:none;margin-top:-3px}
.bt-gt-empty{font-size:12px;line-height:16px;color:var(--bt-ink-3)}
@media (prefers-reduced-motion:reduce){.bt-gs-pick{animation:none}}
`
