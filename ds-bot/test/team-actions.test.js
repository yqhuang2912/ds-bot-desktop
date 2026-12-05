import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSource } from '../src/client/sources.js'
import { sectionFoldWrites, teamActions } from '../src/client/team-actions.js'

// The requests the actions send, and how many of them read the team again after.
function bench() {
  const sent = []
  let pulls = 0
  const call = async (name, body) => { sent.push([name, body]); return { ok: name } }
  const after = promise => promise.then((value) => { pulls++; return value })
  const ui = createSource({ settings: null, menu: 'open', palette: null, newChat: null })
  const actions = teamActions({ call, after, partFor: id => id, roster: createSource({}), ui })
  return { actions, sent, ui, pulls: () => pulls }
}

test('task creation shares in-flight writes and reuses the request until a form opens the room', async () => {
  const sent = []
  const delayed = Promise.withResolvers()
  const room = { id: 'created' }
  const actions = teamActions({
    after: promise => promise,
    call(endpoint, payload) {
      sent.push([endpoint, payload])
      return sent.length === 1 ? delayed.promise : Promise.resolve(room)
    },
  })
  const members = ['chief', 'writer', 'coder']
  const options = { admin: 'chief', sectionId: 'ops' }
  const leftForm = () => false
  const openRoom = value => { assert.equal(value, room); return true }
  const first = actions.createTaskRoom(members, options, leftForm)
  const reopened = actions.createTaskRoom(['chief', 'coder', 'writer'], options, leftForm)
  assert.equal(sent.length, 1)
  delayed.reject(new Error('Lost response'))
  await assert.rejects(first, /Lost response/)
  await assert.rejects(reopened, /Lost response/)
  await actions.createTaskRoom(members, options, leftForm)
  await actions.createTaskRoom(members, options, openRoom)
  await actions.createTaskRoom(members, options, openRoom)
  const [endpoint, payload] = sent[0]
  assert.equal(endpoint, 'create-room')
  assert.match(payload.requestId, /^[0-9a-f]{32}$/u)
  assert.deepEqual(payload, { members, ...options, name: undefined, greet: true, taskGroup: true, requestId: payload.requestId })
  assert.equal(sent[1][1].requestId, payload.requestId)
  assert.equal(sent[2][1].requestId, payload.requestId)
  assert.notEqual(sent[3][1].requestId, payload.requestId)
})

test('a lost task response restores the original payload after reload and a refusal releases it', async () => {
  const persisted = new Map()
  const storage = {
    getItem: key => persisted.get(key),
    setItem: (key, value) => persisted.set(key, value),
    removeItem: key => persisted.delete(key),
  }
  const sent = []
  const errors = [new Error('Lost response'), Object.assign(new Error('Choose another name'), { code: 'bot/refused' })]
  const setup = () => teamActions({
    storage,
    after: promise => promise,
    async call(_endpoint, payload) {
      sent.push(payload)
      if (errors.length > 0) throw errors.shift()
      return { id: 'room' }
    },
  })
  await assert.rejects(setup().createTaskRoom(['chief', 'writer'], { admin: 'chief', name: 'Draft' }, () => false), /Lost response/)
  const restarted = setup()
  assert.equal(restarted.pendingTaskCreation().name, 'Draft')
  await assert.rejects(restarted.createTaskRoom(['chief', 'coder'], { admin: 'chief', name: 'Other' }, () => false), /Choose another name/)
  assert.deepEqual(JSON.parse(JSON.stringify(sent[0])), sent[1])
  assert.equal(restarted.pendingTaskCreation(), undefined)
  await restarted.createTaskRoom(['chief', 'coder'], { admin: 'chief', name: 'Corrected' }, () => true)
  assert.notEqual(sent[2].requestId, sent[1].requestId)
  assert.equal(sent[2].name, 'Corrected')
  assert.equal(setup().pendingTaskCreation(), undefined)
})

