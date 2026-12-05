// Roster: creating, changing, and deleting Bots and group chats, the Main Bot role, and
// the first Main Bot of a new team.
import { isMissingSessionError, openSessions, ownChatSessions, retiredTaskSessionIds } from './threads.js'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { agentAvatar } from '../client/agent-routes.js'
import { cleanAvatarImage } from './avatar.js'
import { ROOM_MAX_MEMBERS, ROOM_MODES, ROOM_NAME_MAX, ROOM_NOTICE_MAX, ROOM_TODO_MAX, ROOM_TODO_TEXT_MAX, SECTION_COLORS, SECTION_NAME_MAX } from './constants.js'
import { currentColor, isColor, normalize, unquote } from './text.js'
import { isLocalTask } from './folders.js'
import { nameProblem } from '../shared/mentions.js'

const BROWSER_GRANT_KINDS = new Set(['post', 'upload', 'download', 'delete', '*'])
export const API_ACTOR = Symbol('external API')
const API_ROOM_FIELDS = new Set(['name', 'notice', 'mode', 'members', 'add', 'remove', 'avatar'])
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/
const TERMINAL_COORD_STATUSES = new Set(['done', 'failed', 'stopped'])

const OWN_RULES = 'Where your instructions say otherwise, follow them.'
const writeIn = language => `Write in ${language ?? 'the user\'s language if known; otherwise Chinese'}.`
// The first Main Bot's greeting when the user wrote before it had a model that works.
const AFTER_USER = 'You were just set up as the user\'s Main Bot. The user wrote to you before your model could answer; their message above has no answer yet. Answer it now, and say in one short sentence that you run their Bot team.'

function cleanRoomAvatar(input) {
  if (input === undefined || input === null) return input
  return { image: cleanAvatarImage(input.image) }
}

function pruneMemberSupervisors(room) {
  if (room.memberSupervisors === undefined) return
  const entries = Object.entries(room.memberSupervisors ?? {}).filter(([memberId, supervisorId]) =>
    memberId !== room.admin && memberId !== supervisorId && room.members.includes(memberId) && room.members.includes(supervisorId))
  if (entries.length === 0) delete room.memberSupervisors
  else room.memberSupervisors = Object.fromEntries(entries)
}

