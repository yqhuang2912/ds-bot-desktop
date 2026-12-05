import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import test from 'node:test'
import { sshRoot, validateConnection } from '../src/host/ssh-transport.js'
import { install } from '../src/host/ssh-workbench.js'
import { taskWorkspaceBusy } from '../src/host/task-send.js'

test('SSH connection data requires an explicit pinned host identity', () => {
  const { publicKey } = generateKeyPairSync('ed25519')
  const hostKey = Buffer.concat([
    Buffer.from('\0\0\0\x0bssh-ed25519\0\0\0\x20'),
    publicKey.export({ type: 'spki', format: 'der' }).subarray(-32),
  ]).toString('base64')
  const input = { label: 'Loopback', host: '127.0.0.1', username: 'fixture', hostKey: `ssh-ed25519 ${hostKey}` }
  assert.deepEqual(validateConnection({ ...input, password: 'ignored' }), {
    ...input, port: 22, kind: 'ssh', terminalAllowed: false,
  })
  assert.throws(() => validateConnection({ ...input, hostKey: undefined }), { code: 'bot/invalid' })
  assert.throws(() => validateConnection({ ...input, host: '-invalid' }), { code: 'bot/invalid' })
  assert.throws(() => sshRoot('/test/\npretend'), { code: 'bot/invalid' })
  assert.equal(sshRoot('/test/a project'), '/test/a project')
})

test('local binding keeps the existing task folder and rejects a root override', async () => {
  const room = { id: 'task', taskGroup: true }
  const view = { taskId: 'task', environmentId: 'local-token', connection: 'local', root: '/existing' }
  const rt = {
    ctx: { on() {}, effect() {} },
    state: {},
    roomOf: id => id === room.id ? room : undefined,
    localTaskFolder: () => '/existing',
    teamFolder: () => '/existing',
    workspaceEndpoint: (name, body) => {
      assert.equal(name, 'environment')
      assert.deepEqual(body, { taskId: room.id })
      return view
    },
  }
  install(rt)
  await assert.rejects(rt.sshWorkbenchConfig('bind', {
    taskId: room.id, connection: 'local', root: '/other',
  }), { code: 'bot/invalid' })
  const plan = await rt.taskWorkspacePlan(room, 'local')
  assert.equal(plan.root, '/existing')
  assert.deepEqual(await rt.sshWorkbenchConfig('bind', { taskId: room.id, connection: 'local', planId: plan.planId }), view)
  await assert.rejects(rt.sshWorkbenchConfig('bind', { taskId: 'unknown', connection: 'local' }), { code: 'bot/not-found' })
  room.sshWorkbench = { connection: 'ssh-existing', environmentId: 'old-token' }
  rt.assertTaskWorkspaceIdle = () => { throw taskWorkspaceBusy() }
  const switchPlan = await rt.taskWorkspacePlan(room, 'local')
  await assert.rejects(rt.sshWorkbenchConfig('bind', switchPlan), { code: 'bot/invalid' })
  await assert.rejects(rt.sshWorkbenchConfig('bind', {
    taskId: room.id, connection: 'local', planId: switchPlan.planId,
  }), { code: 'bot/busy' })
})