test('a deleted task response releases only its pending creation and waits for explicit submission', async () => {
  let saved
  const storage = {
    getItem: () => saved,
    setItem: (_key, value) => { saved = value },
    removeItem: () => { saved = undefined },
  }
  const sent = []
  const deleted = Object.assign(new Error('This task has been deleted.'), { code: 'bot/task-deleted' })
  const setup = (call, ui) => teamActions({ storage, ui, after: promise => promise, call })
  const original = setup(async (_endpoint, payload) => {
    sent.push(payload)
    throw new Error('Lost response')
  })
  const originalMembers = ['chief', 'coder']
  const originalOptions = { admin: 'chief', name: 'Draft', sectionId: 'ops' }
  const unexpected = () => assert.fail('deleted task should not navigate')
  await assert.rejects(original.createTaskRoom(originalMembers, originalOptions, unexpected), /Lost response/)
  const delayed = Promise.withResolvers()
  const anotherForm = createSource({ settings: { page: 'groups', id: 'new:task-group', sectionId: 'ops' } })
  const before = anotherForm.getSnapshot()
  const early = setup((_endpoint, payload) => { sent.push(payload); return delayed.promise }, anotherForm)
  const oldReply = early.createTaskRoom(originalMembers, originalOptions, unexpected)
  const current = setup(async (_endpoint, payload) => {
    sent.push(payload)
    if (payload.requestId === sent[0].requestId) throw deleted
    throw new Error('Another lost response')
  })
  await assert.rejects(current.createTaskRoom(originalMembers, originalOptions, unexpected), { code: 'bot/task-deleted' })
  assert.equal(saved, undefined)
  assert.equal(current.pendingTaskCreation(), undefined)
  assert.equal(sent.length, 3)
  assert.ok(sent.every(payload => payload.requestId === sent[0].requestId))
  await assert.rejects(current.createTaskRoom(['chief', 'writer'], { ...originalOptions, name: 'Changed' }, unexpected), /Another lost response/)
  assert.notEqual(sent[3].requestId, sent[0].requestId)
  assert.equal(sent[3].name, 'Changed')
  delayed.reject(deleted)
  await assert.rejects(oldReply, { code: 'bot/task-deleted' })
  assert.equal(early.pendingTaskCreation(), undefined)
  assert.deepEqual(JSON.parse(saved), current.pendingTaskCreation())
  assert.notEqual(anotherForm.getSnapshot(), before)
  assert.equal(anotherForm.getSnapshot().settings, before.settings)
  assert.equal(sent.length, 4)
})

test('rapid section folds save in order, keeping the latest intent visible until it settles', async () => {
  const roster = createSource({ sections: [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }], revision: 1 })
  const ui = createSource({})
  const writes = [Promise.withResolvers(), Promise.withResolvers()]
  const sent = []
  const foldWrites = sectionFoldWrites()
  const actions = teamActions({
    roster, ui,
    call: (name, body) => { sent.push([name, body]); return writes[sent.length - 1].promise },
    after: () => assert.fail('folding should not pull the roster again'),
    foldWrites,
  })
  const first = actions.saveSection({ id: 'one', collapsed: true })
  const second = actions.saveSection({ id: 'one', collapsed: false })
  assert.deepEqual(ui.getSnapshot().sectionFolds, { one: false })
  await Promise.resolve()
  assert.deepEqual(sent, [['section-save', { id: 'one', collapsed: true, withRevision: true }]])

  const latestSections = [{ id: 'one', name: 'Renamed' }, { id: 'two', name: 'Two', collapsed: true }]
  roster.set({ sections: latestSections, revision: 2 })
  writes[0].resolve({ section: { id: 'one', name: 'One', collapsed: true }, revision: 3 })
  await first
  assert.deepEqual(ui.getSnapshot().sectionFolds, { one: false })
  assert.deepEqual(sent[1], ['section-save', { id: 'one', collapsed: false, withRevision: true }])
  writes[1].reject(new Error('save failed'))
  await assert.rejects(second, /save failed/)
  assert.deepEqual(ui.getSnapshot().sectionFolds, {})
  assert.deepEqual(roster.getSnapshot(), {
    sections: [{ id: 'one', name: 'Renamed', collapsed: true }, latestSections[1]], revision: 2,
  })
  assert.deepEqual(foldWrites.reconcile(latestSections, 2), roster.getSnapshot().sections)
  assert.equal(foldWrites.reconcile(latestSections, 3), latestSections)
})

test('section edits other than a standalone fold still refresh the roster', async () => {
  const { actions, sent, pulls } = bench()
  await actions.saveSection({})
  await actions.saveSection({ id: 'one', name: 'Renamed', collapsed: true })
  await actions.saveSection({ id: 'one', color: null })
  assert.deepEqual(sent, [
    ['section-save', {}],
    ['section-save', { id: 'one', name: 'Renamed', collapsed: true }],
    ['section-save', { id: 'one', color: null }],
  ])
  assert.equal(pulls(), 3)
})

