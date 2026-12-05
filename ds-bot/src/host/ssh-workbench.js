import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix, resolve } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { customAlphabet } from 'nanoid'
import { sshTerminals } from './ssh-workbench-terminal.js'
import { remoteRootName, sshError, sshRequest, sshRoot, validateConnection } from './ssh-transport.js'
import { taskWorkspaceBusy } from './task-send.js'
import { taskWorkspaceProject } from './task-workspace-project.js'

const tools = new Set(['ssh_project_read', 'ssh_project_write', 'ssh_project_command'])
const coordinationTools = new Set(['list_bots', 'group_todo', 'group_relay', 'delegate_work'])
const unavailable = 'This tool is unavailable in an SSH task. Use ssh_project_read, ssh_project_write, or ssh_project_command for the bound project.'
const stale = () => sshError('The task workspace environment changed', 'bot/stale')
const aborted = () => sshError('SSH project operation cancelled', 'bot/aborted')
const offline = () => sshError('The SSH project is offline. Refresh the environment to reconnect.', 'bot/unavailable')
const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }
const pathParam = { type: 'string', required: true, description: 'A relative file path inside this task’s SSH project' }
const canWrite = mode => ['workspace-write', 'danger-full-access'].includes(mode)
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const sshIdentity = connection => connection && [connection.host, connection.port, connection.username, connection.hostKey].join('\0')
const notInitialized = () => sshError('Initialize a workspace for this task first.', 'bot/workspace-uninitialized')
const workspaceId = customAlphabet('0123456789abcdefghijklmnopqrstuvwxyz', 20)
const allocationAttempts = 5

