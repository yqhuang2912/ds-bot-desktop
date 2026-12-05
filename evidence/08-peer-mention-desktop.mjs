import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { bookFile } from '../ds-bot/src/host/ledger.js'

process.umask(0o077)
const repo = resolve(import.meta.dirname, '..')
const project = resolve(repo, '../..')
const output = join(project, 'evidence')
const app = join(repo, 'app')
const appRequire = createRequire(join(app, 'package.json'))
const electronEntry = appRequire('electron')
const { chromium } = appRequire('playwright-core')
const orca = process.env.ORCA_CLI_COMMAND || 'orca'
const usageFile = join(homedir(), '.config/magpie/usage.jsonl')
const modelId = 'deepseek-v4.1-flash'
const model = `magpie/${modelId}`
const roomName = '第08步·并行开发'
const managerName = '协作经理'
const peerNames = ['开发甲', '开发乙']
const sharedRole = '开发'
const messages = [
  ['before', 0, '【08-A1】请只回复这一句：晨间检查完成。'],
  ['before', 1, '【08-B1】请只回复这一句：文档目录已核对。'],
  ['after', 0, '【08-A2】请只回复这一句：测试清单已登记。'],
  ['after', 1, '【08-B2】请只回复这一句：下午记录已归档。'],
]

const runRoot = join(project, 'devconfig', 'step08-peer-mention')
mkdirSync(runRoot, { recursive: true })
mkdirSync(output, { recursive: true })
const run = mkdtempSync(join(runRoot, 'desktop-'))
const home = join(run, 'dsh')
const statePath = join(home, 'bot', 'state.json')
const profile = join(home, 'profiles', 'ds-bot')
for (const folder of ['home', 'shell', 'workspace', 'tmp', 'dsh/bot', 'dsh/profiles/ds-bot']) {
  mkdirSync(join(run, folder), { recursive: true })
}
writeFileSync(statePath, JSON.stringify({ version: 1, prefs: { defaultBotModel: model } }))
writeFileSync(join(profile, 'cordis.patch.yml'), `
- id: llm-deepseek
  disabled: true
- id: llm-deepseek-account
  disabled: true
- id: llm-pi-ai
  config:
    providers:
      magpie:
        displayName: Magpie
        api: openai-completions
        baseURL: http://127.0.0.1:3425/v1
        apiKeyEnv: MAGPIE_API_KEY
        models:
          - id: ${modelId}
            name: DeepSeek V4.1 Flash (Magpie)
            contextWindow: 1048576
            maxTokens: 384000
`)

const readState = () => JSON.parse(readFileSync(statePath, 'utf8'))
const readRoom = roomId => readState().rooms[roomId]
const report = { appBase: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(), modelId, run: basename(run), processes: [], turns: [] }
const writeReport = () => writeFileSync(join(output, '08-route-and-magpie.json'), `${JSON.stringify(report, null, 2)}\n`)
const readLedger = roomId => {
  const path = join(home, 'bot', 'ledger', bookFile(`group-${roomId}`))
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
}

function readUsageFrom(offset) {
  const fd = openSync(usageFile, 'r')
  try {
    const length = statSync(usageFile).size - offset
    assert.ok(length >= 0, 'Magpie usage log rotated during the desktop check')
    const chunk = Buffer.alloc(length)
    readSync(fd, chunk, 0, length, offset)
    return chunk.toString('utf8').split('\n').filter(Boolean).flatMap(line => {
      let row
      try { row = JSON.parse(line) } catch { return [] }
      if (row.agent !== 'dsh') return []
      return [{
        startedAt: row.t, endpoint: row.ep, requestedModel: row.model, servedModel: row.served,
        httpStatus: row.status, durationMs: row.ms, responseId: row.response_id, stop: row.stop,
        nativeSession: row.native_session || null, providerSession: row.session || null,
      }]
    })
  } finally {
    closeSync(fd)
  }
}

async function until(check, message, timeout = 40_000) {
  const end = Date.now() + timeout
  do {
    const result = await check()
    if (result) return result
    await delay(100)
  } while (Date.now() < end)
  throw new Error(message)
}

async function freePort() {
  const server = createServer()
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const port = server.address().port
  await new Promise(done => server.close(done))
  return port
}

