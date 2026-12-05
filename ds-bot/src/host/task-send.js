import { TASK_SEND_CHANGED, TASK_SEND_MESSAGE } from '../shared/task-send.js'
import { SOURCE_KIND } from './constants.js'

const PREFIX = 'dsb-task-send:'
const identity = /^[a-zA-Z0-9_-]{1,256}$/
const submissions = new WeakMap()

export function taskWorkspaceBusy() {
  return Object.assign(new Error('Finish or cancel this task’s pending work before changing its workspace.'), { code: 'bot/busy' })
}

export function beginTaskSubmission(rt, room) {
  if (room?.taskGroup !== true) return () => {}
  rt.assertTaskWorkspaceInitialized?.(room)
  if (rt.taskWorkspaceChanging?.(room.id) || rt.taskWorkStopping?.(room.id)) throw taskWorkspaceBusy()
  const active = submissions.get(room) ?? new Set()
  const submission = {}
  submissions.set(room, active)
  active.add(submission)
  return () => active.delete(submission)
}

export const hasTaskSubmissions = room => (submissions.get(room)?.size ?? 0) > 0

export function taskSendError() {
  return Object.assign(new Error(TASK_SEND_MESSAGE), { code: TASK_SEND_CHANGED })
}

export function taskSendRequestId(scope, requestId) {
  if (![scope?.taskId, scope?.environmentId, requestId].every(value => typeof value === 'string' && identity.test(value))) {
    throw taskSendError()
  }
  return `${PREFIX}${scope.taskId}:${scope.environmentId}:${requestId}`
}

export function taskSendSource(source) {
  if (source?.kind !== 'user' || typeof source.rpcId !== 'string' || !source.rpcId.startsWith(PREFIX)) return undefined
  const [taskId, environmentId, requestId] = source.rpcId.slice(PREFIX.length).split(':')
  return { taskId, environmentId, requestId }
}

export function currentTaskSend(rt, scope, room) {
  return room?.taskGroup === true && room.id === scope.taskId
    && rt.isCurrentTaskSendEnvironment?.(scope) === true
}

export function settleTaskSend(rt, scope, changed = false) {
  rt.publishLocalFeed?.('task-send-settled', { taskId: scope.taskId, requestId: scope.requestId, changed })
}

function stepScope(source) {
  if (source?.kind === SOURCE_KIND && (source.role === 'room' || source.role === 'kickoff') && source.taskEnvironmentId) {
    return { taskId: source.roomId, environmentId: source.taskEnvironmentId }
  }
  return taskSendSource(source)
}

export function taskSendStep(rt, agentId, messages = []) {
  const activeSource = rt.live?.get(agentId)?.info
  const active = stepScope(activeSource)
  const cancelled = (source, content) => rt.cancelledTaskDelivery?.(source, content) === true
  const taskRoomOf = () => rt.roomOf?.(agentId)
    ?? rt.roomOf?.(rt.groupOwners?.get(agentId)?.roomId ?? rt.pastOwners?.get(agentId)?.roomId)
  const room = taskRoomOf()
  const taskRoom = room?.taskGroup === true && room
  const blocked = () => taskRoom && (room.taskWorkspacePending || rt.taskWorkspaceChanging?.(room.id) || rt.taskWorkStopping?.(room.id))
  if (!taskRoom && !active && !cancelled(activeSource)
    && !messages.some(message => stepScope(message.source) || cancelled(message.source, message.content))) return undefined
  const rejected = new Set()
  const current = scope => currentTaskSend(rt, scope, taskRoomOf())
  const rejectMessage = (message, scope) => {
    rejected.add(message.id)
    if (scope.requestId) settleTaskSend(rt, scope, true)
  }
  const filter = async (input) => {
    for (const message of input) {
      const scope = stepScope(message.source)
      if (scope && !rejected.has(message.id) && (!current(scope) || !await rt.checkTaskSendEnvironment(scope))) {
        rejectMessage(message, scope)
      }
    }
    return input.filter((message) => {
      if (rejected.has(message.id) || cancelled(message.source, message.content) || blocked()) return false
      const scope = stepScope(message.source)
      if (!scope || current(scope)) return true
      rejectMessage(message, scope)
      return false
    })
  }
  return {
    filter,
    activeValid: async () => !cancelled(activeSource) && !blocked()
      && (!active || (current(active) && await rt.checkTaskSendEnvironment(active) && !blocked())),
  }
}
