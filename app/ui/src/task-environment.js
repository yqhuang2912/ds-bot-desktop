import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { TASK_SEND_CHANGED } from '../../../ds-bot/src/shared/task-send.js'

const CAPABILITIES = {
  'workspace-list': 'workspaceList',
  'workspace-read': 'workspaceRead',
  'workspace-search': 'workspaceSearch',
  'workspace-watch': 'workspaceWatch',
  'workspace-unwatch': 'workspaceWatch',
  'workspace-open': 'workspaceOpen',
  'workspace-changes': 'workspaceChanges',
}

export function matchesEnvironment(environment, value) {
  return Boolean(value && value.taskId === environment.taskId && value.environmentId === environment.environmentId)
}

export function isReadyEnvironment(environment) {
  return Boolean(environment?.environmentId && environment.root && environment.connection
    && environment.ready !== false && !environment.error
    && [undefined, 'ready', 'connected'].includes(environment.status))
}

export function createTaskScope(environment, { request = call, onFailure } = {}) {
  const { taskId, environmentId, connection, root, capabilities, terminalAllowed } = environment
  const owner = { taskId, environmentId }
  const can = (endpoint) => (endpoint.startsWith('terminal-')
    ? capabilities?.terminal === true && terminalAllowed === true
    : capabilities?.[CAPABILITIES[endpoint]] === true)
  const payload = (endpoint, { sessionId, expectedRoot, ...body } = {}) => ({
    ...body,
    ...(endpoint === 'workspace-changes' && sessionId ? { sessionId } : {}),
    taskId, environmentId, connection, expectedRoot: root,
  })
  return {
    owner,
    managed: environment.managed === true,
    projectName: environment.projectName,
    root,
    sendRefused: error => onFailure?.(error, 'send'),
    key: JSON.stringify([taskId, environmentId, connection, root]),
    local: connection === 'local',
    can,
    owns: value => matchesEnvironment(owner, value),
    payload,
    async request(endpoint, body, signal) {
      if (!can(endpoint)) throw Object.assign(new Error('Workspace operation is unavailable'), { code: 'bot/refused' })
      try {
        return await request(endpoint, payload(endpoint, body), signal)
      } catch (error) {
        if (error?.name !== 'AbortError') onFailure?.(error, endpoint)
        throw error
      }
    },
  }
}