function assertOwnProcess(pid) {
  const environment = execFileSync('/bin/ps', ['eww', '-p', String(pid)], { encoding: 'utf8' })
  assert.ok(environment.includes(`DSH_HOME=${home} `), 'Expected this run’s isolated DSH_HOME')
  assert.ok(environment.includes('/Electron.app/Contents/MacOS/Electron'), 'Expected the native Electron executable')
}

let desktop
async function start() {
  const port = await freePort()
  const log = openSync(join(run, 'desktop.log'), 'a')
  const child = spawn(electronEntry, [
    app, '--use-mock-keychain', '--lang=zh-CN', `--remote-debugging-port=${port}`,
  ], {
    cwd: app,
    env: {
      PATH: `${resolve(process.execPath, '..')}:/usr/bin:/bin:/usr/sbin:/sbin`,
      HOME: join(run, 'home'),
      LANG: 'zh_CN.UTF-8',
      TMPDIR: `${join(run, 'tmp')}/`,
      DS_BOT_HOME: home,
      DSH_HOME: home,
      DS_BOT_SHELL_DATA: join(run, 'shell'),
      DS_BOT_WORKSPACE: join(run, 'workspace'),
      DSH_TELEMETRY_DISABLED: '1',
      DS_BOT_TELEMETRY_DISABLED: '1',
      MAGPIE_API_KEY: 'test-placeholder',
    },
    stdio: ['ignore', log, log],
  })
  closeSync(log)
  const exited = new Promise(done => child.once('exit', (code, signal) => done({ code, signal })))
  const record = { pid: child.pid, launchedAt: new Date().toISOString() }
  report.processes.push(record)
  desktop = { child, exited, record }
  const debug = `http://127.0.0.1:${port}`
  const local = /^http:\/\/127\.0\.0\.1:\d+\//
  await until(async () => {
    if (child.exitCode !== null) throw Error(`Electron exited (${child.exitCode}); see ${run}/desktop.log`)
    const response = await fetch(`${debug}/json/list`, { signal: AbortSignal.timeout(800) }).catch(() => undefined)
    return response?.ok && (await response.json()).some(target => target.type === 'page' && local.test(target.url))
  }, 'Electron renderer did not start')
  assertOwnProcess(child.pid)
  desktop.browser = await chromium.connectOverCDP(debug)
  desktop.page = desktop.browser.contexts().flatMap(context => context.pages()).find(page => local.test(page.url()))
  const page = desktop.page
  page.setDefaultTimeout(12_000)
  await page.addLocatorHandler(page.locator('.bt-rn-close'), close => close.click())
  await page.getByRole('button', { name: /^(Account|账户)$/ }).waitFor()
  if (report.processes.length === 1) {
    await page.evaluate(() => localStorage.setItem('ds-bot:language', 'zh'))
    await page.reload()
  }
  await page.getByRole('button', { name: '账户', exact: true }).waitFor()
  return page
}

async function stop() {
  if (!desktop) return
  const { browser, child, exited, record } = desktop
  const running = () => child.exitCode === null && child.signalCode === null
  if (running()) {
    assertOwnProcess(child.pid)
    const cdp = await browser?.newBrowserCDPSession().catch(() => undefined)
    void cdp?.send('Browser.close').catch(() => {})
    if (cdp) await until(() => !running(), 'Browser.close timed out', 6000).catch(() => {})
    if (running()) {
      assertOwnProcess(child.pid)
      child.kill('SIGTERM')
      await until(() => !running(), 'The isolated Electron did not exit', 10_000)
    }
  }
  record.exit = await exited
  record.exitedAt = new Date().toISOString()
  await browser?.close().catch(() => {})
  desktop = undefined
}

async function nativeScreenshot(filename) {
  const { child, page } = desktop
  assertOwnProcess(child.pid)
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
  const selector = `pid:${child.pid}`
  const computer = (...args) => JSON.parse(execFileSync(orca, ['computer', ...args, '--json'], { encoding: 'utf8', timeout: 8000 }))
  const window = await until(() => computer('list-windows', '--app', selector).result?.windows.find(item => item.id != null), 'No native Electron window', 6000)
  const path = join(output, filename)
  const result = computer('get-app-state', '--app', selector, '--window-id', String(window.id), '--screenshot-scale', '1', '--max-elements', '25')
  if (result.result?.screenshot?.path) {
    copyFileSync(result.result.screenshot.path, path)
  } else {
    const fallback = spawnSync('/usr/sbin/screencapture', ['-x', '-l', String(window.id), path])
    assert.equal(fallback.status, 0, 'Native window capture failed')
    assert.ok(existsSync(path), 'Native window capture was not saved')
  }
}