test('ChatGPT uses only account endpoints, never provider keys or relay credentials', async () => {
  const { actions, sent } = bench()
  await actions.chatgpt()
  await actions.chatgptSignIn({ consent: true })
  await actions.chatgptCancel()
  await actions.chatgptSignOut()
  await actions.chatgptModels()
  assert.deepEqual(sent, [
    ['chatgpt', undefined],
    ['chatgpt-sign-in', { consent: true }],
    ['chatgpt-cancel', undefined],
    ['chatgpt-sign-out', undefined],
    ['chatgpt-models', undefined],
  ])
})

test('every window reaches the host model providers, and key changes read the team again', async () => {
  const { actions, sent, pulls } = bench()
  await actions.providers()
  await actions.setProviderKey('deepseek-official', 'sk-test-ok')
  await actions.setProviderKey('deepseek-official', null)
  await actions.addProvider({ provider: 'router', key: 'k' })
  await actions.providerModels({ baseURL: 'https://gateway.example/v1', api: 'openai-completions', key: '' })
  await actions.removeProvider('router')
  assert.deepEqual(sent, [
    ['providers', undefined],
    ['provider-key', { provider: 'deepseek-official', value: 'sk-test-ok' }],
    ['provider-key', { provider: 'deepseek-official', value: null }],
    ['provider-add', { provider: 'router', key: 'k' }],
    ['provider-models', { baseURL: 'https://gateway.example/v1', api: 'openai-completions', key: '' }],
    ['provider-remove', { provider: 'router' }],
  ])
  // Reads (the list and a model discovery) leave the team as it is.
  assert.equal(pulls(), 4)
})

test('capability choices send the channel mode and refresh the roster after saving', async () => {
  const { actions, sent, pulls } = bench()
  await actions.setBotCapability('chief', 'echo', true)
  await actions.setBotCapability('chief', 'echo', true, 'catalog')
  await actions.setBotCapability('chief', 'echo', false)
  assert.deepEqual(sent, [
    ['bot-capability', { botId: 'chief', name: 'echo', attached: true, mode: 'always' }],
    ['bot-capability', { botId: 'chief', name: 'echo', attached: true, mode: 'catalog' }],
    ['bot-capability', { botId: 'chief', name: 'echo', attached: false, mode: 'always' }],
  ])
  assert.equal(pulls(), 3)
})

test('Retry after a failed turn asks the host to resume the Bot, with nothing but its id', async () => {
  const { actions, sent, pulls } = bench()
  await actions.resume('chief')
  assert.deepEqual(sent, [['resume', { botId: 'chief' }]])
  assert.equal(pulls(), 1)
})

test('openModels opens DS Bot settings on the Models page and closes the menus', () => {
  const { actions, ui } = bench()
  actions.openModels()
  assert.deepEqual(ui.getSnapshot().settings, { page: 'models', id: null })
  assert.equal(ui.getSnapshot().menu, null)
  actions.openSettings()
  assert.deepEqual(ui.getSnapshot().settings, { page: 'general', id: null })
})

test('the details status line asks the host for one Bot\'s current part', async () => {
  const { actions, sent, pulls } = bench()
  await actions.runStats('chief')
  assert.deepEqual(sent, [['run-stats', { botId: 'chief' }]])
  // A read: it does not pull the whole team again.
  assert.equal(pulls(), 0)
})

test('computerAppAnswer refreshes team state and approval island stays mutually exclusive with goal panels (#1623)', async () => {
  const { actions, sent, ui, pulls } = bench()
  await actions.computerAppAnswer('ask-1', 'once')
  assert.deepEqual(sent, [['computer-app-answer', { id: 'ask-1', answer: 'once' }]])
  assert.equal(pulls(), 1)
  actions.composeGoal('r1')
  assert.equal(ui.getSnapshot().goalCompose, 'r1')
  assert.equal(ui.getSnapshot().approvalOpen, null)
  actions.toggleApproval('r1')
  assert.equal(ui.getSnapshot().approvalOpen, 'r1')
  assert.equal(ui.getSnapshot().goalOpen, null)
  assert.equal(ui.getSnapshot().goalCompose, null)
  actions.toggleGoal('r1')
  assert.equal(ui.getSnapshot().goalOpen, 'r1')
  assert.equal(ui.getSnapshot().approvalOpen, null)
})