export function useTaskEnvironment(room, feed, connectionStatus) {
  const taskId = room?.id ?? null
  const bindingKey = JSON.stringify([taskId, room?.workbenchConnection, room?.workDir])
  const activation = useMemo(() => ({}), [bindingKey])
  const currentRef = useRef(null)
  const knownEnvironments = useRef(new Map())
  const [result, setResult] = useState(null)
  const online = connectionStatus !== 'reconnecting' && connectionStatus !== 'error'

  useLayoutEffect(() => {
    if (!taskId) return undefined
    const known = knownEnvironments.current.get(taskId)
    const environment = known?.bindingKey === bindingKey ? known.environment : null
    const current = { taskId, activation, bindingKey, revision: 0, environment, ready: false, binding: false, controller: null }
    currentRef.current = current
    return () => {
      currentRef.current = null
      current.controller?.abort()
    }
  }, [taskId, activation, bindingKey])

  useLayoutEffect(() => {
    const current = currentRef.current
    if (online || !current) return
    current.revision += 1
    current.ready = false
    current.binding = false
    current.controller?.abort()
    current.controller = null
    setResult({ activation, environment: current.environment, phase: 'unavailable' })
  }, [online, activation])

  const run = useCallback(async (nextBinding = null, { quiet = false } = {}) => {
    const current = currentRef.current
    if (!current || current.binding || (quiet && current.controller)) return
    const wasReady = current.ready
    current.binding = Boolean(nextBinding)
    current.controller?.abort()
    const controller = new AbortController()
    current.controller = controller
    const revision = ++current.revision
    const alive = () => currentRef.current === current && current.revision === revision
    const publish = (state) => {
      if (alive()) setResult({ activation: current.activation, environment: current.environment, ...state })
    }
    if (!quiet) publish({ phase: nextBinding ? 'binding' : 'loading' })
    try {
      const endpoint = nextBinding ? 'workspace-bind' : 'workspace-environment'
      const body = { taskId: current.taskId }
      if (nextBinding) {
        Object.assign(body, nextBinding)
        if (!Object.hasOwn(nextBinding, 'environmentId') && current.environment?.environmentId) {
          body.environmentId = current.environment.environmentId
        }
      }
      const environment = await call(endpoint, body, controller.signal)
      if (!alive()) return
      current.ready = environment?.taskId === current.taskId && isReadyEnvironment(environment)
      if (environment?.taskId !== current.taskId) return publish({ phase: 'unavailable' })
      current.environment = environment
      if (environment.environmentId) {
        knownEnvironments.current.set(current.taskId, { bindingKey: current.bindingKey, environment })
      }
      publish({ phase: current.ready ? 'ready' : environment.status === 'uninitialized' ? 'uninitialized' : 'unavailable' })
      return environment
    } catch (error) {
      if (error?.name !== 'AbortError') {
        if (!alive()) return
        if (error?.code === 'bot/stale') {
          current.environment = null
          knownEnvironments.current.delete(current.taskId)
        }
        current.ready = Boolean(nextBinding && wasReady && current.environment)
        const phase = current.environment?.status === 'uninitialized' ? 'uninitialized' : 'unavailable'
        publish({ phase: current.ready ? 'ready' : phase, error: nextBinding ? undefined : error })
        if (nextBinding) throw error
      }
    } finally {
      if (alive()) {
        current.binding = false
        current.controller = null
      }
    }
  }, [])

  useEffect(() => {
    if (!taskId || !online) return undefined
    void run()
    let timer = null
    const off = feed?.on?.((event, data) => {
      if (event === 'hello' && data?.resumed !== true) void run()
      if (event === 'terminal-exit' && data?.code === 255
        && matchesEnvironment(currentRef.current?.environment ?? {}, data)) void run(null, { quiet: true })
      if (event !== 'workspace-changed' || !matchesEnvironment(currentRef.current?.environment ?? {}, data)) return
      clearTimeout(timer)
      timer = setTimeout(() => { void run(null, { quiet: true }) }, 180)
    })
    const refresh = setInterval(() => {
      if (currentRef.current?.environment?.connection && currentRef.current.environment.connection !== 'local') {
        void run(null, { quiet: true })
      }
    }, 15_000)
    return () => { clearTimeout(timer); clearInterval(refresh); off?.() }
  }, [taskId, activation, feed, online, run])

  const state = result?.activation === activation ? result : null
  const environment = state?.environment
  const ready = online && state?.phase === 'ready'
  const scope = useMemo(() => {
    if (!ready || !isReadyEnvironment(environment)) return null
    const current = currentRef.current
    return createTaskScope(environment, {
      onFailure: (error, endpoint) => {
        if (currentRef.current !== current || endpoint === 'workspace-unwatch') return
        if (['bot/stale', 'bot/disconnected', 'bot/ssh-disconnected', 'NETWORK', TASK_SEND_CHANGED].includes(error?.code)) void run()
        else if (environment.connection !== 'local' && error?.code === 'bot/refused') void run(null, { quiet: true })
      },
    })
  }, [ready, environment?.taskId, environment?.environmentId, environment?.connection, environment?.root,
    environment?.managed, environment?.projectName, environment?.terminalAllowed, JSON.stringify(environment?.capabilities), run])

  return {
    scope,
    environment,
    connectionHint: typeof room?.workbenchConnection === 'string' ? room.workbenchConnection : null,
    phase: online ? (state?.phase ?? 'loading') : 'unavailable',
    error: state?.error,
    refresh: options => run(null, options),
    bind: async (binding) => {
      const current = currentRef.current
      try {
        return await run(binding)
      } catch (error) {
        if (error?.code === 'bot/stale' && current && currentRef.current === current && !current.controller) {
          // Read the binding that won the race. Only the user can submit a new choice.
          void run()
        }
        throw error
      }
    },
  }
}