const botApi = (page, endpoint, payload) => page.evaluate(async ({ endpoint, payload }) => {
  const response = await fetch('/api/bot', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint, payload }),
  })
  const result = await response.json()
  if (!result.ok) throw Error(result.error?.message ?? `HTTP ${response.status}`)
  return result.value
}, { endpoint, payload })

async function seed(page) {
  const manager = await botApi(page, 'create-bot', { name: managerName, model, role: '客户经理' })
  const peers = []
  for (const name of peerNames) {
    peers.push(await botApi(page, 'create-bot', {
      name, role: sharedRole, model,
      instructions: '用户在群里直接点名时，照用户给的那一句简短作答。无需工具、派工，也无需重复名字。',
    }))
  }
  assert.ok(peers.every(peer => peer.model === model && peer.role === sharedRole))
  assert.notEqual(peers[0].id, peers[1].id)
  const room = await botApi(page, 'create-room', {
    name: roomName, members: [manager.id, ...peers.map(peer => peer.id)], admin: manager.id, taskGroup: true,
  })
  return room.id
}

function roomSnapshot(roomId) {
  const { bots, rooms } = readState()
  const { id, name, admin, members, taskGroup, mode, sessions } = rooms[roomId]
  return {
    id, name, admin, taskGroup, mode, sessions: sessions ?? {},
    members: members.map(memberId => {
      const { id, name, role, model } = bots[memberId]
      return { id, name, role, model }
    }),
  }
}

async function openRoom(page, roomId) {
  await page.locator(`[data-room-id="${roomId}"]`).click()
  await page.locator('.bt-head .bt-pill-name').getByText(roomName, { exact: true }).waitFor()
  await page.locator('[data-bt-composer-input]').waitFor()
}