function cleanBrowserGrants(input) {
  if (input === null) return null
  if (!Array.isArray(input) || input.length > 50) throw new Error('Browser grants must be an array of at most 50 entries')
  const grants = []
  const seen = new Set()
  for (const entry of input) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('Each browser grant must have a site and kinds')
    }
    const until = entry.until
    if (until !== undefined) {
      if (typeof until !== 'number' || !Number.isFinite(until)) {
        throw new Error('Browser grant until must be a future epoch-millisecond timestamp')
      }
      if (until <= Date.now()) continue
    }
    const site = typeof entry.site === 'string' ? entry.site.trim().toLowerCase() : ''
    if (site !== '*' && !HOSTNAME.test(site)) throw new Error('Browser grant site must be * or a hostname')
    if (!Array.isArray(entry.kinds) || entry.kinds.length === 0
      || entry.kinds.some(kind => typeof kind !== 'string' || !BROWSER_GRANT_KINDS.has(kind))) {
      throw new Error('Browser grant kinds must be a non-empty subset of post, upload, download, delete, *')
    }
    const kinds = [...new Set(entry.kinds)].sort()
    const key = `${site}\0${kinds.join('\0')}\0${until ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    grants.push({ site, kinds, ...(until !== undefined ? { until } : {}) })
  }
  return grants
}

export function install(rt) {
  const { ctx, defaults, state } = rt

  let bootstrapping = null
  let mainRoleWrite
  const pendingRoomRemovals = new Map()

  // Atomically stops all active coordination-db works/calls/waits for a deleted Bot,
  // deleted group, or removed group member, notifies/wakes upstream callers, and aborts
  // any live DSH execution BEFORE sessions are archived.
  async function stopCoordWorks({ botId, botIds, roomId, reason, by } = {}) {
    const db = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!db || db.readonly || db.isClosed?.()) return { stoppedWorkIds: [], wokenWorkIds: [] }
    const targetBots = botIds !== undefined ? new Set(botIds) : (botId !== undefined ? new Set([botId]) : undefined)
    const stoppedWorkIds = new Set()
    const wokenWorkIds = new Set()
    const settledEvents = []
    try {
      db.transaction(() => {
        const candidateIds = new Set()
        if (targetBots !== undefined && roomId !== undefined) {
          for (const memberId of targetBots) {
            for (const work of db.listWorks({ botId: memberId, roomId, activeOnly: true, limit: 1000 })) {
              candidateIds.add(work.workId)
            }
          }
          for (const call of db.listCalls({ status: 'open', limit: 1000 })) {
            if (call.roomId !== roomId) continue
            if (targetBots.has(call.calleeBotId)) candidateIds.add(call.childWorkId)
            if (targetBots.has(call.callerBotId)) {
              const parent = db.getWork(call.parentWorkId)
              if (parent && parent.roomId === roomId) candidateIds.add(parent.workId)
            }
          }
        } else if (targetBots !== undefined) {
          for (const memberId of targetBots) {
            for (const work of db.listWorks({ botId: memberId, activeOnly: true, limit: 1000 })) {
              candidateIds.add(work.workId)
            }
          }
          for (const call of db.listCalls({ status: 'open', limit: 1000 })) {
            if (targetBots.has(call.calleeBotId)) candidateIds.add(call.childWorkId)
            if (targetBots.has(call.callerBotId)) {
              candidateIds.add(call.parentWorkId)
              candidateIds.add(call.childWorkId)
            }
          }
        } else if (roomId !== undefined) {
          for (const work of db.listWorks({ roomId, activeOnly: true, limit: 1000 })) {
            candidateIds.add(work.workId)
          }
          for (const call of db.listCalls({ status: 'open', limit: 1000 })) {
            if (call.roomId === roomId) candidateIds.add(call.childWorkId)
          }
        }

        for (const workId of candidateIds) {
          const current = db.getWork(workId)
          if (!current || TERMINAL_COORD_STATUSES.has(current.status)) continue
          const senderName = rt.botOf?.(current.botId)?.name ?? 'The other Bot'
          const tag = current.workRef ? ` #${current.workRef}` : ''
          const summaryText = reason || `${senderName} was stopped.`
          const res = db.stopWork(workId, {
            reason: summaryText,
            by,
            cascadeChildren: true,
            summary: summaryText,
            resultMeta: {
              role: 'reply',
              replyTo: current.workId,
              ...(current.workRef ? { workRef: current.workRef } : {}),
              senderName,
              renderedText: `[Work${tag} stopped · ${senderName}]\n${summaryText}`,
              source: {
                replyTo: current.workId,
                ...(current.workRef ? { workRef: current.workRef } : {}),
                senderName,
              },
            },
          })
          if (res.settled) {
            stoppedWorkIds.add(workId)
            settledEvents.push(res)
            for (const childId of res.stoppedChildren ?? []) stoppedWorkIds.add(childId)
            for (const parentId of res.wokenParents ?? []) wokenWorkIds.add(parentId)
            for (const askerId of res.wokenAskers ?? []) wokenWorkIds.add(askerId)
          }
        }
      })
    } catch (error) {
      rt.warn?.('ds-bot: stopping coordination works failed: %s', error?.message ?? error)
    }

    for (const settled of settledEvents) {
      rt.emitWorkSettled?.({ outcome: 'stopped', ...settled })
    }

    if (stoppedWorkIds.size > 0 && typeof rt.abortWorkExecution === 'function') {
      await Promise.allSettled([...stoppedWorkIds].map(workId =>
        Promise.resolve(rt.abortWorkExecution(workId, { reason, by, cascadeChildren: false })).catch(() => {})))
    }
    if (wokenWorkIds.size > 0) {
      void Promise.resolve(rt.kickScheduler?.()).catch(() => {})
    }
    return { stoppedWorkIds: [...stoppedWorkIds], wokenWorkIds: [...wokenWorkIds] }
  }

  // The team folder is DS Bot's own: deleted, it is made again before a Session needs it.
  async function keepTeamFolder() {
    const team = rt.teamFolder()
    if (team !== undefined) await mkdir(team, { recursive: true }).catch(error => rt.warn('ds-bot: team folder %s not made again: %s', team, error))
    return team
  }

  async function resolveTeamWorkspace() {
    if (state.workspaceId && ctx.workspaceRegistry.get(state.workspaceId)) {
      await keepTeamFolder()
      return state.workspaceId
    }
    const path = rt.defaultTeamFolder()
    await mkdir(path, { recursive: true })
    const workspace = await ctx.workspaceRegistry.resolveByPath(path) ?? await ctx.workspaceRegistry.create(path, 'DS Bot')
    const id = workspace?.id
    if (typeof id !== 'string' || id.trim() === '') throw new Error('The DS Bot workspace has no valid ID')
    return id
  }

  async function ensureWorkspace() {
    const id = await resolveTeamWorkspace()
    if (state.workspaceId !== id) {
      state.workspaceId = id
      await rt.save()
    }
    return id
  }

  // Agent presets: the roster the running DSH serves, as the Bot settings list it. A
  // Bot's own pick is checked against it; a Bot without one keeps DS Bot's standard
  // default, and no usable standard leaves the choice to DSH.
  const cleanPreset = (value) => {
    if (value === undefined) return undefined
    if (value === null) return null
    if (typeof value !== 'string') throw new Error('An agent preset must be named by its id')
    const id = value.trim()
    return id === '' ? null : id
  }
  async function agentPresetRows({ fit = false } = {}) {
    const presets = ctx.get?.('agentPresets')
    if (presets === undefined) return []
    const rows = (await presets.list())
      .filter(row => typeof row?.id === 'string' && row.id !== '')
      .map(row => ({
        id: row.id,
        ...(typeof row.name === 'string' && row.name !== '' ? { name: row.name } : {}),
        ...(typeof row.description === 'string' && row.description !== '' ? { description: row.description } : {}),
        ...(row.broken === undefined ? {} : { broken: String(row.broken) }),
      }))
    if (!fit) return rows
    return Promise.all(rows.map(async (row) => {
      if (row.broken !== undefined) return row
      const checked = await presetFits(row.id)
      return checked.fits ? row : { ...row, broken: checked.reason }
    }))
  }
  // A preset DS Bot can run keeps the Bot's own prompt. A composition whose persona is
  // complete replaces every global section — the Bot's identity, its instructions and
  // the Main Bot rules included — so DS Bot does not offer it. The check goes through
  // the public registry and prompt services and reads no declaration; a DSH without
  // them cannot answer, and that baseline is left as it was.
  const BOT_IDENTITY_SECTION = 'bot-identity'
  async function presetFits(id) {
    const presets = ctx.get?.('agentPresets')
    const prompt = ctx.get?.('systemPrompt')
    if (typeof presets?.acquireScope !== 'function' || typeof prompt?.assemble !== 'function') return { fits: true, unverified: true }
    let lease
    try {
      lease = await presets.acquireScope(id)
      const assembly = await prompt.assemble({ scope: lease.key })
      return (assembly?.sections ?? []).some(section => section?.name === BOT_IDENTITY_SECTION)
        ? { fits: true }
        : { fits: false, reason: 'DS Bot needs the Bot\'s own prompt, which this preset replaces' }
    } catch (error) {
      // The probe exists but failed: the preset cannot be verified, so it is refused
      // rather than offered and possibly replacing the Bot's own prompt.
      rt.warn('ds-bot: the agent preset "%s" could not be checked for a Bot: %s', id, error?.message ?? error)
      return { fits: false, reason: 'DS Bot could not verify that it keeps the Bot\'s own prompt' }
    } finally {
      try {
        await lease?.[Symbol.asyncDispose]?.()
      } catch (error) {
        rt.warn('ds-bot: the agent preset scope of "%s" was not released: %s', id, error?.message ?? error)
      }
    }
  }
  // What a Bot's Sessions run, resolved once for every path: its own pick, the standard
  // default when DSH serves it, or the profile's default when it does not. `undefined`
  // when DSH decides (no roster, or a default that cannot be checked): the baseline.
  // `usable: false` carries the user-facing reason a part must not be made on it.
  async function effectivePreset(wanted) {
    if (wanted !== undefined && wanted !== null) {
      const row = (await agentPresetRows()).find(entry => entry.id === wanted)
      if (row === undefined) return { id: wanted, usable: false, problem: `The agent preset "${wanted}" is not available in this DeepSeek Harness. Pick another preset in the Bot's settings.` }
      if (row.broken !== undefined) return { id: wanted, usable: false, problem: `The agent preset "${wanted}" cannot run: ${row.broken}. Pick another preset in the Bot's settings.` }
      const fit = await presetFits(wanted)
      return fit.fits
        ? { id: wanted, usable: true }
        : { id: wanted, usable: false, problem: `The agent preset "${wanted}" cannot be used for a Bot: ${fit.reason}. Pick another preset in the Bot's settings.` }
    }
    const standard = (await agentPresetRows()).find(row => row.id === 'standard' && row.broken === undefined)
    if (standard !== undefined) {
      const fit = await presetFits('standard')
      if (fit.fits) return { id: 'standard', usable: true }
    }
    // No usable standard: DSH composes its own default for a Session that names none.
    // Name that one and check it like any other pick, so a default that replaces the
    // Bot's prompt is refused instead of starting a Bot without its identity. A DSH
    // without the probe keeps the baseline behavior.
    const fallback = ctx.get?.('agentPresets')?.defaultId
    if (typeof fallback !== 'string' || fallback === '') return undefined
    const fit = await presetFits(fallback)
    if (fit.unverified === true) return undefined
    return fit.fits
      ? { id: fallback, usable: true }
      : { id: fallback, usable: false, problem: `The default agent preset "${fallback}" cannot be used for a Bot: ${fit.reason}. Choose a preset for the Bot in its settings.` }
  }
  // A pick must be in the roster, usable, and keep the Bot's own prompt: one that is
  // gone, broken or incompatible is a visible error, never a silent fall back.
  async function checkedPreset(id) {
    const effective = await effectivePreset(id)
    if (effective === undefined || !effective.usable) {
      throw new Error(effective?.problem ?? `The agent preset "${id}" is not available in this DeepSeek Harness. Pick another preset in the Bot's settings.`)
    }
    return effective.id
  }
  // What a new Session of a Bot runs. Under the PTC preset (DSH Desktop's default) a
  // model may call only run_code, which turns down the group_relay call that a group
  // chat's Session is given; so the standard default is named explicitly when DSH
  // serves it. A Session keeps the preset it is made with.
  async function sessionPreset(wanted) {
    const effective = await effectivePreset(wanted)
    if (effective === undefined) return {}
    if (!effective.usable) throw new Error(effective.problem)
    return { agentPreset: effective.id }
  }
  // What a Bot's parts should run, resolved by the same rule as a new Session, so a
  // cleared pick follows the same default creation does. `usable` is false when the
  // preset is gone, broken, or incompatible, so a part is never made on it.
  async function botPresetOf(bot) {
    if (rt.isLocalAgentRef?.(bot?.model ?? bot?.appliedModel) === true) return undefined
    const effective = await effectivePreset(typeof bot?.agentPreset === 'string' && bot.agentPreset !== '' ? bot.agentPreset : undefined)
    if (effective?.usable === true && bot?.id !== undefined) clearPresetWarnings(bot.id, effective.id)
    return effective === undefined ? undefined : { id: effective.id, usable: effective.usable }
  }
  // A pick that cannot make a part is reported once, in the log and through DSH's
  // Session error channel, so the user learns why the Bot keeps its old preset.
  const warnedPresets = new Set()
  function clearPresetWarnings(botId, presetId) {
    if (presetId !== undefined) {
      warnedPresets.delete(`${botId}\0${presetId}`)
      return
    }
    const prefix = `${botId}\0`
    for (const key of warnedPresets) {
      if (key.startsWith(prefix)) warnedPresets.delete(key)
    }
  }
  function presetProblem(bot, id) {
    const key = `${bot.id}\0${id}`
    if (warnedPresets.has(key)) return
    warnedPresets.add(key)
    const why = `The agent preset "${id}" of ${bot.name} cannot run a Bot in this DeepSeek Harness, so it keeps the preset its running conversations were made with. Pick another preset in the Bot's settings.`
    rt.warn('ds-bot: %s', why)
    ctx.emit?.('api-session/error', rt.chatOf(bot.id), why)
  }

  // `dir` is a working folder outside the team workspace. Such a Session is made by cwd
  // alone, so it joins no DSH workspace and the user's own project lists stay as they are —
  // unless the folder is already registered as a workspace, which it then joins (#710).
  // `bot` is the Bot the Session speaks for; its own preset applies. A group's own relay
  // Session names no Bot and keeps the standard default.
  async function createSession(title, { dir, bot, agentPreset, workspaceId, taskRoom, strictDir } = {}) {
    // A Bot's tools run here too; while another dsh holds the team, a new Session would
    // belong to no saved Bot.
    const readOnly = rt.readOnly()
    if (readOnly !== undefined) throw new Error(readOnly)
    // Checked before anything is made, so a pick that is gone or broken leaves no
    // workspace, folder, or Session behind.
    const local = rt.isLocalAgentRef?.(bot?.model ?? bot?.appliedModel) === true
    const preset = await sessionPreset(local ? undefined : agentPreset !== undefined ? agentPreset : bot?.agentPreset)
    if (taskRoom !== undefined) dir = await rt.resolveLocalTaskRoot(taskRoom)
    const usable = dir !== undefined && await rt.isFolder(dir)
    if ((taskRoom !== undefined || strictDir) && !usable) throw new Error('The task workspace folder is unavailable.')
    if (dir !== undefined && !usable) rt.warn('ds-bot: the working folder %s is gone; %s starts in the team workspace', dir, title)
    const known = usable ? await ctx.workspaceRegistry.resolveByPath(dir) : undefined
    const place = known !== undefined ? { workspaceId: known.id } : usable ? { cwd: dir } : { workspaceId: workspaceId ?? await ensureWorkspace() }
    const { sessionId } = await ctx.sessionController.create({ ...place, ...preset })
    try {
      const agent = await rt.resolveAgent(sessionId)
      await ctx.sessionTitle.rename(agent.session, title)
      if (strictDir && !await rt.taskMemberAtRoot(agent.session, dir)) throw new Error('The task relay could not start in its configured folder.')
      if (taskRoom !== undefined) {
        await rt.applyPermission(bot, sessionId, taskRoom)
        if (!await rt.taskMemberAtRoot(agent.session, dir) || await rt.resolveLocalTaskRoot(taskRoom) !== dir) {
          throw new Error('The member session could not start in the task workspace.')
        }
      }
      return sessionId
    } catch (error) {
      if (taskRoom !== undefined || strictDir) await ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
        .catch(archiveError => rt.warn('ds-bot: unused task member Session not archived: %s', archiveError))
      throw error
    }
  }

  function cleanAvatar(input, { previousImage, engine } = {}) {
    if (input === null || typeof input !== 'object') return undefined
    const avatar = {}
    if (typeof input.shape === 'string' && /^[a-z][\w-]{0,31}$/.test(input.shape)) avatar.shape = input.shape
    if (input.image != null) {
      // Existing photos may predate raster validation. Keeping the same image isn't an upload.
      const unchanged = typeof input.image === 'string' && input.image === previousImage
      // Compare with the client's fixed badge, not a caller-supplied SVG template.
      const badge = engine !== undefined && typeof input.image === 'string' && input.image.startsWith('data:image/svg+xml;base64,')
        && input.image === agentAvatar(engine)?.image
      avatar.image = unchanged || badge ? input.image : cleanAvatarImage(input.image)
    }
    return Object.keys(avatar).length > 0 ? avatar : undefined
  }

  // A new Bot or group is written only after its Session is made, several awaits after
  // its name was checked. The name is held from the check until the create ends, so a
  // create or rename that runs meanwhile cannot take it too.
  const held = { bot: new Set(), room: new Set() }
  const pendingBotWrites = new Map()
  // deleteBot waits for the Bot's memory archive and running turns before removing it
  // from state.bots; while it is on its way out, no group or Bot change treats it as
  // alive, and a second deleteBot does not start.
  const deleting = new Set()
  const botDeleteHooks = []
  const liveBot = id => (deleting.has(id) ? undefined : rt.botOf(id))
  const isHeld = (kind, name) => held[kind].has(normalize(name))
  async function holdName(kind, name, work) {
    const key = normalize(name)
    if (key === '') return work()
    held[kind].add(key)
    try {
      return await work()
    } finally {
      held[kind].delete(key)
    }
  }
  const botNameTaken = name => rt.findBot(name) !== undefined || isHeld('bot', name)

  const freshName = (base) => {
    const stem = base.slice(0, 34)
    if (!botNameTaken(stem)) return stem
    let index = 2
    while (botNameTaken(`${stem} ${index}`)) index += 1
    return `${stem} ${index}`
  }

  function cleanSectionName(text, selfId) {
    const next = unquote(text).replace(/\s+/g, ' ').slice(0, SECTION_NAME_MAX)
    if (next === '') throw new Error('Enter a section name')
    if ((state.sections ?? []).some(sec => sec.id !== selfId && normalize(sec.name) === normalize(next))) {
      throw new Error(`Another section is already called "${next}"`)
    }
    return next
  }

  function freshSectionName(base = 'New section') {
    const stem = unquote(base).replace(/\s+/g, ' ').slice(0, SECTION_NAME_MAX - 4) || 'New section'
    const taken = name => (state.sections ?? []).some(sec => normalize(sec.name) === normalize(name))
    if (!taken(stem)) return stem
    let index = 2
    while (taken(`${stem} ${index}`)) index += 1
    return `${stem} ${index}`
  }

  // Resolves a section by id (`sectionId`) or by name/id (`section`, creating one when
  // a new name is given); `null` or an empty string clears the entry's section.
  function resolveSectionInput({ section, sectionId }, { allowCreate = true } = {}) {
    if (section === undefined && sectionId === undefined) return undefined
    const raw = section !== undefined ? section : sectionId
    if (raw === null || raw === '' || /^(none|null|无|未分组)$/i.test(String(raw).trim())) return null
    const list = (state.sections ??= [])
    const byId = list.find(sec => sec.id === raw)
    if (byId !== undefined) return byId.id
    if (section === undefined) throw new Error('Unknown section')
    const byName = list.find(sec => normalize(sec.name) === normalize(raw))
    if (byName !== undefined) return byName.id
    const clean = cleanSectionName(raw)
    if (!allowCreate) return clean
    const created = { id: `sec-${randomUUID().slice(0, 8)}`, name: clean }
    list.push(created)
    return created.id
  }

  // `pickModel` leaves the model to the user: the chat opens on a model card, and the
  // greeting waits until a model is chosen. So does a Bot made when no model it can
  // run on is served.
  async function createBot(options, actorId) {
    if (actorId === API_ACTOR) options = { ...options, createdBy: 'api:external', main: false }
    const cleanName = String(options.name ?? '').trim().slice(0, 40)
    const problem = nameProblem(cleanName)
    if (problem !== undefined) throw new Error(problem)
    if (botNameTaken(cleanName)) throw new Error(`A Bot named ${cleanName} already exists`)
    return holdName('bot', cleanName, () => buildBot(cleanName, options))
  }

  async function buildBot(cleanName, { role = '', instructions = '', color, brief = '', createdBy, main = false, avatar, model, effort, workDir, agentPreset, extraDirs, copyOf, pickModel = false, section, sectionId }) {
    // A chosen preset is checked before the Session is made, so an unknown or broken
    // one leaves no half-made Bot behind.
    const presetId = cleanPreset(agentPreset) ?? undefined
    // The model is fixed at creation, so a later change of the DSH default leaves it alone.
    const modelRef = model ? await rt.resolveModel(model) : pickModel ? undefined : await rt.defaultBotModel()
    const cleanAvatarValue = cleanAvatar(avatar, { engine: model ? rt.localAgentBadge?.(modelRef) : undefined })
    // A thinking level needs a model to resolve against; with none it would be dropped
    // silently, so the create fails before a Session is made.
    if (effort && modelRef === undefined) throw new Error('Pick a model before choosing a thinking level')
    // An explicit level wins; an explicit Default (null) picks the model's own
    // level; an untouched pick inherits the profile default's level.
    const effortId = modelRef === undefined ? undefined
      : effort === null || effort === '' ? undefined
      : (await rt.resolveEffort(modelRef, effort)) ?? await rt.defaultEffort(modelRef)
    const dir = workDir === undefined || workDir === null ? undefined : await rt.cleanWorkDir(workDir)
    const clash = dir === undefined ? undefined : await rt.privateClash(dir)
    if (clash) throw new Error(`${dir} is in or around the folder of ${clash.name}, a private Bot, so ${cleanName} cannot work there`)
    const extras = extraDirs === undefined ? [] : await rt.cleanExtraDirs(extraDirs)
    for (const path of extras) {
      const found = await rt.privateClash(path)
      if (found) throw new Error(`${path} is in or around the folder of ${found.name}, a private Bot, so ${cleanName} cannot work there`)
    }
    if (!main && (section !== undefined || sectionId !== undefined)) resolveSectionInput({ section, sectionId }, { allowCreate: false })
    const firstWorkspaceId = main && pickModel ? await resolveTeamWorkspace() : undefined
    const id = await createSession(cleanName, { dir, bot: { model: modelRef }, agentPreset: presetId, workspaceId: firstWorkspaceId })
    const firstTeam = firstWorkspaceId !== undefined && !state.workspaceId
    try {
      const resolvedSecId = !main ? resolveSectionInput({ section, sectionId }) : undefined
      state.bots[id] = {
        id,
        name: cleanName,
        role: String(role).trim().slice(0, 24),
        // A color is only stored when the user picks one; otherwise the id picks it.
        ...(isColor(currentColor(color)) ? { color: currentColor(color) } : {}),
        ...(cleanAvatarValue ? { avatar: cleanAvatarValue } : {}),
        ...(presetId !== undefined ? { agentPreset: presetId } : {}),
        ...(modelRef ? { model: modelRef } : {}),
        ...(effortId ? { effort: effortId } : {}),
        ...(dir ? { workDir: dir } : {}),
        ...(extras.length > 0 ? { extraDirs: extras } : {}),
        ...(resolvedSecId ? { sectionId: resolvedSecId } : {}),
        instructions: String(instructions).trim(),
        createdAt: Date.now(),
        createdBy: createdBy ?? null,
        capabilities: [],
        packs: [],
      }
      if (main) state.mainBotIds.push(id)
      if (firstTeam) state.workspaceId = firstWorkspaceId
      const creator = createdBy === 'api:external' ? { name: 'The external API' } : rt.botOf(createdBy)
      const original = rt.botOf(copyOf)
      const language = rt.uiLanguage?.()
      // The kickoff arrives as a user message, so it outranks the Bot's instructions
      // unless it gives way to them, and it names no tool those instructions may rule out.
      const kickoff = main
        ? `You were just set up as the user's Main Bot. Greet the user in one or two short messages: say you will run their Bot team and that they can come to you for anything that needs a decision. Then ask in one short question what they want the team to help with first. ${writeIn(language)}`
        : original
          ? `The user just made you as a copy of ${original.name}: same job, fresh memory. Greet the user in one short message, then ask in one short question what this copy should focus on.`
          : creator
            ? `${creator.name} just created you for the user.${brief ? ` Why you exist: ${brief}` : ''}\nGreet the user in one short message, then ask in one short question where to start. Keep it brief.`
            : brief
              ? `The user just created you and sent this first message:\n\n${brief}\n\nIntroduce yourself in one short line, then help with it.`
              : 'The user just created you. Greet the user in one short message, then ask in one short question what you should focus on.'
      const opener = `${kickoff}\n${OWN_RULES}`
      const text = !main && language ? `${opener}\nWrite in ${language}.` : opener
      const bot = state.bots[id]
      const greeting = { text, from: createdBy ?? null, ...(main ? { main: true } : {}) }
      // The Bot is saved by now; a failure here must not archive it in the catch below.
      const scopeTools = () => rt.resolveAgent(id)
        .catch(error => rt.warn('ds-bot: scoped tools for %s not applied: %s', cleanName, error))
      if (modelRef === undefined) bot.kickoff = greeting
      const saving = rt.save()
      pendingBotWrites.set(id, saving)
      try {
        await saving
      } finally {
        pendingBotWrites.delete(id)
      }
      // The Session was resolved before the Bot existed, so its scoped tools land now.
      await scopeTools()
      if (modelRef === undefined) return bot
      // The greeting runs on the Bot's own model, once its provider is registered.
      // Reading the model catalog can throw: the greeting then goes out on the model
      // the Bot has, as a released greeting does. Nothing awaits this chain, so an
      // uncaught rejection here would end the host.
      void rt.waitForModel(bot)
        .then(
          () => rt.applyModel(bot).catch(error => rt.warn('ds-bot: model for %s not applied: %s', cleanName, error)),
          error => rt.warn('ds-bot: model for %s not ready, greeting on its current model: %s', cleanName, error),
        )
        .then(() => sendKickoff(bot, greeting))
        .catch(error => rt.warn('ds-bot: greeting for %s not sent: %s', cleanName, error))
      return bot
    } catch (error) {
      // The Bot's Session was already made: archive it instead of leaving an orphan.
      delete state.bots[id]
      state.mainBotIds = state.mainBotIds.filter(other => other !== id)
      if (firstTeam && state.workspaceId === firstWorkspaceId) delete state.workspaceId
      rt.chatOwners.delete(id)
      // A save that another change queued meanwhile still carries this Bot; a later
      // one writes the team without it.
      void rt.save().catch(() => {})
      await ctx.workspaceRegistry.archiveSession(id)
        .catch(archiveError => rt.warn('ds-bot: archiving the Session for %s failed: %s', cleanName, archiveError))
      throw error
    }
  }

  // Greetings sent, by Bot: one whose turn a key, a sign-in or a balance stops is held
  // again (turns.js), to go out once the user has fixed that.
  const sentKickoffs = new Map()
  function sendKickoff(bot, greeting) {
    // A greeting waiting for its model may still be waiting when the host goes away.
    if (rt.hostClosing?.() === true) return
    if (bot.sessionMissing === rt.chatOf(bot.id)) {
      sentKickoffs.set(bot.id, greeting)
      holdKickoffAgain(bot.id)
      return
    }
    sentKickoffs.set(bot.id, greeting)
    const text = greeting.afterUser ? `${AFTER_USER} ${writeIn(rt.uiLanguage?.())}\n${OWN_RULES}` : greeting.text
    void rt.deliver({ fromId: greeting.from ?? undefined, ...(greeting.from === 'api:external' ? { fromName: 'External API' } : {}), toId: bot.id, text, role: 'kickoff' })
      .catch((error) => {
        if (isMissingSessionError(error)) {
          const missingId = rt.chatOf(bot.id)
          if (missingId !== undefined && bot.sessionMissing !== missingId) bot.sessionMissing = missingId
          holdKickoffAgain(bot.id)
        }
        rt.warn('ds-bot: kickoff failed: %s', error)
      })
  }

  // A held greeting goes out once its Bot has a model, on that model once its provider
  // is registered. False while the Bot has none or its current Session is missing.
  const releasing = new Set()
  async function releaseKickoff(bot) {
    const greeting = bot.kickoff
    if (greeting === undefined || !bot.model) return false
    if (bot.sessionMissing === rt.chatOf(bot.id)) return false
    delete bot.kickoff
    releasing.add(bot.id)
    await rt.save().catch((error) => { releasing.delete(bot.id); throw error })
    const send = () => { releasing.delete(bot.id); sendKickoff(bot, greeting) }
    void rt.waitForModel(bot).then(send, send)
    return true
  }

  // A greeting on its way to a Bot: released and waiting for its model, or sent to its
  // chat and not yet taken up by a turn there (resume.js notes what no turn took up).
  const greetingOut = botId => releasing.has(botId)
    || (rt.unreadOf?.(rt.chatOf(botId)) ?? []).some(args => args.role === 'kickoff')

  function holdKickoffAgain(botId) {
    const bot = rt.botOf(botId)
    const greeting = sentKickoffs.get(botId)
    sentKickoffs.delete(botId)
    if (bot === undefined || greeting === undefined || bot.kickoff !== undefined) return
    // "You are the Main Bot" must not go out after a demotion.
    if (greeting.main && !rt.isMain(botId)) return
    bot.kickoff = greeting
    void rt.save().catch(() => {})
  }

  function clearSentKickoff(botId) {
    sentKickoffs.delete(botId)
  }

  // The user wrote in a Bot's own chat, so a held greeting would only interrupt. The
  // first Main Bot's stays while that Bot has no model it can run on, and a Bot that a
  // key, a sign-in or a balance blocks has none: once it has one, it answers the message
  // first, unless a turn answered it meanwhile (userAnswered). Read from the catalog as
  // last listed, so it is marked before that turn can end.
  function userWrote(botId) {
    const bot = rt.botOf(botId)
    const greeting = bot?.kickoff
    if (greeting === undefined || greeting.afterUser) return
    if (greeting.main && (bot.blocked !== undefined || !rt.isUsable(bot.model))) greeting.afterUser = true
    else delete bot.kickoff
    void rt.save().catch(() => {})
  }

  // A turn that answered the user in a Bot's own chat leaves nothing for a greeting held
  // for that message to answer.
  function userAnswered(botId) {
    sentKickoffs.delete(botId)
    const bot = rt.botOf(botId)
    if (bot?.kickoff?.afterUser !== true) return
    delete bot.kickoff
    void rt.save().catch(() => {})
  }

  async function duplicateBot(id) {
    const bot = liveBot(id)
    if (bot === undefined) throw new Error('Unknown Bot')
    if (bot.private === true) throw new Error(`${bot.name} is private, so it cannot be copied`)
    const served = (await rt.catalog()).some(entry => entry.ref === bot.model)
    const model = served ? bot.model : undefined
    // A folder that went away since leaves the copy in the team workspace.
    const workDir = bot.workDir !== undefined && await rt.isFolder(bot.workDir) ? bot.workDir : undefined
    const extraDirs = (await Promise.all((bot.extraDirs ?? []).map(async dir => (await rt.isFolder(dir) ? dir : undefined)))).filter(Boolean)
    let avatar
    try {
      avatar = cleanAvatar(bot.avatar, { engine: rt.localAgentBadge?.(model) })
    } catch {
      // A legacy photo can stay on its original Bot but can't be added to a new one.
      avatar = { shape: bot.avatar?.shape }
    }
    // No await from here to createBot's check, so two copies at once get different names.
    return createBot({
      name: freshName(`${bot.name} copy`),
      role: bot.role,
      instructions: bot.instructions,
      color: bot.color,
      avatar,
      model,
      // A copy of a Bot on the model's own default stays on it (null marks the
      // explicit Default pick); else the create would inherit the profile level.
      effort: served ? (bot.effort ?? null) : undefined,
      // A preset that is gone or broken since fails the copy with a visible error,
      // rather than starting the copy on some other composition.
      agentPreset: bot.agentPreset,
      workDir,
      extraDirs,
      sectionId: bot.sectionId,
      copyOf: bot.id,
    })
  }

  async function updateBot(id, patch, actorId, fromSessionId) {
    const bot = liveBot(id)
    if (bot === undefined) throw new Error('Unknown Bot')
    if (patch.permission !== undefined && actorId !== undefined) throw new Error('Only the user can change approval and sandbox settings')
    if (patch.autoApprove !== undefined) throw new Error('Choose the review permission mode instead of autoApprove')
    if (patch.browserGrants !== undefined && actorId !== undefined) {
      throw new Error(`Only the user can set what ${bot.name} may do in the browser`)
    }
    if (patch.private !== undefined && actorId !== undefined) {
      throw new Error(`Only the user can make ${bot.name} private or open`)
    }
    // The preset belongs to the user alone: no Bot may choose it for itself or another
    // one through update_bot.
    if (patch.agentPreset !== undefined && actorId !== undefined) {
      throw new Error(`Only the user can choose the agent preset of ${bot.name}`)
    }
    // Checked first, so a pick that is gone or broken leaves everything else unchanged.
    const presetPick = cleanPreset(patch.agentPreset)
    const presetBefore = bot.agentPreset
    if ((patch.section !== undefined || patch.sectionId !== undefined) && actorId !== undefined && !rt.isMain(actorId)) {
      throw new Error(`Only the user or a Main Bot can move ${bot.name} between sidebar sections`)
    }
    if (patch.section !== undefined || patch.sectionId !== undefined) {
      resolveSectionInput({ section: patch.section, sectionId: patch.sectionId }, { allowCreate: false })
    }
    const browserGrants = patch.browserGrants === undefined ? undefined : cleanBrowserGrants(patch.browserGrants)
    // Checked first, so a folder, model or level that does not pass leaves the rest
    // unchanged too.
    const moving = patch.workDir !== undefined
    const workDir = moving ? await rt.cleanWorkDir(patch.workDir ?? '') : undefined
    const extraDirs = patch.extraDirs === undefined ? undefined : await rt.cleanExtraDirs(patch.extraDirs ?? [])
    const flag = patch.private === undefined ? undefined : patch.private === true
    await rt.checkPrivacyChange(bot, { flag, moving, workDir, extraDirs })
    const modelRef = patch.model === undefined ? undefined
      : patch.model === null || patch.model === '' ? null
      : await rt.resolveModel(patch.model)
    // What a Bot runs on changes only from its settings, after the user confirmed: every
    // conversation of the Bot starts a new part for it. A Bot without a model runs on the
    // one it last ran on, and one that never ran runs on DS Bot's models.
    const engineBefore = rt.engineOf === undefined ? undefined : rt.engineOfBot(bot) ?? 'model'
    if (modelRef === null && engineBefore !== undefined && engineBefore !== 'model') throw new Error(`${bot.name} runs on a local agent and keeps a model of it`)
    const engineChanged = !!modelRef && engineBefore !== undefined && rt.engineOf(modelRef) !== engineBefore
    const toLocalAgent = engineChanged ? rt.engineOf(modelRef) !== 'model' : rt.onLocalAgent(bot)
    if (toLocalAgent && extraDirs?.length > 0) throw new Error(`${bot.name} runs on a local agent, which keeps its own file permissions, so it has no extra folders`)
    if (engineChanged && actorId !== undefined) throw new Error(`Only the user can change what ${bot.name} runs on, in the Bot's settings`)
    if (engineChanged && patch.changeEngine !== true) throw new Error(`Changing what ${bot.name} runs on needs a confirmation in the Bot's settings`)
    const avatar = cleanAvatar(patch.avatar, {
      previousImage: bot.avatar?.image,
      engine: engineChanged ? rt.localAgentBadge?.(modelRef) : undefined,
    })
    // A new level resolves against the model the Bot will run on: the new one, the
    // model it keeps, or — the model cleared — the one it last ran on.
    const effortRef = modelRef === undefined ? bot.model ?? bot.appliedModel : modelRef ?? bot.appliedModel
    const presetId = presetPick === undefined || presetPick === null || rt.isLocalAgentRef?.(effortRef) === true
      ? presetPick : await checkedPreset(presetPick)
    let effortId
    if (patch.effort !== undefined) {
      if (patch.effort === null || patch.effort === '') effortId = null
      else {
        if (effortRef === undefined) throw new Error('Pick a model before choosing a thinking level')
        effortId = await rt.resolveEffort(effortRef, patch.effort)
      }
    }
    if (flag === true) {
      while (mainRoleWrite !== undefined) await mainRoleWrite
      if (rt.isMain(id)) throw new Error(`${bot.name} is a Main Bot, so it cannot be private`)
    }
    if (liveBot(id) !== bot) throw new Error('Unknown Bot')
    if (patch.name !== undefined) {
      const next = String(patch.name).trim().slice(0, 40)
      const clash = rt.findBot(next)
      const pending = isHeld('bot', next) && normalize(next) !== normalize(bot.name)
      if (next === '' || (clash && clash.id !== id) || pending) throw new Error(`Name ${next} is not available`)
      // A name saved before the rule stays usable until it changes.
      const problem = next === bot.name ? undefined : nameProblem(next)
      if (problem !== undefined) throw new Error(problem)
      bot.name = next
      const agent = await rt.resolveAgent(rt.chatOf(id))
      await ctx.sessionTitle.rename(agent.session, next)
      await followMemberNames(Object.values(state.rooms).filter(room => room.members.includes(id)))
    }
    const roleBefore = bot.role
    const instructionsBefore = bot.instructions
    if (patch.role !== undefined) bot.role = String(patch.role).trim().slice(0, 24)
    if (patch.instructions !== undefined) bot.instructions = String(patch.instructions).trim()
    let modelChanged = false
    if (patch.color !== undefined) {
      if (patch.color === null) delete bot.color
      else if (isColor(currentColor(patch.color))) bot.color = currentColor(patch.color)
    }
    if (patch.avatar !== undefined) {
      if (avatar) bot.avatar = avatar
      else delete bot.avatar
    }
    if (patch.model !== undefined) {
      // A failure that blocked the Bot was its old model's (turns.js).
      if ((modelRef ?? undefined) !== bot.model) delete bot.blocked
      if (modelRef === null) delete bot.model
      else bot.model = modelRef
      modelChanged = true
    }
    // Extra folders cannot apply on a local agent, so a move there drops them.
    if (engineChanged && toLocalAgent) delete bot.extraDirs
    if (patch.effort !== undefined) {
      if (effortId === null) delete bot.effort
      else bot.effort = effortId
      modelChanged = true
    }
    if (patch.permission !== undefined) await rt.setPermission(bot, patch.permission)
    if (browserGrants !== undefined) {
      if (browserGrants === null) delete bot.browserGrants
      else bot.browserGrants = browserGrants
    }
    if (flag === true) {
      while (mainRoleWrite !== undefined) await mainRoleWrite
      if (rt.isMain(id)) throw new Error(`${bot.name} is a Main Bot, so it cannot be private`)
      bot.private = true
    } else if (flag === false) delete bot.private
    if (presetId !== undefined) {
      if (presetId === null) {
        delete bot.agentPreset
        // The default is now the user's own choice, not an old team's silence: a switch
        // that fails is retried on the next turn instead of leaving the old preset.
        bot.agentPresetDefault = true
        if (presetBefore !== undefined) bot.agentPresetDefaultPending = [...new Set([
          ...ownChatSessions(bot),
          ...rt.groupSessionsOf(bot.id),
        ].filter(Boolean))]
      } else {
        bot.agentPreset = presetId
        delete bot.agentPresetDefault
        delete bot.agentPresetDefaultPending
      }
    }
    if (patch.section !== undefined || patch.sectionId !== undefined) {
      const nextSecId = id === state.mainBotIds[0] ? null : resolveSectionInput({ section: patch.section, sectionId: patch.sectionId })
      if (nextSecId === null || nextSecId === undefined) delete bot.sectionId
      else bot.sectionId = nextSecId
    }
    const moved = moving && workDir !== bot.workDir
    if (moving) {
      if (workDir === undefined) delete bot.workDir
      else bot.workDir = workDir
    }
    // A Session keeps its folder, so new extra folders hold from the Bot's next step on.
    if (extraDirs !== undefined) {
      if (extraDirs.length === 0) delete bot.extraDirs
      else bot.extraDirs = extraDirs
    }
    await rt.save()
    // The system prompt reads the live profile every turn, but a Session with
    // several rounds behind it follows the old kickoff's pull until a message
    // lands; notify the Bot's chat so the next turn honors the new profile.
    const notes = []
    if (bot.role !== roleBefore) notes.push(`Your role is now "${bot.role || '(none)'}"`)
    if (bot.instructions !== instructionsBefore) notes.push(`Your instructions now read:\n${bot.instructions || '(none)'}`)
    // A held greeting means the model pick is still open: the kickoff it later sends
    // already reads the new profile, and a notice would start a turn before that.
    // A Bot editing itself in its own chat just got the tool result in the turn
    // that made the edit; a notice there would only buy it a second, unsolicited
    // reply. The same edit made from a group Session reaches no own-chat turn, so
    // the notice still goes out.
    const selfEditInChat = actorId === bot.id && fromSessionId === rt.chatOf(bot.id)
    if (notes.length > 0 && bot.kickoff === undefined && !selfEditInChat) {
      void rt.deliver({ toId: bot.id, text: notes.join('\n'), role: 'update' })
        .catch(error => rt.warn('ds-bot: profile update for %s not delivered: %s', bot.name, error?.message ?? error))
    }
    if (modelChanged) await rt.applyModel(bot, { force: true })
    if (engineChanged) void rt.followEngine(bot.id)
    if (moved) void rt.followFolder({ botId: bot.id })
    // A new model lifted what blocked the Bot; a new thinking level alone fixes nothing.
    // releaseKickoff itself leaves when the Bot still lacks a model or holds no greeting.
    if (modelChanged && bot.blocked === undefined) await releaseKickoff(bot)
    // A Session keeps the preset it was made with, so a new pick moves the Bot's own
    // chat and each of its group Sessions on to a fresh part at their next idle moment;
    // the earlier parts stay readable and input that arrives meanwhile moves along.
    if (presetId !== undefined && presetId !== (presetBefore ?? null)) {
      clearPresetWarnings(bot.id)
      void rt.applyBotPreset?.(bot)
        .catch(error => rt.warn('ds-bot: %s does not move on to a part on its new agent preset: %s', bot.name, error))
    }
    return bot
  }

  async function setFlags(id, { pinned, hidden, sectionId }) {
    const entry = rt.botOf(id) ?? rt.roomOf(id) ?? rt.own(state.agents, id)
    if (entry === undefined) throw new Error('Unknown conversation')
    if (typeof pinned === 'boolean') entry.pinned = pinned
    if (typeof hidden === 'boolean') entry.hidden = hidden
    if (sectionId !== undefined) {
      if (sectionId === null || sectionId === '' || id === state.mainBotIds[0]) delete entry.sectionId
      else if (typeof sectionId === 'string' && (state.sections ?? []).some(sec => sec.id === sectionId)) entry.sectionId = sectionId
      else throw new Error('Unknown section')
    }
    await rt.save()
    return entry
  }

  async function saveSection({ id, name, collapsed, color, items, add, remove } = {}) {
    if (color !== undefined && color !== null && color !== '' && !SECTION_COLORS.includes(color)) {
      throw new Error('Unknown section color')
    }
    const list = (state.sections ??= [])
    let sec
    if (id !== undefined && id !== null && id !== '') {
      sec = list.find(entry => entry.id === id)
      if (sec === undefined) throw new Error('Unknown section')
      if (name !== undefined) sec.name = cleanSectionName(name, sec.id)
      if (typeof collapsed === 'boolean') {
        if (collapsed) sec.collapsed = true
        else delete sec.collapsed
      }
      if (color !== undefined) {
        if (color === null || color === '') delete sec.color
        else sec.color = color
      }
    } else {
      const clean = name !== undefined && String(name).trim() !== '' ? cleanSectionName(name) : freshSectionName()
      sec = {
        id: `sec-${randomUUID().slice(0, 8)}`,
        name: clean,
        ...(collapsed === true ? { collapsed: true } : {}),
        ...(SECTION_COLORS.includes(color) ? { color } : {}),
      }
      list.push(sec)
    }
    const entryOf = entryId => (entryId === state.mainBotIds[0] ? undefined : rt.botOf(entryId) ?? rt.roomOf(entryId) ?? rt.own(state.agents, entryId))
    if (Array.isArray(items)) {
      const keep = new Set(items)
      for (const entry of [...Object.values(state.bots), ...Object.values(state.rooms), ...Object.values(state.agents)]) {
        if (entry.sectionId === sec.id && !keep.has(entry.id)) delete entry.sectionId
      }
      for (const itemId of keep) {
        const entry = entryOf(itemId)
        if (entry !== undefined) entry.sectionId = sec.id
      }
    }
    for (const itemId of add ?? []) {
      const entry = entryOf(itemId)
      if (entry !== undefined) entry.sectionId = sec.id
    }
    for (const itemId of remove ?? []) {
      const entry = entryOf(itemId)
      if (entry !== undefined && entry.sectionId === sec.id) delete entry.sectionId
    }
    await rt.save()
    return sec
  }

  async function reorderSections(ids) {
    if (!Array.isArray(ids)) throw new Error('Section order must be an array of section ids')
    const list = (state.sections ??= [])
    const byId = new Map(list.map(sec => [sec.id, sec]))
    const next = []
    for (const id of ids) {
      const sec = byId.get(id)
      if (sec !== undefined) {
        next.push(sec)
        byId.delete(id)
      }
    }
    for (const sec of byId.values()) next.push(sec)
    state.sections = next
    await rt.save()
    return state.sections
  }

  async function deleteSection(id) {
    const list = (state.sections ??= [])
    if (!list.some(sec => sec.id === id)) throw new Error('Unknown section')
    state.sections = list.filter(sec => sec.id !== id)
    for (const entry of [...Object.values(state.bots), ...Object.values(state.rooms), ...Object.values(state.agents)]) {
      if (entry.sectionId === id) delete entry.sectionId
    }
    await rt.save()
  }

  // ---------------------------------------------------------------------------
  // Group chat settings. The user and every Main Bot may change any group; a group's
  // admin may change its own group but not delete it. Only a member can be admin.

  const roomBusy = id => [...rt.roomProgress.values()].some(round => round.roomId === id)
  const autoRoomName = members => ['You', ...members.map(id => rt.botOf(id)?.name).filter(Boolean)].join(', ')
  // A notice past the limit is refused rather than silently cut (#710).
  const cleanNotice = (text) => {
    const notice = String(text ?? '').trim()
    if (notice.length > ROOM_NOTICE_MAX) throw new Error(`A group's notice can hold at most ${ROOM_NOTICE_MAX} characters; this one has ${notice.length}`)
    return notice
  }

  function cleanRoomName(text, selfId, taskGroup = false) {
    const next = unquote(text).replace(/\s+/g, ' ').slice(0, ROOM_NAME_MAX)
    if (next !== '' && (rt.findRooms(next).some(room => room.id !== selfId && !(taskGroup && room.taskGroup === true))
      || isHeld('room', next))) throw new Error(`Another group chat is already called "${next}"`)
    return next
  }

  async function retitleRoom(room) {
    if (room.taskWorkspacePending) return
    try {
      const agent = await rt.resolveAgent(rt.sessionOfRoom(room))
      await ctx.sessionTitle.rename(agent.session, room.name)
    } catch (error) {
      rt.warn('ds-bot: group title for %s not updated: %s', room.name, error)
    }
  }

  // Groups without a chosen name are named after their members, so they follow renames.
  async function followMemberNames(rooms = Object.values(state.rooms)) {
    for (const room of rooms) {
      if (room.named) continue
      const next = autoRoomName(room.members)
      if (next === room.name) continue
      room.name = next
      await retitleRoom(room)
    }
  }

  function checkMembers(members, taskGroup) {
    if (taskGroup === true) {
      if (members.length === 0) throw new Error('A task needs at least one non-private Bot.')
    } else if (members.length < 2) throw new Error('A group chat needs at least two Bots')
    if (members.length > ROOM_MAX_MEMBERS) throw new Error(`A group chat holds at most ${ROOM_MAX_MEMBERS} Bots`)
    rt.checkNoPrivate(members)
  }

  function checkReplyMode(mode, taskGroup) {
    if (!ROOM_MODES.includes(mode)) throw new Error(`Reply mode must be one of ${ROOM_MODES.join(', ')}`)
    if (taskGroup === true && mode !== 'admin') throw new Error('Plain task messages go to the account manager.')
  }

  // A Main Bot leads the groups it makes; a group the user makes is led by a Main Bot
  // member when it has one.
  const defaultAdmin = (members, createdBy) => (members.includes(createdBy) ? createdBy : members.find(rt.isMain) ?? null)

  async function createRoom({ members: memberIds = [], name: roomName, avatar, notice, mode, admin, createdBy, section, sectionId, taskGroup, creationRequestId, creationFingerprint, greet } = {}) {
    const members = [...new Set(memberIds)].filter(id => liveBot(id))
    checkMembers(members, taskGroup)
    const custom = cleanRoomName(roomName ?? '', undefined, taskGroup)
    let adminId
    if (taskGroup === true) {
      adminId = admin ?? (members.length === 1 ? members[0] : null)
      if (adminId === null) throw new Error('Choose a task member as account manager.')
    } else adminId = admin !== undefined ? admin : defaultAdmin(members, createdBy)
    if (adminId !== null && !members.includes(adminId)) throw new Error('The admin must be a member of the group')
    if (mode !== undefined) checkReplyMode(mode, taskGroup)
    if (section !== undefined || sectionId !== undefined) resolveSectionInput({ section, sectionId }, { allowCreate: false })
    const photo = cleanRoomAvatar(avatar)
    if (taskGroup === true) {
      const id = creationRequestId === undefined ? `task-${randomUUID()}` : `task-${creationRequestId}-${creationFingerprint.slice(0, 16)}`
      let room
      await rt.save({ required: true, prepare: () => {
        if (state.rooms[id] || (creationRequestId !== undefined && Object.hasOwn(state.deletedRoomCreations ?? {}, creationRequestId))) {
          throw Object.assign(new Error('This task creation request has already been used.'), { code: 'bot/stale' })
        }
        if (members.some(member => !liveBot(member))) throw new Error('The selected task members changed. Choose them again.')
        checkMembers(members, true)
        cleanRoomName(custom, undefined, true)
        const resolvedSecId = resolveSectionInput({ section, sectionId })
        room = {
          id, name: custom || autoRoomName(members), ...(custom ? { named: true } : {}),
          ...(photo ? { avatar: photo } : {}), ...(resolvedSecId ? { sectionId: resolvedSecId } : {}),
          members, admin: adminId, taskGroup: true, taskWorkspaceManaged: true, taskWorkspacePending: true,
          ...(greet ? { taskWorkspaceGreet: true } : {}),
          ...(creationRequestId !== undefined ? { creationRequestId, creationFingerprint } : {}),
          mode: mode ?? 'admin', notice: cleanNotice(notice), createdAt: Date.now(), createdBy: createdBy ?? null,
        }
        return { snapshot: { rooms: { ...state.rooms, [id]: room } }, commit: () => { state.rooms[id] = room } }
      } })
      return room
    }
    return holdName('room', custom, () => buildRoom({ members, custom, avatar: photo, notice, mode, adminId, createdBy, section, sectionId }))
  }

  async function buildRoom({ members, custom, avatar, notice, mode, adminId, createdBy, section, sectionId }) {
    const title = custom || autoRoomName(members)
    // The group's own Session only relays; like a member's it moves to a fresh part
    // in the group's folder once the group has one (parts.js).
    const id = await createSession(title)
    try {
      // A member deleted while the Session was made stays out, and the group is checked
      // again as it is written.
      const live = members.filter(member => liveBot(member))
      checkMembers(live)
      const lead = adminId === null || live.includes(adminId) ? adminId : defaultAdmin(live, createdBy)
      const name = custom || autoRoomName(live)
      const resolvedSecId = resolveSectionInput({ section, sectionId })
      const room = {
        id,
        name,
        ...(custom ? { named: true } : {}),
        ...(avatar ? { avatar } : {}),
        ...(resolvedSecId ? { sectionId: resolvedSecId } : {}),
        members: live,
        admin: lead,
        mode: mode ?? 'admin',
        notice: cleanNotice(notice),
        createdAt: Date.now(),
        createdBy: createdBy ?? null,
      }
      state.rooms[id] = room
      await rt.save()
      // A new Session starts on DSH's default, which may be a model no longer served.
      await rt.selectRoomSession(id)
      // The Session was resolved before the group owned it, so its relay tool lands now.
      await rt.resolveAgent(id)
      if (name !== title) await retitleRoom(room)
      return room
    } catch (error) {
      // The group's Session was already made: archive it instead of leaving an orphan.
      delete state.rooms[id]
      void rt.save().catch(() => {})
      await ctx.workspaceRegistry.archiveSession(id)
        .catch(archiveError => rt.warn('ds-bot: archiving the Session for %s failed: %s', title, archiveError))
      throw error
    }
  }

  // What a change would write to the group as it is now, or why it cannot be made. It
  // reads only the team, so updateRoom runs it to fail fast and again after its last
  // await: another change or a deleted Bot may have come in meanwhile, and `add` and
  // `remove` apply to the members the group has then.
  function planRoomChange(room, patch, actorId) {
    const byApi = actorId === API_ACTOR
    if (byApi && Object.keys(patch).some(field => !API_ROOM_FIELDS.has(field))) throw new Error('The API can only change safe group settings')
    const byMain = actorId === undefined || rt.isMain(actorId)
    const byAdmin = !byMain && rt.isAdminOf(room, actorId)
    if (!byMain && !byAdmin && !byApi) throw new Error(`Only the user, a Main Bot, or the admin of "${room.name}" can change it`)
    let members = Array.isArray(patch.members) ? [...new Set(patch.members)] : [...room.members]
    for (const member of patch.add ?? []) if (!members.includes(member)) members.push(member)
    members = members.filter(member => !(patch.remove ?? []).includes(member) && liveBot(member))
    const current = room.members.filter(member => liveBot(member))
    const membershipChanged = members.length !== current.length || members.some(member => !current.includes(member))
    if (membershipChanged) checkMembers(members, room.taskGroup)
    let admin = room.admin ?? null
    if (patch.admin !== undefined) {
      admin = patch.admin || null
      if (admin === null && byAdmin) throw new Error('Hand the admin role to another member instead of leaving the group without one')
      if (admin === null && room.taskGroup === true) throw new Error('Choose a task member as account manager.')
      if (admin !== null && !members.includes(admin)) throw new Error(`${rt.botOf(admin)?.name ?? 'That Bot'} must be a member to be the admin`)
    }
    if (admin !== null && !members.includes(admin)) {
      if (byAdmin && admin === actorId) throw new Error('Hand the admin role to another member before leaving the group')
      admin = null
    }
    if (room.taskGroup === true && (membershipChanged || patch.admin !== undefined)) {
      if (members.length === 1) admin = members[0]
      if (admin === null) throw new Error('Choose a task member as account manager.')
    }
    if (patch.memberSupervisor !== undefined) {
      const { memberId, supervisorId } = patch.memberSupervisor ?? {}
      if (room.taskGroup !== true) throw new Error('Direct supervisors can only be set in a task group')
      if (typeof memberId !== 'string' || typeof supervisorId !== 'string' || memberId === supervisorId || memberId === admin
        || ![memberId, supervisorId].every(id => room.members.includes(id) && members.includes(id))) {
        throw new Error('Choose a different group member as the direct supervisor of a non-admin member')
      }
    }
    if (patch.mode !== undefined) checkReplyMode(patch.mode, room.taskGroup)
    const notice = patch.notice === undefined ? undefined : cleanNotice(patch.notice)
    if ((patch.workDir !== undefined || patch.extraDirs !== undefined) && byAdmin) throw new Error(`Only the user or a Main Bot can set the folder of "${room.name}"`)
    if ((patch.section !== undefined || patch.sectionId !== undefined) && byAdmin) {
      throw new Error(`Only the user or a Main Bot can move "${room.name}" between sidebar sections`)
    }
    if (patch.section !== undefined || patch.sectionId !== undefined) {
      resolveSectionInput({ section: patch.section, sectionId: patch.sectionId }, { allowCreate: false })
    }
    // A Bot's own permissions are the user's to set, so a group's are too.
    if (patch.permission !== undefined && actorId !== undefined) throw new Error(`Only the user can set the permissions of "${room.name}"`)
    if (patch.autoApprove !== undefined) throw new Error('Choose the review permission mode instead of autoApprove')
    const permission = patch.permission === undefined ? undefined : rt.cleanRoomPermission(patch.permission)
    // The second run is the last check before the change is written, so no other change
    // can take the name in between.
    const name = patch.name === undefined ? undefined : cleanRoomName(patch.name, room.id, room.taskGroup)
    if (patch.workDir !== undefined && (room.taskWorkspaceManaged || room.taskWorkspacePending || room.taskWorkspaceTargets?.local?.managed)) {
      throw Object.assign(new Error('Select and confirm a task workspace in the workbench.'), { code: 'bot/refused' })
    }
    return { members, admin, name, notice, permission }
  }

  // `actorId` is the Bot asking, or undefined for the user. Returns what changed, in words.
  async function updateRoom(id, patch, actorId) {
    const asked = rt.roomOf(id)
    if (asked === undefined) throw new Error('Unknown group chat')
    planRoomChange(asked, patch, actorId)
    const avatar = cleanRoomAvatar(patch.avatar)
    const moving = patch.workDir !== undefined
    const workDir = moving ? await rt.cleanWorkDir(patch.workDir ?? '') : undefined
    const extraDirs = patch.extraDirs === undefined ? undefined : await rt.cleanExtraDirs(patch.extraDirs ?? [])
    for (const path of [...(workDir === undefined ? [] : [workDir]), ...(extraDirs ?? [])]) {
      const clash = await rt.privateClash(path)
      if (clash) throw new Error(`${path} is in or around the folder of ${clash.name}, a private Bot, so a group cannot work there`)
    }
    for (let removal = pendingRoomRemovals.get(id); removal?.members.includes(patch.admin); removal = pendingRoomRemovals.get(id)) {
      await removal.saved.catch(() => {})
    }
    if (moving) await rt.recoverLegacyTaskInputs?.(rt.roomOf(id))
    // No await from here until every change is written.
    const room = rt.roomOf(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const { members, admin, name, notice, permission } = planRoomChange(room, patch, actorId)
    const rootChanging = moving && isLocalTask(rt, room) && rt.localTaskFolder(room) !== rt.localTaskFolder({ ...room, workDir })
    if (rootChanging || moving && rt.taskWorkspaceChanging?.(room.id)) rt.assertTaskWorkspaceIdle(room)

    const changes = []
    const updatesMembership = Array.isArray(patch.members) || (patch.add?.length ?? 0) > 0 || (patch.remove?.length ?? 0) > 0
      || room.members.some(member => !members.includes(member))
    const updatesTaskAdmin = room.taskGroup === true && patch.admin !== undefined
    if (!updatesMembership && room.taskGroup !== true && admin !== (room.admin ?? null)) {
      room.admin = admin
      pruneMemberSupervisors(room)
      changes.push(admin ? `made ${rt.botOf(admin).name} the admin` : 'removed the admin')
      if (admin === null) rt.goalAdminCleared?.(room, 'no admin is assigned')
    }
    if (patch.mode !== undefined && patch.mode !== room.mode) {
      room.mode = patch.mode
      changes.push(patch.mode === 'admin' ? 'plain messages now go to the admin first' : 'every member now replies in turn')
    }
    if (notice !== undefined && notice !== (room.notice ?? '')) {
      room.notice = notice
      changes.push(notice ? 'updated the notice' : 'cleared the notice')
    }
    if (avatar !== undefined && avatar?.image !== room.avatar?.image) {
      if (avatar === null) delete room.avatar
      else room.avatar = avatar
      changes.push(avatar === null ? 'removed the avatar' : 'updated the avatar')
    }
    // Members' group conversations move on to the folder at their next turn there;
    // the group's own Session moves the same way, now when it is idle.
    if (moving && workDir !== room.workDir) {
      if (room.taskWorkspaceTargets?.local) delete room.taskWorkspaceTargets.local
      delete room.folderNotice
      if (workDir === undefined) delete room.workDir
      else room.workDir = workDir
      if (rootChanging) rt.invalidateLocalTaskSendEnvironment?.(room.id)
      // A member's own pick for this group gives way to the group's folder, and a
      // cleared one does not bring it back.
      delete room.memberDirs
      changes.push(workDir ? `every member now works in ${workDir} here`
        : isLocalTask(rt, room) ? 'every member now works in the team workspace here' : 'every member works in its own folder again')
      void rt.followFolder({ roomId: room.id })
    }
    if (extraDirs !== undefined && extraDirs.join('\n') !== (room.extraDirs ?? []).join('\n')) {
      if (extraDirs.length === 0) delete room.extraDirs
      else room.extraDirs = extraDirs
      changes.push(extraDirs.length > 0 ? `every member also works in ${extraDirs.join(', ')} here` : 'removed the extra folders')
    }
    const before = room.name
    if (name !== undefined) {
      if (name !== '') {
        room.named = true
        room.name = name
      } else {
        delete room.named
      }
    }
    if (!room.named && !updatesMembership) room.name = autoRoomName(room.members)
    // The preset is written before its first await; the members' Sessions follow it.
    if (permission !== undefined && await rt.setRoomPermission(room, permission)) {
      changes.push(permission ? `every member now works with the ${permission} permissions here` : 'every member uses its own permissions again')
    }
    if (room.name !== before) {
      changes.push(`renamed it "${room.name}"`)
      await retitleRoom(room)
    }
    if (patch.section !== undefined || patch.sectionId !== undefined) {
      const nextSecId = resolveSectionInput({ section: patch.section, sectionId: patch.sectionId })
      if ((nextSecId ?? undefined) !== room.sectionId) {
        if (nextSecId === null || nextSecId === undefined) {
          delete room.sectionId
          changes.push('removed it from its sidebar section')
        } else {
          room.sectionId = nextSecId
          const secName = (state.sections ?? []).find(sec => sec.id === nextSecId)?.name ?? nextSecId
          changes.push(`moved it to section "${secName}"`)
        }
      }
    }
    if (!updatesMembership && !updatesTaskAdmin && patch.memberSupervisor === undefined) await rt.save()
    else {
      const noteCleanups = []
      let coordStopPromise
      let removed = []
      let membershipChanged = false
      let retitle = false
      const saved = rt.save({ required: true, prepare: () => {
        const current = rt.roomOf(id)
        if (current === undefined) throw new Error('Unknown group chat')
        const { members, admin } = planRoomChange(current, patch, actorId)
        const added = members.filter(member => !current.members.includes(member))
        removed = current.members.filter(member => !members.includes(member))
        const prevAdmin = current.admin ?? null
        const applyMembership = target => {
          target.members = members.filter(member => liveBot(member))
          if (target.taskGroup !== true || membershipChanged || updatesTaskAdmin) {
            const chosenAdmin = target.taskGroup === true || patch.admin !== undefined ? admin : (target.admin ?? null)
            target.admin = target.taskGroup === true && target.members.length === 1
              ? target.members[0]
              : (target.members.includes(chosenAdmin) ? chosenAdmin : null)
          }
          if (patch.memberSupervisor !== undefined) {
            const { memberId, supervisorId } = patch.memberSupervisor
            target.memberSupervisors = { ...target.memberSupervisors, [memberId]: supervisorId }
          }
          pruneMemberSupervisors(target)
          if (!target.named) target.name = autoRoomName(target.members)
        }
        membershipChanged = added.length > 0 || removed.length > 0
        const next = { ...current }
        applyMembership(next)
        if (removed.length > 0 && next.goal !== undefined) {
          next.goal = structuredClone(next.goal)
          for (const member of removed) rt.goalMemberRemoved?.(next, member)
        }
        const sessionState = rt.groupSessionDropSnapshot(next, removed)
        const names = ids => ids.map(member => liveBot(member)?.name).filter(Boolean).join(', ')
        const removedNames = names(removed)
        if (added.length > 0) changes.unshift(`added ${names(added)}`)
        if (removedNames !== '') changes.push(`removed ${removedNames}`)
        if ((next.admin ?? null) !== prevAdmin) changes.push(next.admin ? `made ${rt.botOf(next.admin).name} the admin` : 'removed the admin')
        if (removed.length > 0) pendingRoomRemovals.set(id, { members: removed, saved })
        return {
          snapshot: { ...sessionState, rooms: { ...state.rooms, [current.id]: next } },
          commit: () => {
            if (state.rooms[current.id] !== current) return
            if (removed.length > 0) {
              coordStopPromise = stopCoordWorks({
                botIds: removed, roomId: current.id, reason: 'Member was removed from the group',
                by: typeof actorId === 'string' ? actorId : 'user',
              })
              for (const member of removed) {
                if (current.seen) delete current.seen[member]
                rt.forgetSessionChanges?.(current.sessions?.[member])
                for (const segment of current.segments?.[member] ?? []) rt.forgetSessionChanges?.(segment.sessionId)
                noteCleanups.push(rt.dropGroupSession(current, member))
                rt.cancelMemberTasks?.(current, member, 'Member was removed from the group')
                rt.goalMemberRemoved?.(current, member)
              }
            }
            const previousName = current.name
            const previousAdmin = current.admin ?? null
            applyMembership(current)
            if (previousAdmin !== null && current.admin === null && rt.goalAdminCleared?.(current, 'no admin is assigned')) {
              void rt.save().catch(() => {})
            }
            retitle = current.name !== previousName
          },
        }
      } })
      try {
        await saved
      } finally {
        if (pendingRoomRemovals.get(id)?.saved === saved) pendingRoomRemovals.delete(id)
      }
      if (coordStopPromise !== undefined) await coordStopPromise.catch(() => {})
      if (noteCleanups.length > 0) await Promise.allSettled(noteCleanups)
      for (const member of removed) {
        await rt.stopMemberRoomTasks?.(room.id, member, 'removed from group')
          .catch(error => rt.warn('ds-bot: stopping group tasks for removed member %s in %s failed: %s', member, room.name, error))
        await rt.reconcileStoppedRoomTask?.(room.id, member)
          .catch(error => rt.warn('ds-bot: reconciling group batch for removed member %s in %s failed: %s', member, room.name, error))
      }
      if (retitle) await retitleRoom(room)
      if (membershipChanged && !room.taskWorkspacePending) await rt.selectRoomSession?.(rt.sessionOfRoom(room), room)
    }
    return { room, changes }
  }

  async function deleteRoom(id) {
    const room = rt.roomOf(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const requestId = room.creationRequestId
    // Before the group's Sessions leave the state, which the archive reads.
    let archived = requestId === undefined ? rt.archiveGroupMemory(room) : undefined
    // Settle pending roomReports with their rich deletion notice BEFORE sweeping remaining
    // coordination works so `forgetRoomReports` still finds every open report.
    await rt.forgetRoomReports?.(room).catch(error => rt.warn('ds-bot: settling reports of deleted group %s failed: %s', room.name, error))
    // Atomically stop all coordination works/calls/waits tied to this group and notify upstream.
    await stopCoordWorks({ roomId: room.id, reason: `Group "${room.name}" was deleted before it finished.`, by: 'roster:deleteRoom' })
    await rt.stopRoomTasks?.(room.id, 'group deleted')
      .catch(error => rt.warn('ds-bot: stopping tasks of deleted group %s failed: %s', room.name, error))
    const noteCleanups = []
    const cleanSessions = () => {
      archived ??= rt.archiveGroupMemory(room)
      for (const botId of new Set([...Object.keys(room.sessions ?? {}), ...Object.keys(room.segments ?? {})])) {
        rt.forgetSessionChanges?.(room.sessions?.[botId])
        for (const segment of room.segments?.[botId] ?? []) rt.forgetSessionChanges?.(segment.sessionId)
        noteCleanups.push(rt.dropGroupSession(room, botId))
      }
      const partIds = (room.parts ?? []).map(segment => segment?.sessionId).filter(Boolean)
      if (partIds.length > 0) noteCleanups.push(rt.deleteSegmentNotes?.(partIds))
      const roomSessions = new Set([rt.sessionOfRoom(room), ...partIds].filter(Boolean))
      for (const sid of roomSessions) {
        delete state.switching[sid]
        delete state.questions[sid]
        if (state.views !== undefined) delete state.views[sid]
        if (state.closedCards !== undefined) delete state.closedCards[sid]
        if (state.closedCardSeqs !== undefined) delete state.closedCardSeqs[sid]
        delete state.exchangeTurns[sid]
        rt.forgetSessionParts?.(sid)
        rt.forgetSessionTurn?.(sid)
        rt.forgetHeldSteps?.(sid)
        rt.forgetSessionModel?.(sid)
      }
    }
    if (requestId === undefined) {
      cleanSessions()
      delete state.rooms[room.id]
    } else {
      const removed = { [requestId]: true }
      await rt.save({ required: true, prepare: () => {
        if (state.rooms[room.id] !== room) throw new Error('The group chat changed before it could be deleted.')
        const rooms = { ...state.rooms }
        delete rooms[room.id]
        return {
          snapshot: { rooms, deletedRoomCreations: { ...state.deletedRoomCreations, ...removed } },
          commit: () => {
            Object.assign(state.deletedRoomCreations ??= {}, removed)
            try { cleanSessions() } finally { delete state.rooms[room.id] }
          },
        }
      } })
    }
    rt.roomInbox.delete(room.id)
    rt.dropGroupLines(room.id)
    await archived
    await Promise.allSettled(noteCleanups)
    const failed = await saveForDelete()
    // Armed scheduled tasks refuse a plain archive and would keep delivering into
    // the deleted group; the session-stop that stopActivity runs removes them.
    if (!room.taskWorkspacePending) await ctx.workspaceRegistry.archiveSession(rt.sessionOfRoom(room), { stopActivity: true })
      .catch(error => rt.warn('ds-bot: group chat %s not archived: %s', room.name, error))
    if (failed !== undefined) throw failed
  }

  // The shared to-do list of a group lives on the room, so every member reads the same
  // list and deleting the group deletes it with the rest of the room.
  async function addRoomTodo(id, text, by) {
    const room = rt.roomOf(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
    if (clean === '') throw new Error('Write the to-do first.')
    if (clean.length > ROOM_TODO_TEXT_MAX) throw new Error(`Keep a to-do under ${ROOM_TODO_TEXT_MAX} characters.`)
    const todos = room.todos ??= []
    if (todos.length >= ROOM_TODO_MAX) throw new Error(`The shared to-do list is full (${ROOM_TODO_MAX}). Remove one or clear the completed items.`)
    const item = { id: randomUUID(), text: clean, done: false, createdAt: Date.now(), ...(by ? { createdBy: by } : {}) }
    todos.push(item)
    await rt.save()
    return item
  }

  // Without `done` the item flips; ticking twice is not an error, so two members can
  // act on the same row without a race.
  async function setRoomTodoDone(id, todoId, done, by) {
    const room = rt.roomOf(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const item = (room.todos ?? []).find(entry => entry.id === todoId)
    if (item === undefined) throw new Error('That to-do is no longer on the list.')
    const next = done === undefined ? item.done !== true : done === true
    if (item.done !== next) {
      item.done = next
      if (next) {
        item.doneAt = Date.now()
        if (by) item.doneBy = by
      } else {
        delete item.doneAt
        delete item.doneBy
      }
      await rt.save()
    }
    return item
  }

  async function removeRoomTodo(id, todoId) {
    const room = rt.roomOf(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const todos = room.todos ?? []
    const index = todos.findIndex(entry => entry.id === todoId)
    if (index === -1) throw new Error('That to-do is no longer on the list.')
    const [item] = todos.splice(index, 1)
    await rt.save()
    return item
  }

  // Open rows stay. A full list is unblocked by dropping the completed ones, or by
  // removing a single row, and nothing is discarded on its own.
  async function clearDoneRoomTodos(id) {
    const room = rt.roomOf(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const todos = room.todos ?? []
    const removed = []
    let index = 0
    while (index < todos.length) {
      if (todos[index].done === true) removed.push(todos.splice(index, 1)[0])
      else index += 1
    }
    if (removed.length > 0) await rt.save()
    return removed
  }

  // The first Main Bot is the sidebar tile. `replace` gives a Main Bot's place to
  // another Bot in one step; `primary` moves a Bot to the front and keeps the others.
  function setMain(id, main, options = {}) {
    const saving = rt.save({ required: true, prepare: () => prepareMainChange(id, main, options) })
    const settled = saving.catch(() => {}).finally(() => {
      if (mainRoleWrite === settled) mainRoleWrite = undefined
    })
    mainRoleWrite = settled
    return saving
  }

  function prepareMainChange(id, main, { primary = false, replace }) {
    const bot = liveBot(id)
    if (bot === undefined) throw new Error('Unknown Bot')
    if (main && bot.private === true) throw new Error(`${bot.name} is private, so it cannot be a Main Bot`)
    const others = state.mainBotIds.filter(other => other !== id)
    let next
    if (!main) {
      if (!rt.isMain(id)) return
      next = others
    } else if (replace !== undefined && replace !== id) {
      const at = others.indexOf(replace)
      if (at === -1) throw new Error('Only a Main Bot can be replaced')
      next = others.with(at, id)
    } else if (primary) {
      next = [id, ...others]
    } else {
      next = rt.isMain(id) ? state.mainBotIds : [...others, id]
    }
    const demoted = state.mainBotIds.filter(other => !next.includes(other))
    const apply = team => {
      // The sidebar shows every Main Bot, so a hidden Bot would vanish again once demoted.
      if (main) delete team.bots[id].hidden
      // A held setup greeting says "you are the Main Bot"; it must not go out after demotion.
      for (const other of demoted) {
        if (team.bots[other]?.kickoff?.main) delete team.bots[other].kickoff
      }
      team.mainBotIds = next
      if (next[0] && team.bots[next[0]]) delete team.bots[next[0]].sectionId
    }
    const bots = { ...state.bots }
    for (const changed of new Set([id, next[0], ...demoted])) {
      if (changed && bots[changed]) bots[changed] = { ...bots[changed] }
    }
    const snapshot = { bots, mainBotIds: next }
    apply(snapshot)
    return { snapshot, commit: () => apply(state) }
  }

  async function deleteBot(id) {
    if (pendingBotWrites.size > 0) await Promise.allSettled(pendingBotWrites.values())
    while (mainRoleWrite !== undefined) await mainRoleWrite
    const bot = pendingBotWrites.has(id) ? undefined : liveBot(id)
    if (bot === undefined) throw new Error('Unknown Bot')
    if (rt.isMain(id)) throw new Error('A Main Bot cannot be deleted; remove its Main Bot role first')
    deleting.add(id)
    try {
      const workspaceId = !state.workspaceId && Object.keys(state.bots).every(botId => deleting.has(botId) || pendingBotWrites.has(botId))
        ? await resolveTeamWorkspace()
        : undefined
      sentKickoffs.delete(id)
      clearPresetWarnings(id)
      for (const hook of botDeleteHooks) await hook(id)
      // Atomically stop all coordination works/calls/waits for this Bot and notify upstream
      // BEFORE releasing turns, dropping state, or archiving Sessions.
      await stopCoordWorks({ botId: id, reason: `${bot.name} was deleted from the team before it could finish.`, by: 'roster:deleteBot' })
      rt.forgetBotTasks?.(bot)
      rt.forgetBotPermissions?.(id)
      // Before the Bot and its group Sessions leave the state, which the archive reads.
      const archived = rt.archiveBotMemory(id)
      const current = rt.chatOf(id)
      // Questions and exchange turns are kept per Session, so every part of the chat is cleared.
      const parts = new Set([id, current, ...(bot.segments ?? []).map(segment => segment.sessionId), ...openSessions(bot)])
      // `archiving` stands until the archive's path is known: the memory may already be
      // there, and no region of its own closes it yet.
      const closedArchive = bot.private === true ? {
        id: bot.id,
        name: bot.name,
        ...(bot.workDir === undefined ? {} : { workDir: bot.workDir }),
        sessionIds: [...parts, ...rt.groupSessionsOf(id), ...retiredTaskSessionIds(bot)],
        archiving: true,
      } : undefined
      await rt.releaseBot(id, [...parts, ...rt.groupSessionsOf(id)])
      if (workspaceId !== undefined && !state.workspaceId) state.workspaceId = workspaceId
      if (closedArchive !== undefined) state.privateArchives = [...(state.privateArchives ?? []).filter(entry => entry.id !== id), closedArchive]
      delete state.bots[id]
      rt.forgetBotRequests?.(id)
      rt.dropBotLedgers?.(id)
      const noteCleanups = [rt.deleteSegmentNotes?.([...parts])]
      // The shared capability list is the user's and keeps its items; only a
      // still-unapproved local MCP this Bot alone asked for leaves with it.
      const orphanCleanup = rt.dropOrphanCapabilities?.(bot)
      if (orphanCleanup !== undefined) noteCleanups.push(orphanCleanup)
      for (const part of parts) {
        delete state.questions[part]
        if (state.views !== undefined) delete state.views[part]
        if (state.closedCards !== undefined) delete state.closedCards[part]
        if (state.closedCardSeqs !== undefined) delete state.closedCardSeqs[part]
        delete state.exchangeTurns[part]
        delete state.switching[part]
        rt.forgetSessionChanges?.(part)
        rt.forgetSessionParts?.(part)
        rt.forgetSessionTurn?.(part)
        rt.forgetHeldSteps?.(part)
        rt.forgetSessionModel?.(part)
      }
      const touched = []
      for (const room of Object.values(state.rooms)) {
        if (!room.members.includes(id)) {
          if (room.sessions?.[id] !== undefined || room.segments?.[id] !== undefined) noteCleanups.push(rt.dropGroupSession(room, id))
          continue
        }
        const wasAdmin = room.admin === id
        room.members = room.members.filter(member => member !== id)
        if (room.taskGroup === true && room.members.length === 1) room.admin = room.members[0]
        else if (wasAdmin) {
          room.admin = null
          rt.goalAdminCleared?.(room, 'the admin was deleted')
        }
        pruneMemberSupervisors(room)
        rt.goalMemberRemoved?.(room, id)
        rt.cancelMemberTasks?.(room, id, 'Bot was deleted')
        rt.forgetSessionChanges?.(room.sessions?.[id])
        for (const segment of room.segments?.[id] ?? []) rt.forgetSessionChanges?.(segment.sessionId)
        noteCleanups.push(rt.dropGroupSession(room, id))
        touched.push(room)
      }
      await Promise.allSettled(noteCleanups)
      await rt.forgetBotRoomReports?.(id, touched)
        .catch(error => rt.warn('ds-bot: cleaning group reports for deleted Bot %s failed: %s', bot.name, error))
      await followMemberNames(touched)
      await rt.forgetBotSecrets(id)
      const archivePath = await archived
      if (closedArchive !== undefined) {
        // No path means nothing was moved: a memory that stayed in place is a region already.
        if (archivePath !== undefined) closedArchive.archivePath = archivePath
        delete closedArchive.archiving
      }
      const failed = await saveForDelete()
      for (const room of touched) if (!room.taskWorkspacePending) await rt.selectRoomSession?.(rt.sessionOfRoom(room), room)
      // Same as deleteRoom: stopActivity removes the Session's armed scheduled tasks.
      // Past parts are archived too: a part move can leave tasks on the old Session,
      // which otherwise stays armed and invisible. Already-archived ids are a no-op.
      for (const part of parts) {
        await ctx.workspaceRegistry.archiveSession(part, { stopActivity: true })
          .catch(error => rt.warn('ds-bot: Bot %s not archived: %s', bot.name, error))
      }
      if (failed !== undefined) throw failed
    } finally {
      deleting.delete(id)
    }
  }

  // A deletion whose save fails stays in memory, and the next save writes it, so its
  // Sessions are stopped anyway: left armed, their scheduled tasks would keep running
  // with nothing in the team to show or delete them. Only a host that lost the team
  // to another dsh keeps them, since the other host's copy still has them.
  async function saveForDelete() {
    try {
      await rt.save()
      return undefined
    } catch (error) {
      if (error?.code === 'ELOCKLOST' || rt.readOnly() !== undefined) throw error
      return error
    }
  }

  async function bootstrap() {
    await rt.load()
    void rt.syncModels()
    if (bootstrapping !== null) return bootstrapping
    if (rt.hasExistingTeamData() || state.workspaceId || Object.keys(state.bots).length > 0) return
    // Brand-new installs with no persisted team record the current version silently
    // so first-run onboarding is not interrupted by an upgrade release-notes dialog.
    if (state.lastSeenVersion === undefined) {
      const current = rt.currentReleaseVersion?.()
      if (current) state.lastSeenVersion = current
    }
    if (process.env.DS_BOT_APP === '1') return
    // Only the team's first Main Bot is stored as the DeepSeek whale; other Bots get a
    // look from their id, and a Bot made Main Bot later keeps its own.
    bootstrapping = createBot({ name: defaults.mainName, role: defaults.mainRole, main: true, color: 'deepseek', avatar: { shape: 'whale' }, pickModel: true })
      .finally(() => { bootstrapping = null })
    await bootstrapping
  }

  Object.assign(rt, {
    // Reverse install order (side before BTW) matches the old delete wrappers.
    onBotDelete: hook => { botDeleteHooks.unshift(hook) },
    ensureWorkspace, keepTeamFolder, createSession, createBot, duplicateBot, updateBot, setFlags,
    agentPresetRows, agentPresetFits: presetFits, botPresetOf, presetProblem,
    saveSection, reorderSections, deleteSection,
    roomBusy, autoRoomName, retitleRoom, createRoom, updateRoom, deleteRoom,
    addRoomTodo, setRoomTodoDone, removeRoomTodo, clearDoneRoomTodos,
    setMain, deleteBot, bootstrap, releaseKickoff, greetingOut, holdKickoffAgain, clearSentKickoff, userWrote, userAnswered,
  })
}