test('an upgraded SSH task keeps its legacy Local path after v3 saved only the SSH targets', async () => {
  const sshA = { connection: 'ssh-a', root: '/remote/a', identity: 'old-a', environmentId: 'ssh-old' }
  const sshB = { root: '/remote/b', identity: 'new-b', managed: true, sharedRoot: '/remote' }
  const room = {
    id: 'task', taskGroup: true, taskWorkspaceManaged: true, workDir: '/legacy/project',
    sshWorkbench: { ...sshB, connection: 'ssh-b', environmentId: 'ssh-new' },
    taskWorkspaceTargets: { 'ssh-a': sshA, 'ssh-b': sshB },
  }
  const before = structuredClone(room)
  const rt = {
    ctx: { on() {}, effect() {} },
    state: { taskWorkspaceLocalRoot: '/new-local' },
    roomOf: id => id === room.id ? room : undefined,
    localTaskFolder: record => record.workDir ?? '/legacy/team',
    teamFolder: () => '/legacy/team',
    assertTaskWorkspaceIdle() {},
    save: async ({ prepare }) => prepare()?.commit(),
    inspectLocalTaskWorkspace: async record => {
      assert.equal(record, room)
      throw Object.assign(new Error('The old directory is missing'), { code: 'bot/not-found' })
    },
  }
  install(rt)
  const plan = await rt.taskWorkspacePlan(room, 'local')
  assert.equal(plan.root, '/legacy/project')
  assert.equal(plan.sharedRoot, null)
  assert.equal(plan.initialized, true)
  await assert.rejects(rt.sshWorkbenchConfig('bind', {
    taskId: room.id, connection: 'local', planId: plan.planId,
  }), { code: 'bot/workspace-unavailable' })
  assert.deepEqual(room, before)

  delete room.workDir
  assert.equal((await rt.taskWorkspacePlan(room, 'local')).root, '/legacy/team')
  delete room.taskWorkspaceTargets['ssh-a']
  const fresh = await rt.taskWorkspacePlan(room, 'local')
  assert.equal(fresh.initialized, false)
  assert.match(fresh.root, /[/\\]new-local[/\\]task-/)
})

test('SSH member tool guards fail closed for an unavailable target and retired session', () => {
  const sshWorkbench = { connection: 'missing' }
  const room = { id: 'ssh-task', taskGroup: true, sshWorkbench, segments: {} }
  const owner = { roomId: room.id, botId: 'bot' }
  let guard
  const rt = {
    ctx: { on() {}, effect() {}, tools: { register() {}, guard: callback => { guard = callback } } },
    state: {},
    roomOf: id => id === room.id ? room : undefined,
    groupOwners: new Map([['ssh-part', owner]]),
    pastOwners: new Map([['retired-part', owner]]),
  }
  install(rt)
  const call = (id, name) => guard({ agent: { session: { id } }, name })
  assert.match(call('ssh-part', 'bash'), /unavailable in an SSH task/)
  assert.match(call('ssh-part', 'read'), /unavailable in an SSH task/)
  assert.match(call('local-part', 'ssh_project_command'), /requires an SSH task/)
  assert.equal(call('local-part', 'bash'), undefined)
  room.sshWorkbench = undefined
  room.segments.bot = [{ sessionId: 'retired-part', sshEnvironment: true }]
  assert.match(call('retired-part', 'bash'), /unavailable in an SSH task/)
})

test('SSH tool scope adds group delegation without allowing local or background tools', () => {
  const binding = { connection: 'loopback', environmentId: 'ssh-project' }
  const room = { id: 'task', taskGroup: true, sshWorkbench: binding, members: ['manager'], sessions: { manager: 'manager-part' } }
  const owner = { roomId: room.id, botId: 'manager' }
  let guard
  const rt = {
    ctx: { on() {}, effect() {}, tools: { register() {}, guard: callback => { guard = callback } } },
    state: { workbenchConnections: { loopback: { id: 'loopback' } } },
    roomOf: id => id === room.id ? room : undefined,
    groupOwners: new Map([['manager-part', owner], ['old-part', owner]]),
    taskOwners: new Map([['background-part', owner]]),
  }
  install(rt)
  const restrictions = []
  const agent = { session: { id: 'manager-part' }, ctx: { tools: { restrict: policy => restrictions.push(policy) } } }
  rt.prepareSshAgent(agent)
  assert.deepEqual(restrictions, [{ allow: ['ssh_project_read', 'ssh_project_write', 'ssh_project_command'] }])
  assert.equal(guard({ agent, name: 'delegate_work' }), undefined)
  for (const name of ['read', 'bash', 'run_code', 'start_background_task', 'post_to_group']) {
    assert.match(guard({ agent, name }), /unavailable in an SSH task/)
  }
  assert.equal(rt.sshDelegationEnvironment({ agent }), binding.environmentId)
  for (const id of ['old-part', 'background-part']) {
    assert.throws(() => rt.sshDelegationEnvironment({ agent: { session: { id } } }), /require a current Bot session/)
  }
})
