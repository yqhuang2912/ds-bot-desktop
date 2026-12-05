import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { remoteRootName, sshError, withSsh } from './ssh-transport.js'

const dim = (value, fallback, minimum, maximum) => Number.isFinite(value)
  ? Math.min(maximum, Math.max(minimum, Math.trunc(value))) : fallback
const dimensions = body => ({ cols: dim(body.cols, 80, 20, 400), rows: dim(body.rows, 24, 6, 120) })
const checkPosition = value => {
  if (!Number.isSafeInteger(value) || value < 0) throw sshError('Invalid terminal position', 'bot/invalid')
}

export function sshTerminals(rt, current) {
  const records = new Map()
  let opening = 0
  const supported = () => typeof rt.ctx.get?.('subprocess')?.spawnTerminal === 'function'
  const base = term => ({ ...term.owner, cwd: term.cwd, title: term.title, customTitle: term.customTitle,
    shell: 'ssh', pty: true, start: term.parts[0]?.seq ?? term.end + 1, end: term.end,
    clearedAt: term.clearedAt, exited: term.exited, exitCode: term.exitCode })
  const replay = (term, after) => {
    checkPosition(after)
    const meta = base(term)
    const cursor = Math.max(after, term.clearedAt)
    const parts = term.parts.filter(part => part.seq > cursor)
    return { ...meta, truncated: cursor + 1 < meta.start, parts, chunk: parts.map(part => part.text).join('') }
  }
  const emit = (term, event, data) => {
    if (records.get(term.owner.id) === term && current(term.environment)) {
      rt.publishLocalFeed?.(event, { ...term.owner, ...data })
    }
  }

  function append(term, chunk) {
    if (!chunk) return
    const part = { seq: ++term.end, text: chunk }
    term.parts.push(part)
    term.size += chunk.length
    while (term.parts.length > 1 && term.size > 200000) term.size -= term.parts.shift().text.length
    emit(term, 'terminal', { chunk, start: part.seq, end: part.seq, parts: [part] })
  }

  async function close(term) {
    records.delete(term.owner.id)
    await term.handle?.terminate()
  }

  async function open(environment, body, signal) {
    if (!environment.terminalAllowed) throw sshError('SSH terminal is unavailable for this task')
    if (body.shell && body.shell !== 'ssh') throw sshError('Choose the SSH project shell', 'bot/invalid')
    if (opening + records.size >= 12) throw sshError('Too many SSH terminals are open')
    opening += 1
    const { taskId, binding, connection } = environment
    const id = `ssh-term-${randomUUID()}`
    const owner = { taskId, environmentId: binding.environmentId, id }
    const term = { owner, cwd: binding.root, title: remoteRootName(binding.root), customTitle: false, environment,
      parts: [], size: 0, end: 0, clearedAt: 0, exited: false, exitCode: null }
    const { cols, rows } = dimensions(body)
    const ready = `DS_BOT_SSH_${randomUUID()}`
    const startup = AbortSignal.any([signal, AbortSignal.timeout(15000)])
    try {
      await withSsh(connection, { action: 'terminal', root: binding.root, identity: binding.identity, ready }, true, async (argv, env) => {
        term.handle = await rt.ctx.get('subprocess').spawnTerminal({
          argv, cwd: rt.sshLocalDirectory(), env, cols, rows, terminalType: 'xterm-256color', graceMs: 1000, signal: startup,
        })
        const decoder = new StringDecoder('utf8')
        let initial = ''
        let announced = false
        await new Promise((resolve, reject) => {
          const cancel = () => reject(sshError('SSH terminal launch cancelled or timed out', 'bot/aborted'))
          if (startup.aborted) cancel()
          else startup.addEventListener('abort', cancel, { once: true })
          const exited = (code) => {
            if (term.exited) return
            startup.removeEventListener('abort', cancel)
            if (!announced) reject(sshError('SSH project shell failed to start'))
            term.exited = true
            term.exitCode = code
            emit(term, 'terminal-exit', { code, end: term.end })
          }
          term.handle.output.on('data', (data) => {
            const chunk = typeof data === 'string' ? data : decoder.write(Buffer.from(data))
            if (announced) {
              append(term, chunk)
              return
            }
            initial += chunk
            const marker = initial.match(new RegExp(`(?:^|\\n)${ready}\\r*\\n`))
            if (marker) {
              startup.removeEventListener('abort', cancel)
              if (!current(environment) || startup.aborted) return cancel()
              announced = true
              records.set(id, term)
              append(term, initial.slice(marker.index + marker[0].length))
              initial = ''
              resolve()
            } else if (initial.length > 16384) reject(sshError('SSH shell returned an invalid response'))
          })
          term.handle.output.on('error', () => exited(null))
          void term.handle.done.then(outcome => exited(outcome?.exitCode ?? null), () => exited(null))
        })
      })
      if (!current(environment) || signal.aborted) throw sshError('SSH terminal launch became stale', 'bot/stale')
      return { ...base(term), cols, rows }
    } catch (error) {
      await close(term).catch(() => {})
      throw error
    } finally {
      opening -= 1
    }
  }

  async function endpoint(environment, name, body, signal) {
    for (const term of records.values()) {
      if (!current(term.environment)) void close(term).catch(() => {})
    }
    if (name === 'shells') return { shells: environment.terminalAllowed
      ? [{ id: 'ssh', name: 'SSH project shell' }] : [], defaultShell: 'ssh' }
    if (name === 'list') {
      const positions = body.positions
      if (positions !== undefined) {
        if (!positions || typeof positions !== 'object' || Array.isArray(positions)) throw sshError('Invalid terminal positions', 'bot/invalid')
        for (const value of Object.values(positions)) checkPosition(value)
      }
      return [...records.values()].filter(term => term.environment.binding === environment.binding)
        .map(term => positions === undefined
          ? { ...base(term), snapshot: term.parts.map(part => part.text).join('') }
          : replay(term, Object.hasOwn(positions, term.owner.id) ? positions[term.owner.id] : 0))
    }
    if (name === 'open') return open(environment, body, signal)
    const term = records.get(body.id)
    if (!term || term.environment.binding !== environment.binding) throw sshError('Unknown SSH terminal for this task', 'bot/not-found')
    if (name === 'read') return replay(term, body.after ?? 0)
    if (name === 'close') { await close(term); return true }
    if (name === 'clear') {
      term.parts = []
      term.size = 0
      term.clearedAt = term.end
      return { ok: true, ...base(term) }
    }
    if (name === 'rename') {
      if (typeof body.title !== 'string' || /\p{Cc}/u.test(body.title) || !body.title.trim()) throw sshError('Invalid terminal title', 'bot/invalid')
      term.title = body.title.trim().slice(0, 120)
      term.customTitle = true
      return { ok: true, ...base(term) }
    }
    if (term.exited) throw sshError('SSH terminal disconnected', 'bot/stale')
    if (name === 'resize') {
      const { cols, rows } = dimensions(body)
      await term.handle.resize(cols, rows)
      return true
    }
    if (name === 'input') {
      if (typeof body.data !== 'string' || body.data.length > 65536) throw sshError('Invalid terminal input', 'bot/invalid')
      await term.handle.write(body.data)
      return true
    }
    throw sshError(`Unknown terminal operation ${name}`, 'bot/not-found')
  }

  const prune = () => Promise.allSettled([...records.values()].filter(term => !current(term.environment)).map(close))
  const dispose = () => Promise.allSettled([...records.values()].map(close))
  return { endpoint, supported, prune, dispose }
}
