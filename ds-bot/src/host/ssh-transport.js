import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

const helper = readFileSync(new URL('./ssh-project.py', import.meta.url), 'utf8')
const hostAlias = 'ds-bot-pinned-project'
const responseLimit = 2 * 1024 * 1024
const ssh = process.platform === 'win32'
  ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe')
  : '/usr/bin/ssh'

export const sshError = (message, code = 'bot/refused') => Object.assign(new Error(message), { code })
const aborted = () => sshError('SSH project operation cancelled', 'bot/aborted')

export function validateConnection(body) {
  const label = typeof body.label === 'string' ? body.label.trim() : ''
  const host = typeof body.host === 'string' ? body.host.trim() : ''
  const username = typeof body.username === 'string' ? body.username.trim() : ''
  const port = Number(body.port ?? 22)
  const hostKey = typeof body.hostKey === 'string' ? body.hostKey.trim() : ''
  const keyData = /^ssh-ed25519 ([A-Za-z0-9+/]{68})$/.exec(hostKey)?.[1]
  const key = keyData === undefined ? null : Buffer.from(keyData, 'base64')
  const keyHeader = Buffer.from('\0\0\0\x0bssh-ed25519\0\0\0\x20')
  if (!label || label.length > 100 || !/^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/.test(host)
    || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/.test(username)
    || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw sshError('An SSH label, host, port, and user are required', 'bot/invalid')
  }
  if (key?.length !== 51 || !key.subarray(0, keyHeader.length).equals(keyHeader)) {
    throw sshError('Enter a verified ssh-ed25519 host public key', 'bot/invalid')
  }
  return { kind: 'ssh', label, host, port, username, hostKey, terminalAllowed: body.terminalAllowed === true }
}

const shellWord = value => `'${value.replaceAll("'", "'\"'\"'")}'`
const sshEnvironment = () => ({
  ...process.platform === 'win32' && { SystemRoot: process.env.SystemRoot },
  ...process.env.SSH_AUTH_SOCK && { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK },
  TERM: 'xterm-256color',
})

export async function withSsh(connection, request, terminal, execute) {
  const folder = await mkdtemp(join(tmpdir(), 'dsb-ssh-'))
  try {
    const knownHosts = join(folder, 'known_hosts')
    await writeFile(knownHosts, `${hostAlias} ${connection.hostKey}\n`, { mode: 0o600 })
    const options = [
      '-F', 'none', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', `UserKnownHostsFile="${knownHosts.replaceAll('\\', '/').replaceAll('"', '\\"')}"`,
      '-o', 'GlobalKnownHostsFile=none', '-o', `HostKeyAlias=${hostAlias}`,
      '-o', 'HostKeyAlgorithms=ssh-ed25519', '-o', 'UpdateHostKeys=no',
      '-o', 'IdentityFile=none', '-o', 'PreferredAuthentications=publickey',
      '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'ClearAllForwardings=yes',
      '-o', 'PermitLocalCommand=no', '-o', 'EscapeChar=none',
      '-o', 'ConnectTimeout=6', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=1',
    ]
    const command = `exec python3 -I -c ${shellWord(helper)}${terminal ? ` ${shellWord(JSON.stringify(request))}` : ''}`
    const argv = [ssh, ...options, terminal ? '-tt' : '-T', '-p', String(connection.port), '-l', connection.username, '--', connection.host, command]
    return await execute(argv, sshEnvironment())
  } finally {
    await rm(folder, { force: true, recursive: true })
  }
}

export function sshRequest(connection, request, signal, authorize) {
  return withSsh(connection, request, false, (argv, env) => new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(aborted())
      return
    }
    authorize?.()
    const child = spawn(argv[0], argv.slice(1), { env, stdio: 'pipe', windowsHide: true })
    const chunks = []
    let size = 0
    let diagnostic = ''
    let failure
    const stop = (error) => {
      failure ??= error
      child.stdin.end()
      child.kill()
    }
    const cancel = () => stop(aborted())
    const timer = setTimeout(() => stop(sshError('SSH project operation timed out')), request.action === 'command' ? 103000 : 16000)
    signal?.addEventListener('abort', cancel, { once: true })
    child.stdin.on('error', () => {})
    child.stdout.on('data', (chunk) => {
      size += chunk.length
      if (size > responseLimit) stop(sshError('SSH project response is too large'))
      else chunks.push(chunk)
    })
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      if (diagnostic.length < 1000) diagnostic += chunk.slice(0, 1000 - diagnostic.length)
    })
    child.once('error', error => { failure ??= sshError(`Unable to start OpenSSH (${error.code ?? 'unknown error'})`) })
    child.once('close', (code) => {
      signal?.removeEventListener('abort', cancel)
      clearTimeout(timer)
      if (failure) {
        reject(failure)
        return
      }
      if (code !== 0) {
        const hint = /host key verification failed|remote host identification has changed/i.test(diagnostic) ? ' pinned host key verification failed'
          : /permission denied/i.test(diagnostic) ? ' public-key authentication failed'
            : /python3.*not found|python3.*No such file/i.test(diagnostic) ? ' Python 3.8+ is required on the remote host'
              : ' connection or remote operation failed'
        reject(sshError(`SSH${hint} (exit ${code ?? 'unknown'})`, request.action === 'initialize' ? 'bot/unavailable' : undefined))
        return
      }
      try {
        const result = JSON.parse(Buffer.concat(chunks).toString())
        if (typeof result.error === 'string') throw sshError(result.error,
          request.action === 'initialize' ? result.code === 'conflict' ? 'bot/workspace-conflict' : 'bot/workspace-unavailable' : undefined)
        if (typeof result.root !== 'string' || typeof result.host !== 'string') throw new Error('incomplete response')
        resolve(result)
      } catch (error) {
        reject(error.code ? error : sshError('SSH project returned an invalid response'))
      }
    })
    child.stdin.write(`${JSON.stringify(request)}\n`)
    if (request.action !== 'command') child.stdin.end()
  }))
}

export function sshRoot(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')
    || path === '/' || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path) || path.length > 4096) {
    throw sshError('An absolute remote project path is required', 'bot/invalid')
  }
  return path
}

export const remoteRootName = path => basename(path) || path