async function mention(page, roomId, [stage, index, message]) {
  const { members, sessions } = roomSnapshot(roomId)
  const peer = members.find(bot => bot.name === peerNames[index])
  const suffix = message.match(/08-(.*?)】/)[1].toLowerCase()
  const input = page.locator('[data-bt-composer-input]')
  await input.click()
  await input.press('@')
  const menu = page.getByRole('listbox').filter({ has: page.locator('.dsb-cmenu-title').getByText(peer.name, { exact: true }) })
  const candidates = peerNames.map(name => menu.getByRole('option').filter({ has: page.locator('.dsb-cmenu-title').getByText(name, { exact: true }) }))
  for (const candidate of candidates) {
    await candidate.getByText(sharedRole, { exact: true }).waitFor()
  }
  if (suffix === 'a1' || suffix === 'a2') await nativeScreenshot(`08-${suffix}-mention-menu.png`)
  await candidates[index].click()
  assert.equal(await input.inputValue(), `@${peer.name} `)
  await page.keyboard.insertText(message)
  const text = await input.inputValue()
  assert.equal(text, `@${peer.name} ${message}`)
  const latestSeq = Math.max(0, ...readLedger(roomId).map(row => row.seq ?? 0))
  const usageOffset = statSync(usageFile).size
  const seenBefore = readRoom(roomId).seen ?? {}
  const turn = { stage, sentAt: new Date().toISOString(), text, expectedBotId: peer.id, sessionsBefore: sessions, seenBefore, route: [] }
  report.turns.push(turn)
  await input.press('Enter')
  let opening
  let closedRound
  await until(async () => {
    const progress = await botApi(page, 'room-progress', { roomId })
    for (const { callId, speaking } of progress) {
      if (speaking.length === 0) continue
      const previous = turn.route.at(-1)
      if (previous?.callId !== callId || JSON.stringify(previous.speaking) !== JSON.stringify(speaking)) {
        turn.route.push({ at: new Date().toISOString(), callId, speaking })
      }
    }
    const records = readLedger(roomId)
    opening = records.find(row => row.seq > latestSeq && row.who === 'User' && row.text === text)
    closedRound = opening && records.find(row => row.event === 'round' && row.from <= opening.seq && row.to >= opening.seq)
    return closedRound && progress.length === 0 && readRoom(roomId).seen?.[peer.id] >= opening.seq
  }, `Round did not settle for ${suffix}`, 65_000).finally(() => {
    turn.magpie = readUsageFrom(usageOffset)
    turn.opening = opening
    turn.round = closedRound
    if (opening && closedRound) {
      turn.messages = readLedger(roomId).filter(row => row.seq > opening.seq && row.seq <= closedRound.to)
        .map(({ seq, who, botId, text, time, kind, code, status, about }) => ({ seq, who, botId, text, time, kind, code, status, about }))
    }
    turn.sessionsAfter = roomSnapshot(roomId).sessions
    turn.seenAfter = readRoom(roomId).seen ?? {}
    writeReport()
  })
  const observed = [...new Set(turn.route.flatMap(item => item.speaking))]
  const authors = [...new Set(turn.messages.filter(row => row.botId && row.text?.trim()).map(row => row.botId))]
  assert.deepEqual(observed, [peer.id], `${suffix}: speaking Bot IDs`)
  assert.deepEqual(authors, [peer.id], `${suffix}: ledger reply author IDs`)
  assert.deepEqual(closedRound.failed, [], `${suffix}: failed Bots`)
  assert.deepEqual(closedRound.passed, [], `${suffix}: unexpectedly invited or passed Bots`)
  assert.ok(turn.sessionsAfter[peer.id], `${suffix}: missing target room Session`)
  assert.deepEqual(turn.seenAfter, { ...seenBefore, [peer.id]: opening.seq }, `${suffix}: persisted delivery cursor changed for another Bot`)
  for (const bot of members.filter(bot => bot.id !== peer.id)) {
    assert.equal(turn.sessionsAfter[bot.id], sessions[bot.id], `${suffix}: non-target room Session changed`)
  }
  const reply = turn.messages.find(row => row.botId === peer.id && row.text?.trim())
  await page.getByText(reply.text, { exact: true }).last().waitFor()
  await nativeScreenshot(`08-${suffix}-reply.png`)
  console.log(`${suffix}: ${peer.name} ${peer.id} / Session ${turn.sessionsAfter[peer.id]}`)
}

const usageStart = statSync(usageFile).size
console.log(`隔离实例 ${run}`)
try {
  let page = await start()
  const roomId = await seed(page)
  report.before = roomSnapshot(roomId)
  assert.equal(report.before.taskGroup, true)
  assert.equal(report.before.members.find(bot => bot.id === report.before.admin)?.name, managerName)
  await page.reload()
  await openRoom(page, roomId)
  for (const spec of messages.slice(0, 2)) await mention(page, roomId, spec)
  report.beforeRestart = roomSnapshot(roomId)
  await stop()
  page = await start()
  assert.notEqual(report.processes[0].pid, report.processes[1].pid)
  report.afterRestart = roomSnapshot(roomId)
  assert.deepEqual(report.afterRestart, report.beforeRestart)
  await openRoom(page, roomId)
  for (const spec of messages.slice(2)) await mention(page, roomId, spec)
  report.final = roomSnapshot(roomId)
  assert.deepEqual(report.final, report.afterRestart)
} catch (error) {
  report.desktopError = error.message
  throw error
} finally {
  try {
    await stop()
  } finally {
    report.magpie = readUsageFrom(usageStart)
    writeReport()
  }
}
assert.ok(report.magpie.length >= messages.length, 'Magpie logged fewer requests than desktop mentions')
assert.ok(report.magpie.every(row => row.httpStatus === 200 && row.requestedModel === modelId && row.servedModel === modelId), 'Magpie logged a failed or unexpected model request')
for (const turn of report.turns) {
  const opened = Date.parse(turn.sentAt)
  const replied = turn.messages.find(row => row.botId === turn.expectedBotId && row.text?.trim()).time
  const completions = turn.magpie.filter(row => {
    const started = Date.parse(row.startedAt)
    return row.endpoint === '/v1/chat/completions' && row.responseId && started >= opened && started <= replied
  })
  assert.equal(completions.length, 1, `Expected one Magpie completion before the reply to ${turn.text}`)
}
console.log('四轮实际投递、落盘作者和本机 Magpie 请求已核对')