export function install(rt) {
  const { ctx, state } = rt
  const transitions = new Set()
  const bindingAttempts = new Map()
  const lifetimes = new Map()
  const rememberedSessions = new Set()
  const restrictedAgents = new WeakSet()
  const offlineBindings = new WeakSet()
  const shutdown = new AbortController()
  let localDirectory
  const taskRoom = taskId => {
    const room = typeof taskId === 'string' ? rt.roomOf(taskId) : undefined
    if (!room || room.id !== taskId || room.taskGroup !== true) throw sshError('Unknown workspace task', 'bot/not-found')
    return room
  }
  const connectionOf = room => room.sshWorkbench?.connection ?? (room.workbenchConnection === 'local' ? undefined : room.workbenchConnection)
  const fromSession = id => {
    const owner = id === undefined ? undefined : rt.groupOwners?.get(id) ?? rt.taskOwners?.get(id) ?? rt.pastOwners?.get(id)
    const room = owner === undefined ? rt.roomOf(id) : rt.roomOf(owner.roomId)
    if (room?.segments?.[owner?.botId]?.some(part => part.sessionId === id && part.sshEnvironment === true)) return { room, owner }
    return connectionOf(room ?? {}) === undefined && !transitions.has(room?.id) ? undefined : { room, owner }
  }
  const sshSession = id => fromSession(id) !== undefined || rememberedSessions.has(id)
  const matches = ({ taskId, room, binding, connection }) => !shutdown.signal.aborted && rt.readOnly?.() === undefined
    && rt.roomOf(taskId) === room && room.taskGroup === true && room.sshWorkbench === binding
    && sshIdentity(state.workbenchConnections?.[connection.id]) === sshIdentity(connection)
  const current = environment => matches(environment) && !transitions.has(environment.taskId)
  const botPolicy = (room, bot) => {
    if (!bot || rt.isLocalAgentRef?.(bot.model ?? bot.appliedModel)) return {}
    const permission = room.permission ?? bot.permission
    if (permission === 'review') return { read: true, write: true, command: false }
    try {
      const presets = ctx.get?.('permissionPresets')
      const preset = presets.resolve(permission ?? presets.catalog().defaultPreset)
      const write = canWrite(preset.sandbox)
      return { read: true, write, command: write && preset.approval === 'ask' }
    } catch {
      return { read: true }
    }
  }
  const terminalPermission = ({ room, connection }) => {
    if (!state.workbenchConnections?.[connection.id]?.terminalAllowed) return false
    if (room.permission === undefined || room.permission === 'review') return true
    try {
      const sandbox = ctx.get?.('permissionPresets')?.resolve(room.permission)?.sandbox
      return typeof sandbox === 'string' && sandbox !== 'read-only'
    } catch {
      return false
    }
  }

  const terminal = sshTerminals(rt, environment => current(environment)
    && !offlineBindings.has(environment.binding) && terminalPermission(environment))
  const scope = (room) => {
    const binding = room.sshWorkbench
    const connection = binding && state.workbenchConnections?.[binding.connection]
    if (transitions.has(room.id)) throw stale()
    if (!connection || !current({ taskId: room.id, room, binding, connection })) {
      throw sshError('The SSH task target is unavailable')
    }
    const environment = { taskId: room.id, room, binding, connection }
    return { ...environment, project: taskWorkspaceProject(room, binding.root, targetOf(room, connection.id)?.managed === true, connection.id),
      terminalAllowed: terminalPermission(environment) && terminal.supported() }
  }
  const signalFor = (environment, signal) => {
    let lifetime = lifetimes.get(environment.binding)
    if (!lifetime) {
      lifetime = { environment, controller: new AbortController() }
      lifetimes.set(environment.binding, lifetime)
    }
    return AbortSignal.any([shutdown.signal, lifetime.controller.signal, ...(signal ? [signal] : [])])
  }
  const invoke = async (environment, request, signal, authorize) => {
    const verify = () => {
      if (!current(environment)) throw stale()
      if (request.action !== 'environment' && offlineBindings.has(environment.binding)) throw offline()
      authorize?.()
    }
    verify()
    if (signal?.aborted) throw aborted()
    const { binding, connection } = environment
    const result = await sshRequest(connection, { ...request, root: binding.root, identity: binding.identity }, signalFor(environment, signal), verify)
    verify()
    if (result.root !== binding.root) throw stale()
    if (signal?.aborted) throw aborted()
    return result
  }
  const view = (environment, result, offlineReason) => {
    const { taskId, room, binding, connection, project, terminalAllowed } = environment
    if (!result) {
      return { taskId, environmentId: binding.environmentId, connection: connection.id, root: binding.root, ...project,
        status: 'offline', offlineReason, host: connection.host, label: connection.label,
        terminalAllowed: false, git: { status: 'unavailable' },
        capabilities: { git: false, workspaceList: false, workspaceRead: false, workspaceSearch: false,
          workspaceWatch: false, workspaceOpen: false, workspaceChanges: false,
          terminal: false, botRead: false, botWrite: false, botCommand: false, localAgent: false, background: false } }
    }
    const policies = room.members.map(botId => botPolicy(room, rt.botOf(botId)))
    return { taskId, environmentId: binding.environmentId, connection: connection.id, root: result.root, ...project,
      status: 'ready', terminalAllowed, git: result.git, host: result.host, label: connection.label,
      capabilities: {
        git: result.git.status !== 'unavailable', workspaceList: true, workspaceRead: true,
        workspaceSearch: false, workspaceWatch: false, workspaceOpen: false, workspaceChanges: false,
        terminal: terminalAllowed, botRead: policies.some(policy => policy.read),
        botWrite: policies.some(policy => policy.write), botCommand: policies.some(policy => policy.command),
        localAgent: false, background: false, botCommandPermission: 'approval-required',
      } }
  }

  async function probe(environment, signal) {
    const { binding } = environment
    let result
    try {
      result = await invoke(environment, { action: 'environment' }, signal)
    } catch (error) {
      if (!current(environment)) throw stale()
      if (signal?.aborted) throw aborted()
      if (error.code !== 'bot/refused') throw error
      offlineBindings.add(binding)
      lifetimes.get(binding)?.controller.abort()
      lifetimes.delete(binding)
      await terminal.prune()
      if (!current(environment)) throw stale()
      if (signal?.aborted) throw aborted()
      return view(environment, undefined, error.message)
    }
    offlineBindings.delete(binding)
    return view(environment, result)
  }

  const localDefault = () => resolve(rt.teamFolder() ?? rt.defaultTeamFolder())
  const localRootKey = () => state.taskWorkspaceLocalRoot ?? localDefault()
  const localSettings = async () => ({ id: 'local', root: state.taskWorkspaceLocalRoot ?? join(await rt.realBeyond(localDefault()), 'Tasks') })
  const activeConnection = room => room.taskWorkspacePending ? null : connectionOf(room) ?? 'local'
  const activeId = room => room.taskWorkspacePending ? null : room.sshWorkbench?.environmentId ?? room.localTaskEnvironment?.environmentId ?? null
  const targetOf = (room, id) => room.taskWorkspaceTargets?.[id]
    ?? (room.sshWorkbench?.connection === id ? room.sshWorkbench : undefined)
  const legacyLocal = room => !room.taskWorkspacePending
    && (activeConnection(room) === 'local' || room.taskWorkspaceTargets === undefined
      || Object.entries(room.taskWorkspaceTargets).some(([id, target]) => id !== 'local' && !target.managed))
  const savedConnection = id => typeof id === 'string' && Object.hasOwn(state.workbenchConnections ?? {}, id)
    ? state.workbenchConnections[id] : undefined
  const planInputs = (room, id) => [
    activeConnection(room), activeId(room), room.permission, rt.localTaskFolder(room), targetOf(room, id),
    id === 'local' ? localRootKey() : [sshIdentity(savedConnection(id)), savedConnection(id)?.root, savedConnection(id)?.terminalAllowed],
  ]

  const plannedPath = (id, root) => (id === 'local' ? join : posix.join)(root, `task-${workspaceId()}`)
  const matchesPlan = (room, id, inputs) => rt.roomOf(room.id) === room && inputs === digest(planInputs(room, id))

  async function writeIntent(room, id, inputs, sharedRoot, replace, verify) {
    let intent
    await rt.save({ required: true, prepare: () => {
      if (!matchesPlan(room, id, inputs)) throw stale()
      verify?.()
      const existing = room.taskWorkspaceIntent?.[id]
      if (existing?.inputs === inputs && existing !== replace) {
        intent = existing
        return
      }
      const root = plannedPath(id, sharedRoot)
      intent = { root, planRoot: replace?.planRoot ?? root, inputs, owner: randomUUID() }
      const intents = { ...room.taskWorkspaceIntent, [id]: intent }
      const nextRoom = { ...room, taskWorkspaceIntent: intents }
      return {
        snapshot: { rooms: { ...state.rooms, [room.id]: nextRoom } },
        commit: () => { room.taskWorkspaceIntent = intents },
      }
    } })
    return intent
  }

  async function planFor(room, id, preview = true) {
    const local = id === 'local'
    const connection = local ? undefined : savedConnection(id)
    if (!local && connection?.kind !== 'ssh') throw sshError('Select a saved SSH connection', 'bot/invalid')
    const inputs = digest(planInputs(room, id))
    const target = targetOf(room, id)
    const legacy = local && legacyLocal(room)
    const initialized = target !== undefined || legacy
    const sharedRoot = initialized ? target?.sharedRoot ?? null : local ? (await localSettings()).root : connection.root ?? null
    let root = target?.root ?? (legacy ? rt.localTaskFolder(room) : undefined)
    if (!matchesPlan(room, id, inputs)) throw stale()
    let intent
    if (!initialized) {
      if (sharedRoot === null) throw sshError('Set a shared root for this SSH connection in settings.', 'bot/workspace-unconfigured')
      const saved = room.taskWorkspaceIntent?.[id]
      intent = saved?.inputs === inputs ? saved : preview ? await writeIntent(room, id, inputs, sharedRoot) : undefined
      if (!intent || !matchesPlan(room, id, inputs)) throw stale()
      root = intent.planRoot
    }
    if (typeof root !== 'string') throw sshError('The existing local task directory is unavailable.', 'bot/workspace-unavailable')
    const view = { status: 'planned', taskId: room.id, connection: id, root, sharedRoot, planId: digest([room.id, id, root, inputs]),
      ...taskWorkspaceProject(room, root, !initialized || target?.managed === true, id),
      initialized, environmentId: activeId(room), terminalAllowed: false, capabilities: {} }
    return preview ? view : { view, intent, inputs }
  }

  function connectionTasks(id) {
    return Object.values(state.rooms ?? {}).filter(room => activeConnection(room) === id || targetOf(room, id)
      || bindingAttempts.get(room.id)?.connection === id)
      .map(room => ({ id: room.id, name: room.name, active: activeConnection(room) === id }))
  }

  function connectionView(connection) {
    const tasks = connectionTasks(connection.id)
    return { ...connection, root: connection.root ?? null, usageCount: tasks.length, tasks }
  }

  async function saveConnection(body, deleting = false) {
    const id = body.id ?? (deleting ? undefined : `ssh-${randomUUID()}`)
    if (typeof id !== 'string' || id === 'local') throw sshError('Select a saved SSH connection', 'bot/invalid')
    const previous = savedConnection(id)
    if ((body.id !== undefined || deleting) && !previous) throw sshError('Unknown SSH connection', 'bot/not-found')
    if (typeof body.root === 'string' && body.root.split('/').some(part => part === '.' || part === '..')) {
      throw sshError('The SSH workspace root must not contain . or .. sections', 'bot/invalid')
    }
    const root = body.root === undefined ? previous?.root : body.root === null ? undefined : sshRoot(posix.normalize(sshRoot(body.root)).replace(/\/$/u, ''))
    const connection = deleting ? undefined : { ...validateConnection({ ...previous, ...body }), id, root }
    await rt.save({ required: true, prepare: () => {
      if (savedConnection(id) !== previous) throw stale()
      const tasks = connectionTasks(id)
      if (tasks.length && (deleting || sshIdentity(previous) !== sshIdentity(connection))) {
        throw Object.assign(sshError('This connection is used by task workspaces.', 'bot/workspace-connection-in-use'),
          { details: { id, usageCount: tasks.length, tasks } })
      }
      const connections = { ...state.workbenchConnections }
      if (deleting) delete connections[id]
      else connections[id] = connection
      return { snapshot: { workbenchConnections: connections }, commit: () => { state.workbenchConnections = connections } }
    } })
    return deleting ? { id } : { connection: connectionView(connection) }
  }

  function assertUnclaimed(room, id, root) {
    const fold = value => id === 'local' && (process.platform === 'win32' || process.platform === 'darwin')
      ? value?.toLowerCase() : value
    const key = fold(root)
    if (Object.values(state.rooms ?? {}).some(other => other !== room && (
      fold(targetOf(other, id)?.root) === key
      || id === 'local' && !other.taskWorkspacePending && fold(rt.localTaskFolder(other)) === key
    ))) throw sshError('Another task already owns the planned directory.', 'bot/workspace-conflict')
  }

  async function allocate(room, plan, inputs, intent, initialize, verify) {
    for (let attempt = 0; attempt < allocationAttempts; attempt++) {
      verify()
      try {
        assertUnclaimed(room, plan.connection, intent.root)
        return await initialize(intent.root, intent.owner)
      } catch (error) {
        if (error.code !== 'bot/workspace-conflict') throw error
        if (attempt === allocationAttempts - 1) {
          throw Object.assign(sshError('Could not allocate a unique task directory. Try again.', error.code), { details: { managed: true } })
        }
      }
      intent = await writeIntent(room, plan.connection, inputs, plan.sharedRoot, intent, () => {
        verify()
        rt.assertTaskWorkspaceIdle(room)
      })
    }
  }

  async function switchWorkspace(room, body, signal) {
    const { connection: id, planId } = body
    const local = id === 'local'
    const previous = room.taskWorkspaceReceipt
    if (previous?.planId === planId && activeConnection(room) === id && activeId(room) === previous.environmentId) {
      return rt.workspaceEndpoint('environment', { taskId: room.id, environmentId: previous.environmentId }, signal)
    }
    await rt.recoverLegacyTaskInputs?.(room)
    const { view: plan, inputs, intent } = await planFor(room, id, false)
    if (planId !== plan.planId) throw stale()
    const connection = savedConnection(id)
    const first = room.taskWorkspacePending === true
    const target = targetOf(room, id)
    const verify = () => {
      if (signal?.aborted || shutdown.signal.aborted) throw aborted()
      if (rt.readOnly?.() !== undefined || !matchesPlan(room, id, inputs)) throw stale()
      if (!local && room.members.some(botId => rt.isLocalAgentRef?.(rt.botOf(botId)?.model ?? rt.botOf(botId)?.appliedModel))) {
        throw sshError('Local agent CLIs are unavailable in SSH tasks. Choose model API Bots.')
      }
    }
    verify()
    if (id === activeConnection(room) && plan.initialized) return rt.workspaceEndpoint('environment', { taskId: room.id }, signal)
    rt.assertTaskWorkspaceIdle(room)
    const operationSignal = AbortSignal.any([shutdown.signal, ...(signal ? [signal] : [])])
    let result
    let place
    if (local) {
      place = intent ? await allocate(room, plan, inputs, intent,
        (root, owner) => rt.initializeLocalTaskFolder({ sharedRoot: plan.sharedRoot, root }, owner, verify), verify)
        : await rt.inspectLocalTaskWorkspace(target ? { ...room, workDir: target.root } : room)
      if (target && place.identity !== target.identity) throw sshError('The existing local task directory changed.', 'bot/workspace-unavailable')
    } else {
      const requestAt = async (root, request) => {
        let answer
        try {
          answer = await sshRequest(connection, request, operationSignal, verify)
        } catch (error) {
          if (error.code !== 'bot/refused') throw error
          throw sshError(error.message, 'bot/unavailable')
        }
        if (answer.root !== root) throw sshError('The SSH task directory changed.', 'bot/workspace-unavailable')
        return answer
      }
      result = intent ? await allocate(room, plan, inputs, intent,
        (root, owner) => requestAt(root, { action: 'initialize', root: plan.sharedRoot, name: posix.basename(root), owner }), verify)
        : await requestAt(target.root, { action: 'environment', root: target.root, identity: target.identity })
      place = { root: result.root, identity: result.identity }
    }
    verify()

    const sshEnvironment = connectionOf(room) !== undefined
    const targets = { ...room.taskWorkspaceTargets }
    if (room.sshWorkbench) targets[room.sshWorkbench.connection] ??= room.sshWorkbench
    if (!local && !targets.local && legacyLocal(room)) {
      try {
        targets.local = await rt.inspectLocalTaskWorkspace(room)
      } catch (error) {
        if (!['bot/not-found', 'bot/refused'].includes(error.code)) throw error
      }
    }
    targets[id] = { ...place, ...(plan.sharedRoot ? { sharedRoot: plan.sharedRoot } : {}), ...(plan.managed ? { managed: true } : {}) }
    const localEnvironment = local ? rt.prepareLocalTaskEnvironment(room, place) : undefined
    const binding = local ? undefined : { connection: id, ...place, environmentId: randomUUID() }
    const environmentId = localEnvironment?.environmentId ?? binding.environmentId
    const description = local ? await rt.describeLocalTaskEnvironment(localEnvironment, signal, plan.managed) : undefined
    verify()
    rt.assertTaskWorkspaceIdle(room)
    let relayId
    let committed = false
    try {
      if (first) {
        relayId = await rt.createSession(room.name, { dir: local ? place.root : await rt.real(rt.home), strictDir: true })
        if (local && (await rt.inspectLocalTaskWorkspace({ ...room, taskWorkspacePending: false, workDir: place.root })).identity !== place.identity) throw stale()
      }
      await rt.save({ required: true, prepare: () => {
        verify()
        rt.assertTaskWorkspaceIdle(room)
        if (local) rt.assertLocalTaskIdentity(place)
        transitions.add(room.id)
        const intents = { ...room.taskWorkspaceIntent }
        delete intents[id]
        const nextRoom = { ...room, ...(first ? { sessionId: relayId } : {}),
          taskWorkspaceManaged: room.taskWorkspaceManaged || plan.sharedRoot !== null || undefined,
          taskWorkspacePending: undefined, taskWorkspaceGreet: undefined, taskWorkspaceTargets: targets,
          taskWorkspaceIntent: Object.keys(intents).length ? intents : undefined,
          taskWorkspaceReceipt: { planId, environmentId },
          workDir: local ? place.root : room.workDir, workbenchConnection: local ? undefined : id, sshWorkbench: binding, localTaskEnvironment: localEnvironment, sessions: {},
          segments: Object.fromEntries(Object.entries(room.segments ?? {}).map(([botId, parts]) =>
            [botId, parts.map(part => part.sshEnvironment === undefined ? { ...part, sshEnvironment } : part)])) }
        const retiredParts = [...(state.retiredParts ?? [])]
        for (const [botId, sessionId] of Object.entries(room.sessions ?? {})) {
          ;(nextRoom.segments[botId] ??= []).push({ sessionId, endedAt: Date.now(), sshEnvironment })
          retiredParts.push({ botId, sessionId })
        }
        return {
          snapshot: { rooms: { ...state.rooms, [room.id]: nextRoom }, retiredParts: retiredParts.length ? retiredParts : undefined },
          commit: () => {
            if (sshEnvironment) for (const sessionId of Object.values(room.sessions ?? {})) rememberedSessions.add(sessionId)
            Object.assign(room, nextRoom)
            if (retiredParts.length) state.retiredParts = retiredParts
            committed = true
          },
        }
      } })
    } finally {
      transitions.delete(room.id)
      if (!committed && relayId) await ctx.workspaceRegistry.archiveSession(relayId, { stopActivity: true }).catch(() => {})
    }
    void rt.retireParts?.()
    return local ? description : view(scope(room), result)
  }

  function bind(body, signal) {
    const room = taskRoom(body.taskId)
    if (body.root !== undefined || typeof body.planId !== 'string') throw sshError('Preview and confirm the task workspace first.', 'bot/invalid')
    const existing = bindingAttempts.get(room.id)
    if (existing) {
      if (existing.planId === body.planId && existing.connection === body.connection) return existing.result
      throw taskWorkspaceBusy()
    }
    const greet = room.taskWorkspaceGreet === true
    const result = switchWorkspace(room, body, signal).catch(error => {
      if (error.code?.startsWith('bot/') && !['bot/refused', 'bot/not-found'].includes(error.code)) throw error
      if (error.code === 'bot/refused') throw error
      throw Object.assign(sshError('Could not complete the task workspace setup.', 'bot/workspace-unavailable'), { cause: error })
    }).finally(() => {
      bindingAttempts.delete(room.id)
      void terminal.prune()
    })
    bindingAttempts.set(room.id, { planId: body.planId, connection: body.connection, result })
    if (room.taskWorkspacePending) void result.then(async environment => {
      if (rt.roomOf(room.id) !== room || room.taskWorkspacePending) return
      await rt.selectRoomSession?.(rt.sessionOfRoom(room), room).catch(error => {
        rt.warn('ds-bot: preparing the relay for %s failed: %s', room.name, error)
      })
      if (greet) await rt.greetRoom(room.id, environment.environmentId)
    }).catch(error => {
      if (!room.taskWorkspacePending) rt.warn('ds-bot: greeting in %s failed: %s', room.name, error)
    })
    return result
  }

  function botEnvironment(exec) {
    const sessionId = exec.agent?.session?.id ?? exec.agent?.id
    const place = fromSession(sessionId)
    if (!place?.owner || rt.groupOwners?.get(sessionId) !== place.owner
      || place.room.sessions?.[place.owner.botId] !== sessionId || !place.room.members.includes(place.owner.botId)) {
      throw sshError('SSH project tools require a current Bot session in this task')
    }
    rememberedSessions.add(sessionId)
    const environment = scope(place.room)
    if (offlineBindings.has(environment.binding)) throw offline()
    return environment
  }
  const mode = exec => ctx.get?.('sandboxPolicy')?.resolve?.({ session: exec.agent.session })?.mode
  const policyFor = (environment, exec) => botPolicy(environment.room, rt.botOf(rt.groupOwners.get(exec.agent.session.id)?.botId))
  const verifyBot = (environment, exec) => {
    if (botEnvironment(exec).binding !== environment.binding) throw stale()
  }
  const commandMode = (environment, exec) => {
    if (!canWrite(mode(exec)) || !policyFor(environment, exec).command
      || ctx.get?.('approval')?.overrideOf?.(exec.agent.session) === 'never') {
      throw sshError('SSH project commands require interactive one-time approval')
    }
  }

  const register = (definition) => ctx.tools?.register(defineTool({ ...definition, output }), {
    when: ({ agent }) => sshSession(agent?.session?.id),
  })
  register({
    name: 'ssh_project_read', description: 'Read a UTF-8 file from this task’s bound SSH project.',
    parameters: { path: pathParam },
    async execute(args, exec) {
      const environment = botEnvironment(exec)
      const { host, root, kind, text, truncated } = await invoke(environment, { action: 'read', path: args.path }, exec.signal,
        () => verifyBot(environment, exec))
      if (kind !== 'text') throw sshError('Select a regular UTF-8 project file')
      return JSON.stringify({ host, root, path: args.path, text, truncated })
    },
  })
  register({
    name: 'ssh_project_write', description: 'Create or replace one UTF-8 file in this task’s bound SSH project.',
    parameters: { path: pathParam, text: { type: 'string', required: true, description: 'Complete new file content' } },
    async execute(args, exec) {
      const environment = botEnvironment(exec)
      if (Buffer.byteLength(args.text) > 256 * 1024) throw sshError('SSH project file is too large', 'bot/invalid')
      return JSON.stringify(await invoke(environment, { action: 'write', path: args.path, text: args.text }, exec.signal, () => {
        verifyBot(environment, exec)
        if (!canWrite(mode(exec)) || !policyFor(environment, exec).write) throw sshError('This task’s permission preset does not allow SSH writes')
      }))
    },
  })
  register({
    name: 'ssh_project_command', description: 'Run one foreground command in the SSH project root after one-time user approval for remote account access. Pass one executable and its arguments as an array, without shell syntax. Returns exit code and bounded combined output.',
    timeoutMs: 180000,
    parameters: { argv: { type: 'array', required: true, items: { type: 'string' },
      description: 'Executable and exact argument vector, for example ["npm","test"]' } },
    async execute(args, exec) {
      const environment = botEnvironment(exec)
      commandMode(environment, exec)
      const { argv } = args
      const command = JSON.stringify(argv).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char => char.split('')
        .map(unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''))
      if (!argv[0]?.trim() || argv.some(arg => arg.includes('\0')) || command.length > 350) {
        throw sshError('Pass a nonempty command and up to 350 characters of arguments', 'bot/invalid')
      }
      const signal = signalFor(environment, exec.signal)
      const { connection, binding } = environment
      const host = connection.host.includes(':') ? `[${connection.host}]` : connection.host
      const reason = `Run once as ${connection.username}@${host}:${connection.port}.\nStarting directory: ${binding.root}\nThe command can access what this remote account can access.\n${command}`
      if (reason.length > 500) throw sshError('SSH command approval requires a shorter project path or command', 'bot/invalid')
      const request = { agent: exec.agent, callId: exec.callId, toolName: exec.name, reason, signal }
      const decision = await rt.requestActionApproval?.(request, {
        kind: 'tool', tool: exec.name, arguments: { argv, host: connection.host, port: connection.port, root: binding.root },
      })
      if (decision !== 'allowed-once') throw sshError('SSH project command requires approval')
      return JSON.stringify(await invoke(environment, { action: 'command', argv }, signal, () => {
        verifyBot(environment, exec)
        commandMode(environment, exec)
      }))
    },
  })

  const blockTool = (exec) => {
    const sessionId = exec.agent?.session?.id ?? exec.agent?.id
    if (sshSession(sessionId)) {
      rememberedSessions.add(sessionId)
      return tools.has(exec.name) || coordinationTools.has(exec.name) ? undefined : unavailable
    }
    return tools.has(exec.name) ? 'This tool requires an SSH task' : undefined
  }
  const allowed = name => tools.has(name) || coordinationTools.has(name)
  const prepareAgent = (agent) => {
    if (!agent || !sshSession(agent.session?.id) || restrictedAgents.has(agent)) return
    agent.ctx.tools.restrict({ allow: [...tools] })
    restrictedAgents.add(agent)
  }
  ctx.tools?.guard(blockTool)
  ctx.on('tools/pre-execute', (exec, next) => {
    const reason = blockTool(exec)
    return reason === undefined ? next() : { kind: 'deny', reason }
  }, { prepend: true })
  Object.assign(rt, {
    taskWorkbenchConnection: room => transitions.has(room.id) ? 'ssh-transition' : room.taskWorkspacePending ? 'uninitialized' : connectionOf(room) ?? 'local',
    taskWorkspaceChanging: roomId => transitions.has(roomId),
    assertTaskWorkspaceInitialized(room) {
      if (room?.taskWorkspacePending) throw notInitialized()
    },
    taskWorkspacePlan: planFor,
    isCurrentSshSendEnvironment(room, environmentId) {
      const binding = room.sshWorkbench
      const connection = binding && state.workbenchConnections?.[binding.connection]
      return connection !== undefined && binding.environmentId === environmentId
        && current({ taskId: room.id, room, binding, connection })
    },
    isSshSendEnvironmentReady: room => !offlineBindings.has(room.sshWorkbench),
    isSshTaskSession: sshSession,
    sshAllowsTool: allowed,
    sshDelegationEnvironment: exec => botEnvironment(exec).binding.environmentId,
    matchesDelegationEnvironment: (room, environmentId) => !transitions.has(room.id)
      && !room.taskWorkspacePending
      && (environmentId === undefined ? connectionOf(room) === undefined : room.sshWorkbench?.environmentId === environmentId),
    prepareSshAgent: prepareAgent,
    sshLocalDirectory: () => (localDirectory ??= mkdtempSync(join(tmpdir(), 'dsb-ssh-session-'))),
    checkSshMemberRoute(room, bot) {
      if (transitions.has(room.id)) throw stale()
      if (room.taskWorkspacePending) throw notInitialized()
      if (connectionOf(room) !== undefined && rt.isLocalAgentRef?.(bot.model ?? bot.appliedModel)) {
        throw sshError('Local agent CLIs are unavailable in SSH tasks. Choose a model API Bot.')
      }
    },
    async sshWorkbenchConfig(name, body, signal) {
      await rt.load?.()
      if (name === 'connections') return { local: await localSettings(), connections: Object.values(state.workbenchConnections ?? {}).map(connectionView) }
      if (name === 'bind') return bind(body, signal)
      if (name === 'connection-save' || name === 'connection-delete') return saveConnection(body, name === 'connection-delete')
      if (name === 'root-save') {
        const previous = state.taskWorkspaceLocalRoot
        const root = body.root === null ? undefined : await rt.validateTaskSharedRoot(body.root)
        await rt.save({ required: true, prepare: () => {
          if (state.taskWorkspaceLocalRoot !== previous) throw stale()
          return { snapshot: { taskWorkspaceLocalRoot: root }, commit: () => { state.taskWorkspaceLocalRoot = root } }
        } })
        return { local: await localSettings() }
      }
      throw sshError('Unknown task workspace action', 'bot/not-found')
    },
    async remoteWorkbenchEndpoint({ family, name, body, signal, room, connection: resolvedConnection }) {
      const environment = scope(taskRoom(body.taskId))
      const { binding, connection } = environment
      if (room !== environment.room || resolvedConnection !== connection.id || (body.connection !== undefined && body.connection !== connection.id)
        || (body.expectedRoot !== undefined && body.expectedRoot !== binding.root)
        || ((name !== 'environment' || body.environmentId !== undefined) && body.environmentId !== binding.environmentId)) throw stale()
      if (name === 'environment' && family !== 'terminal') return probe(environment, signal)
      if (offlineBindings.has(binding)) throw offline()
      if (family === 'terminal') return terminal.endpoint(environment, name, body, signalFor(environment, signal))
      if (name === 'read' || name === 'list') {
        const path = name === 'list' ? (body.path ?? '') : body.path
        if (typeof path !== 'string' || path.length > 4096) throw sshError('Invalid project path', 'bot/invalid')
        const { host: _host, ...result } = await invoke(environment, { action: name, path, includeHidden: body.includeHidden === true }, signal)
        return { ...result, taskId: room.id, environmentId: binding.environmentId, rootName: remoteRootName(binding.root), ...environment.project }
      }
      throw sshError(`Workspace ${name} is unavailable for SSH tasks`)
    },
  })
  const prune = () => {
    for (const [binding, lifetime] of lifetimes) {
      if (matches(lifetime.environment)) continue
      lifetime.controller.abort()
      lifetimes.delete(binding)
    }
    void terminal.prune()
  }
  const offSaved = rt.onSaved?.(prune)
  const offAdopted = rt.onAdopted?.(prune)
  ctx.effect(() => async () => {
    shutdown.abort()
    offSaved?.()
    offAdopted?.()
    await terminal.dispose()
    if (localDirectory) await rm(localDirectory, { recursive: true, force: true })
  }, 'ds-bot: SSH workbench')
}
