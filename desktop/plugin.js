/**
 * Chat Group By - adds "Group by: Agent / Project / Machine" to the Chats sidebar.
 *
 * Agent shows Hermes' own list, untouched. Project and Machine show this plugin's
 * list in its place, with the machine and the agent as two circles on every chat.
 *
 * The plugin SDK has no area inside the Chats sidebar (hermes-agent#172791), so the
 * controls are inserted next to the built-in sections. Hermes' own elements are never
 * moved or edited, only hidden by a style rule while another grouping is on. When the
 * sidebar cannot be found, the same list is offered as a page in the left rail.
 *
 * A chat's right-click menu and its drag are Hermes' own: they are handed to the same chat's
 * row in the built-in list, which stays mounted while hidden. Dropping a chat on a project
 * picks "Move to project" in that menu. The plugin itself changes no chat or project; it only
 * stores its own view settings: grouping, folds and the order things were dragged into.
 */
import { coarseElapsed, host, ROUTES_AREA, SessionStatusDot, SIDEBAR_NAV_AREA, TITLEBAR_AREAS } from '@hermes/plugin-sdk'
import { useEffect, useRef, useState } from 'react'
import { jsx } from 'react/jsx-runtime'

const ID = 'chat-group-by'
const MODES = [
  ['agent', 'Agent'],
  ['project', 'Project'],
  ['machine', 'Machine']
]
const NO_PROJECT = '~none'
const LOOSE_LABEL = 'Not in a project'
const GROUP_CAP = 8
const PROBE_CAP = 300
const LIST_MS = 30_000
const LIVE_MS = 5_000
const PROJECTS_MS = 25_000
const FALLBACK_MS = 10_000
const NON_CHAT_SOURCES = new Set(['acp', 'cron', 'kanban', 'oneshot', 'subagent', 'tool'])
const LIST_EVENTS = new Set(['error', 'message.complete', 'message.start', 'session.info', 'sessions.changed'])
// No yellow or orange on purpose.
const COLORS = ['#3b6ef5', '#8b5cf6', '#0d9488', '#db2777', '#0891b2', '#16a34a', '#6366f1', '#be185d']

// ---------------------------------------------------------------- pure helpers

export const agentKeyOf = (connectionId, profile) => `${connectionId || 'local'}\n${profile || 'default'}`

export function colorFor(name) {
  let hash = 2166136261

  for (const char of String(name)) {
    hash = Math.imul(hash ^ char.codePointAt(0), 16777619)
  }

  return COLORS[(hash >>> 0) % COLORS.length]
}

export function initials(label) {
  const words = String(label || '?').trim().split(/[\s._-]+/).filter(Boolean)

  return ((words[0]?.[0] ?? '?') + (words[1]?.[0] ?? '')).toUpperCase()
}

/** Conversations only: the same rows the built-in list shows. */
export function isListed(row) {
  return Boolean(row?.id) && !row.archived && !row.hidden && !row.pinned && !NON_CHAT_SOURCES.has(row.source) && Number(row.message_count) > 0
}

export const titleOf = row => String(row.title || row.preview || '').trim() || 'Untitled chat'

const activeAt = row => Number(row.last_active || row.started_at || 0)

/**
 * Groups for one mode, most recently active first; chats without a project go last.
 * A project shared by several agents has one id. The same project name on two
 * machines is one group too: the machine circle tells the chats apart.
 */
export function buildGroups(rows, agents, projects, mode, order = [], chatOrder = {}) {
  const groups = new Map()

  for (const row of [...rows].sort((a, b) => activeAt(b) - activeAt(a))) {
    const agent = agents.get(row.agentKey)
    let key
    let label
    let color = null

    if (mode === 'machine') {
      key = agent?.connectionId ?? 'local'
      label = agent?.machine ?? key
    } else if (row.project_id) {
      const project = projects.get(row.project_id)
      label = project?.name ?? 'Unnamed project'
      key = project ? `name:${label.toLowerCase()}` : `id:${row.project_id}`
      color = project?.color ?? null
    } else {
      key = NO_PROJECT
      label = LOOSE_LABEL
    }

    const icon = projects.get(row.project_id)?.icon ?? null
    const group = groups.get(key) ?? { color, icon, key, label, rows: [] }
    group.rows.push(row)
    groups.set(key, group)
  }

  // Projects without chats yet: a new one must show up, and take a dropped chat.
  if (mode === 'project') {
    for (const [id, project] of projects) {
      const key = `name:${project.name.toLowerCase()}`

      if (!project.archived && !groups.has(key)) {
        groups.set(key, { color: project.color ?? null, icon: project.icon ?? null, key, label: project.name, projectId: id, rows: [] })
      }
    }
  }

  // Always there, so a chat can be dropped on it to leave its project.
  if (mode === 'project' && rows.length && !groups.has(NO_PROJECT)) {
    groups.set(NO_PROJECT, { color: null, key: NO_PROJECT, label: LOOSE_LABEL, rows: [] })
  }

  for (const group of groups.values()) {
    group.rows = arrange(group.rows, chatOrder[`${mode}:${group.key}`])
  }

  // The user's own order first, then anything new by activity, then chats without a project.
  const rank = group => {
    const index = order.indexOf(group.key)

    return group.key === NO_PROJECT ? Infinity : index < 0 ? order.length : index
  }

  return [...groups.values()].map((group, i) => ({ group, i, rank: rank(group) })).sort((a, b) => (a.rank === b.rank ? a.i - b.i : a.rank - b.rank)).map(item => item.group)
}

/** What a card says under its name: how many chats, and whose. */
export function subtitleOf(group, agents) {
  const names = [...new Set(group.rows.map(row => agents.get(row.agentKey)?.label).filter(Boolean))]

  return [`${group.rows.length} ${group.rows.length === 1 ? 'chat' : 'chats'}`, names.join(', ')].filter(Boolean).join(' · ')
}

// Loudest first, as the built-in list ranks them.
const MARK_RANK = ['needs-input', 'working', 'stalled', 'delegating', 'background', 'unread']
const RUNNING = new Set(['background', 'delegating', 'stalled', 'working'])
const MESSAGING = new Set(['discord', 'email', 'imessage', 'matrix', 'signal', 'slack', 'sms', 'teams', 'telegram', 'whatsapp'])

/** Which state Hermes' own status dot is showing, from how it is painted. */
export function stateFromDot(className) {
  const has = name => className.split(/\s+/).includes(name)

  return has('bg-ds-warning')
    ? 'needs-input'
    : has('border-dashed')
      ? 'delegating'
      : has('bg-(--ui-accent)')
        ? 'working'
        : has('border-(--ui-accent)')
          ? 'stalled'
          : has('border-(--ui-text-tertiary)')
            ? 'background'
            : has('bg-(--ui-success)')
              ? 'unread'
              : 'idle'
}

/** One state for a chat: what the app shows, then what the gateway says, then the stored unread flag. */
export function resolveMark(native, probe, gateway, current) {
  const shown = [native, probe].find(state => MARK_RANK.includes(state))

  if (shown) {
    return shown
  }

  if (gateway === 'waiting' || gateway === 'working') {
    return gateway === 'waiting' ? 'needs-input' : 'working'
  }

  return gateway === 'unread' && !native && !current ? 'unread' : 'idle'
}

export const loudest = states => MARK_RANK.find(state => states.includes(state)) ?? 'idle'

export const chatKey = row => `${row.agentKey}\n${row.id}`

/** Chats in the order they were dragged into. A chat that is not in it yet is new here: on top. */
export function arrange(rows, saved) {
  if (!saved?.length) {
    return rows
  }

  const rank = new Map(saved.map((key, i) => [key, i]))
  const known = rows.filter(row => rank.has(chatKey(row)))

  return [...rows.filter(row => !rank.has(chatKey(row))), ...known.sort((a, b) => rank.get(chatKey(a)) - rank.get(chatKey(b)))]
}

/** The saved order after `key` is dropped before or after `target`; keys not on screen are kept. */
export function moveKey(visible, saved, key, target, after) {
  const next = visible.filter(item => item !== key && item !== NO_PROJECT)
  const index = next.indexOf(target)
  next.splice(index < 0 ? next.length : index + (after ? 1 : 0), 0, key)

  return [...next, ...saved.filter(item => !next.includes(item))]
}

/**
 * The agent a built-in card belongs to, or null when that is not certain: menus opened from
 * a card can delete things. A chat in the card names its agent exactly; otherwise the longest
 * matching name wins ("Claude 2" is not "Claude"), and two agents with one name match neither.
 */
export function ownerOf(name, machine, sessionKey, agents) {
  try {
    const [connectionId, profile] = JSON.parse(sessionKey ?? 'null') ?? []
    const owner = profile && [...agents].find(agent => agent.connectionId === (connectionId || 'local') && [agent.profile, agent.targetProfile].includes(profile))

    if (owner) {
      return owner
    }
  } catch {
    // Fall through to the label.
  }

  const matches = [...agents]
    .filter(agent => (machine ? agent.machine === machine : agent.local) && (name === agent.label || name.startsWith(`${agent.label} `)))
    .sort((a, b) => b.label.length - a.label.length)

  return matches.length && matches[0].label !== matches[1]?.label ? matches[0] : null
}

/** Whether a built-in row's `data-session-key` names this chat of this agent. */
export function isSameChat(sessionKey, row, agent) {
  try {
    const [connectionId, profile, id] = JSON.parse(sessionKey)

    return id === row.id && (connectionId || 'local') === agent.connectionId && [agent.profile, agent.targetProfile].includes(profile)
  } catch {
    return false
  }
}

/** Adds one agent's live chats to `live`: agent + stored chat id -> 'waiting' | 'working'. */
export function parseLive(result, agentKey, live = new Map()) {
  for (const item of Array.isArray(result?.sessions) ? result.sessions : []) {
    const id = item?.session_key || item?.id

    if (id && item.status === 'waiting') {
      live.set(`${agentKey}\n${id}`, 'waiting')
    } else if (id && (item.status === 'working' || item.status === 'starting')) {
      live.set(`${agentKey}\n${id}`, 'working')
    }
  }

  return live
}

export function liveOf(row, live) {
  for (const id of [row.id, row._lineage_root_id, ...(Array.isArray(row._lineage_ids) ? row._lineage_ids : [])]) {
    const state = id && live.get(`${row.agentKey}\n${id}`)

    if (state) {
      return state
    }
  }

  return row.unread ? 'unread' : 'idle'
}

// ---------------------------------------------------------------- data

/** The name Hermes shows for an agent: its own title, else its display name. */
export const nameOf = profile => profile?.ui_meta?.['hermes-bots']?.title || profile?.display_name || ''

/** The roster can leave the title out; the open gateway's profile list has it. */
export async function loadNames(api, agents, connection) {
  const result = await api.request('profiles.list', {})

  for (const profile of result?.profiles ?? []) {
    for (const agent of agents.values()) {
      if (agent.connectionId === connection && agent.targetProfile === profile.name && nameOf(profile)) {
        agent.label = nameOf(profile)
      }
    }
  }
}

export async function loadChats(api) {
  const roster = await api.agents()
  const list = Array.isArray(roster) ? roster : (roster?.agents ?? [])
  const routes = await Promise.resolve(api.profileRoutes?.() ?? []).catch(() => [])
  const agents = new Map()
  const failed = []

  const pages = await Promise.all(
    list.map(async item => {
      const connectionId = item.connectionId || 'local'
      const local = connectionId === 'local' || item.connectionKind === 'local'
      const targetProfile = item.targetProfile || item.profile
      const key = agentKeyOf(connectionId, item.profile)
      const route = (routes || []).find(r => r.connectionId === connectionId && r.profile === item.profile) ?? {
        connectionId,
        mode: local ? 'local' : 'remote',
        profile: item.profile,
        targetProfile
      }

      agents.set(key, {
        connectionId,
        key,
        kind: item.connectionKind || (local ? 'local' : 'unknown'),
        label: nameOf(item.profileMetadata) || item.handle || item.profile,
        local,
        machine: item.connectionLabel || (local ? 'This device' : connectionId),
        profile: item.profile,
        route,
        targetProfile
      })

      try {
        const page = await api.listPersistedSessions(route, { limit: 500, profile: targetProfile })

        return (page?.sessions ?? []).filter(isListed).map(row => ({ ...row, agentKey: key }))
      } catch {
        failed.push(key)

        return []
      }
    })
  )

  const seen = new Set()
  const rows = pages.flat().filter(row => {
    const id = `${row.agentKey}\n${row.id}`

    return !seen.has(id) && Boolean(seen.add(id))
  })

  return { agents, failed, rows }
}

/**
 * Live status for every agent on the open gateway, which answers for one agent at a
 * time. It uses the window's own socket, so no agent or machine is started by asking.
 */
export async function loadLive(api, agents, connection) {
  const live = new Map()
  const asked = [...agents.values()].filter(agent => agent.connectionId === connection)
  const results = await Promise.allSettled(asked.map(agent => api.request('session.active_list', { profile: agent.targetProfile })))
  results.forEach((result, i) => result.status === 'fulfilled' && parseLive(result.value, asked[i].key, live))

  if (asked.length && results.every(result => result.status === 'rejected')) {
    throw results[0].reason
  }

  return live
}

/** Project names. Agents on SSH or cloud machines are skipped: asking could start them. */
export async function loadProjects(api, agents, activeConnection) {
  const projects = new Map()
  // One agent's answer covers its machine: the list names every agent a project is shared with.
  const answered = new Set()

  for (const agent of agents.values()) {
    try {
      const params = { profile: agent.targetProfile }
      const result =
        agent.connectionId === activeConnection
          ? await api.request('projects.list', params)
          : agent.kind === 'remote'
            ? await api.requestProfile(agent.route, 'projects.list', params, 8000)
            : null

      if (!Array.isArray(result?.projects)) {
        continue
      }

      answered.add(agent.connectionId)

      for (const project of result.projects) {
        if (project?.id) {
          const shared = [...agents.values()].filter(other => other.connectionId === agent.connectionId && project.agents?.includes(other.targetProfile))
          projects.set(project.id, {
            id: project.id,
            agentKeys: [...new Set([...(projects.get(project.id)?.agentKeys ?? []), ...(shared.length ? shared.map(other => other.key) : [agent.key])])],
            archived: Boolean(project.archived),
            color: project.color || null,
            connectionId: agent.connectionId,
            icon: project.icon || null,
            name: project.name || project.slug || project.id
          })
        }
      }
    } catch {
      // A missing name only costs the label.
    }
  }

  return { answered, projects }
}

// ---------------------------------------------------------------- DOM

const CSS = `
.portal-sidebar-sections[data-cgb-on] > [data-slot='agent-section'] { display: none !important; }
.cgb-bar { display: flex; flex-shrink: 0; flex-wrap: wrap; align-items: center; gap: 0.25rem 0.5rem; padding: 0.5rem 0.25rem 0 var(--portal-sidebar-bleed, 0.625rem); }
.cgb-bar-label { flex-shrink: 0; color: var(--portal-sidebar-label, var(--ui-text-tertiary)); font-size: var(--portal-sidebar-caption, 0.75rem); white-space: nowrap; }
.cgb-seg { display: flex; flex: 1 0 auto; max-width: 100%; gap: 2px; padding: 2px; border-radius: var(--portal-radius-control, 6px); background: var(--portal-sidebar-action, rgb(127 127 127 / 0.12)); }
.cgb-seg button { flex: 1 1 auto; min-width: 0; min-height: 1.5rem; padding: 0 0.375rem; overflow: hidden; border: 0; border-radius: calc(var(--portal-radius-control, 6px) - 1px); background: transparent; color: var(--ui-text-secondary); font: inherit; font-size: var(--portal-sidebar-caption, 0.75rem); text-overflow: ellipsis; cursor: pointer; }
.cgb-seg button:hover { color: var(--ui-text-primary); }
.cgb-seg button[aria-pressed='true'] { background: var(--portal-sidebar-press, rgb(127 127 127 / 0.28)); color: var(--ui-text-primary); font-weight: 600; }
.cgb-list { flex: 1 1 0; min-height: 0; overflow-y: auto; padding-bottom: 1.25rem; scrollbar-width: none; }
.cgb-list::-webkit-scrollbar { display: none; }
.cgb-page { display: flex; height: 100%; flex-direction: column; gap: 0.5rem; max-width: 44rem; margin-inline: auto; padding: 1.5rem; }
.cgb-group + .cgb-group { margin-top: var(--portal-sidebar-chats-pad, 0.5rem); }
.portal-sidebar .cgb-list { margin: 0.125rem calc(-1 * var(--portal-sidebar-machine-pad, 0px)) 0; padding: var(--portal-sidebar-machine-pad, 0px); border-radius: var(--portal-sidebar-machine-radius, 8px); background: var(--portal-sidebar-machine-fill, transparent); }
.cgb-head, .cgb-row, .cgb-more { display: flex; width: 100%; min-width: 0; align-items: center; border: 0; border-radius: var(--portal-sidebar-row-radius, 6px); background: transparent; font: inherit; text-align: start; cursor: pointer; }
.cgb-head { min-height: var(--portal-sidebar-chat-row, 2.125rem); gap: 0.5rem; padding-inline: var(--portal-sidebar-bleed, 0.625rem); color: var(--ui-text-primary); font-size: var(--portal-type-ui-size, 0.8125rem); font-weight: var(--portal-weight-semibold, 600); }
.cgb-head .codicon { flex-shrink: 0; font-size: 0.875rem; }
.cgb-head-name, .cgb-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cgb-count { flex-shrink: 0; color: var(--portal-sidebar-meta, var(--ui-text-tertiary)); font-size: var(--portal-sidebar-caption, 0.75rem); font-weight: 400; font-variant-numeric: tabular-nums; }
.cgb-head .cgb-caret { color: var(--portal-sidebar-meta, var(--ui-text-tertiary)); font-size: 0.75rem; transition: transform 120ms; }
.cgb-head[aria-expanded='true'] .cgb-caret { transform: rotate(90deg); }
.cgb-row { min-height: var(--portal-sidebar-chat-row, 2.125rem); gap: 0.5rem; padding-inline: 0.875rem 0.5rem; color: var(--portal-sidebar-chat-ink, var(--ui-text-secondary)); font-size: var(--portal-type-ui-size, 0.8125rem); }
.cgb-head:not([data-slot]):hover, .cgb-row:hover, .cgb-more:hover { background: var(--portal-sidebar-hover, rgb(127 127 127 / 0.12)); color: var(--ui-text-primary); }
.cgb-row[aria-current='page'] { background: var(--portal-sidebar-row-selected, rgb(127 127 127 / 0.2)); box-shadow: var(--portal-sidebar-row-selected-shadow, none); color: var(--portal-sidebar-row-selected-ink, var(--ui-text-primary)); }
.cgb-row[data-state='unread'] .cgb-title, .cgb-row[aria-current='page'] .cgb-title { font-weight: 600; }
.cgb-head:focus-visible, .cgb-row:focus-visible, .cgb-more:focus-visible, .cgb-seg button:focus-visible { outline: 2px solid var(--portal-focus-ring-color, #6366f1); outline-offset: -2px; }
.cgb-dot { display: inline-flex; flex-shrink: 0; align-items: center; justify-content: center; width: 0.6875rem; height: 0.6875rem; }
.cgb-attention { background: #ec4899; }
.cgb-source { flex-shrink: 0; font-size: 0.75rem; color: var(--portal-sidebar-meta, var(--ui-text-tertiary)); }
.cgb-circles { display: flex; flex-shrink: 0; gap: 0.1875rem; }
.cgb-circle { position: relative; display: inline-flex; flex-shrink: 0; align-items: center; justify-content: center; width: 1.125rem; height: 1.125rem; overflow: hidden; border-radius: 50%; color: #fff; font-size: 0.5rem; font-weight: 700; line-height: 1; }
.cgb-circle .codicon { font-size: 0.6875rem; }
.cgb-circle > .cgb-avatar { position: absolute !important; inset: 0 !important; width: 100% !important; height: 100% !important; min-width: 0 !important; margin: 0 !important; border-radius: 50% !important; }
.cgb-meta { flex-shrink: 0; min-width: 1.5rem; color: var(--portal-sidebar-meta, var(--ui-text-tertiary)); font-size: var(--portal-sidebar-caption, 0.75rem); font-variant-numeric: tabular-nums; text-align: end; }
.cgb-row[data-state='needs-input'] .cgb-meta { color: #ec4899; }
.cgb-section[hidden], .cgb-action[hidden] { display: none !important; }
.cgb-section { display: flex; flex-shrink: 0; align-items: center; justify-content: space-between; margin-top: 0.375rem; padding-block: 0.375rem 0.25rem; }
.cgb-section-title { color: var(--portal-sidebar-label, var(--ui-text-tertiary)); }
.cgb-headwrap { position: relative; }
.cgb-actions { position: absolute; inset-block: 0; inset-inline-end: 2rem; display: flex; align-items: center; gap: 0.125rem; }
.cgb-action { display: inline-flex; flex-shrink: 0; align-items: center; justify-content: center; width: 1.5rem; height: 1.5rem; padding: 0; border: 0; border-radius: var(--portal-radius-control, 6px); background: transparent; color: var(--ui-text-secondary); cursor: pointer; }
.cgb-item { position: relative; }
.cgb-row-action { position: absolute; inset-inline-end: 0.375rem; top: 50%; width: 1.75rem; height: 1.75rem; color: var(--ui-text-tertiary); opacity: 0; transform: translateY(-50%); }
.cgb-row-action, .cgb-meta { transition: opacity var(--portal-motion-fast, 120ms) var(--portal-ease, ease); }
.cgb-item:is(:hover, :has(:focus-visible), [data-menu-open]) > .cgb-row-action { opacity: 1; }
.cgb-item:is(:hover, :has(:focus-visible), [data-menu-open]) .cgb-meta { opacity: 0; }
html[data-cgb-dragging] .cgb-row-action { opacity: 0 !important; }
.cgb-action:hover { background: var(--portal-sidebar-press, rgb(127 127 127 / 0.2)); color: var(--ui-text-primary); }
.cgb-action .codicon { font-size: 0.875rem; }
.cgb-action:focus-visible, .cgb-menu-item:focus-visible, .cgb-rename:focus-visible { outline: 2px solid var(--portal-focus-ring-color, #6366f1); outline-offset: -2px; }
.cgb-head[data-slot] .cgb-text { margin-inline-end: 3rem; }
.cgb-name-line { display: flex; min-width: 0; align-items: center; gap: 0.375rem; }
.cgb-name-line .cgb-head-name { flex: 0 1 auto; }
.cgb-rename { position: absolute; inset-block: 0.75rem; inset-inline: 3.25rem 0.5rem; z-index: 2; min-width: 0; padding: 0 0.5rem; border: 1px solid var(--ui-stroke-secondary, rgb(127 127 127 / 0.4)); border-radius: var(--portal-radius-control, 6px); background: var(--portal-surface-elevated, var(--background)); color: var(--ui-text-primary); font: inherit; font-size: var(--portal-type-ui-size, 0.8125rem); }
.cgb-menu { position: fixed; z-index: 1000; min-width: 12rem; max-width: 20rem; max-height: 60vh; overflow-y: auto; padding: 0.25rem; border: 1px solid var(--portal-stroke-floating, rgb(127 127 127 / 0.3)); border-radius: 8px; background: var(--portal-surface-elevated, var(--popover)); box-shadow: var(--portal-shadow-floating, 0 8px 24px rgb(0 0 0 / 0.3)); }
.cgb-menu-title { padding: 0.375rem 0.5rem; color: var(--ui-text-tertiary); font-size: 0.75rem; }
.cgb-menu-item { display: flex; width: 100%; min-height: 2rem; align-items: center; gap: 0.5rem; padding: 0 0.5rem; border: 0; border-radius: 6px; background: transparent; color: var(--ui-text-primary); font: inherit; font-size: 0.8125rem; text-align: start; cursor: pointer; }
.cgb-menu-item:hover, .cgb-menu-item:focus { background: var(--portal-sidebar-hover, rgb(127 127 127 / 0.14)); }
.cgb-more { min-height: 1.75rem; padding-inline: 1.8125rem 0.5rem; color: var(--portal-sidebar-meta, var(--ui-text-tertiary)); font-size: var(--portal-sidebar-caption, 0.75rem); }
.cgb-more { gap: 0.375rem; }
.cgb-more.cgb-reset { width: fit-content; min-height: 1.5rem; margin-block-start: 0.375rem; margin-inline-start: auto; padding-inline: 0.5rem; font-size: 0.6875rem; }
.cgb-group { position: relative; border-radius: var(--portal-sidebar-row-radius, 6px); }
.cgb-group[data-cgb-drop] { outline: 2px solid var(--portal-text-brand, #818cf8); outline-offset: -2px; background: var(--portal-sidebar-hover, rgb(127 127 127 / 0.12)); }
.cgb-group[data-cgb-insert]::after { content: ''; position: absolute; z-index: 1; inset-inline: 0.5rem; height: 2px; border-radius: 1px; background: var(--portal-text-brand, #818cf8); pointer-events: none; }
.cgb-group[data-cgb-insert='before']::after { top: -2px; }
.cgb-group[data-cgb-insert='after']::after { bottom: -2px; }
.cgb-head[data-slot] { min-height: 3.25rem; margin-bottom: 0.25rem; cursor: pointer; }
.portal-sidebar .cgb-head[data-slot] { gap: var(--portal-sidebar-agent-gap, 0.625rem); padding-inline-end: var(--portal-sidebar-agent-pad-end, 0.75rem) !important; }
.cgb-page .cgb-head[data-slot] { gap: 0.625rem; padding: 0.5rem 0.75rem; border-radius: 8px; outline: 1px solid var(--ui-stroke-secondary, rgb(127 127 127 / 0.25)); outline-offset: -1px; background: rgb(127 127 127 / 0.08); }
.cgb-tile { display: inline-flex; flex-shrink: 0; align-items: center; justify-content: center; width: var(--portal-sidebar-agent-avatar, 2rem); height: var(--portal-sidebar-agent-avatar, 2rem); border-radius: var(--portal-sidebar-agent-avatar-radius, 50%); background: var(--portal-sidebar-press, rgb(127 127 127 / 0.2)); color: var(--ui-text-primary); }
.cgb-head .cgb-tile .codicon { font-size: 1rem; }
.cgb-text { display: flex; flex: 1; min-width: 0; flex-direction: column; line-height: 1.2; }
.cgb-text .cgb-head-name { flex: none; }
.cgb-subtitle { overflow: hidden; color: var(--portal-sidebar-meta, var(--ui-text-tertiary)); font-size: var(--portal-sidebar-caption, 0.75rem); font-weight: 400; text-overflow: ellipsis; white-space: nowrap; }
.cgb-row { position: relative; }
.cgb-row[data-cgb-insert]::after { content: ''; position: absolute; z-index: 1; inset-inline: 0.5rem; height: 2px; border-radius: 1px; background: var(--portal-text-brand, #818cf8); pointer-events: none; }
.cgb-row[data-cgb-insert='before']::after { top: -1px; }
.cgb-row[data-cgb-insert='after']::after { bottom: -1px; }
.cgb-group[data-cgb-loose] { margin-top: 0.75rem; }
.cgb-group[data-cgb-loose] > .cgb-head { min-height: 1.75rem; color: var(--portal-sidebar-label, var(--ui-text-tertiary)); font-size: var(--portal-sidebar-caption, 0.75rem); font-weight: 400; }
.cgb-group[data-cgb-loose] > .cgb-note { padding-top: 0.25rem; }
.cgb-lifted { opacity: 0.45; }
html[data-cgb-dragging] body { cursor: grabbing !important; user-select: none !important; }
html[data-cgb-silent] [role='menu'], html[data-cgb-silent] [role='menu'] * { opacity: 0 !important; pointer-events: none !important; }
.cgb-note { margin: 0; padding: 0.75rem var(--portal-sidebar-bleed, 0.625rem); color: var(--portal-sidebar-meta, var(--ui-text-tertiary)); font-size: var(--portal-sidebar-caption, 0.75rem); }
`

function el(tag, className, text) {
  const node = document.createElement(tag)

  if (className) {
    node.className = className
  }

  if (text !== undefined) {
    node.textContent = text
  }

  if (tag === 'button') {
    node.type = 'button'
  }

  return node
}

function icon(name, className = '') {
  name = /^[\w-]+$/.test(name) ? name : 'folder'
  const node = el('span', `codicon codicon-${name} ${className}`.trim())
  node.setAttribute('aria-hidden', 'true')

  return node
}

function ageOf(row) {
  const { unit, value } = coarseElapsed(Date.now() - activeAt(row) * 1000)

  return unit === 'second' ? 'now' : `${value}${unit[0]}`
}

/** Copy an avatar exactly as drawn; a canvas needs its pixels copied by hand. */
function copyAvatar(source) {
  const copy = source.cloneNode(true)
  const from = [...(source.matches('canvas') ? [source] : []), ...source.querySelectorAll('canvas')]
  const to = [...(copy.matches('canvas') ? [copy] : []), ...copy.querySelectorAll('canvas')]

  from.forEach((canvas, i) => {
    try {
      to[i].getContext('2d')?.drawImage(canvas, 0, 0)
    } catch {
      // The coloured initial behind it still shows.
    }
  })
  copy.removeAttribute('id')
  copy.classList.add('cgb-avatar')
  copy.setAttribute('aria-hidden', 'true')

  return copy
}

function createApp(ctx) {
  const mode0 = ctx.storage.get('mode', 'project')
  const app = {
    agents: new Map(),
    avatars: new Map(),
    collapsed: new Set(ctx.storage.get('collapsed', [])),
    error: false,
    expanded: new Set(),
    failed: [],
    live: new Map(),
    liveError: '',
    loaded: false,
    mode: MODES.some(([id]) => id === mode0) ? mode0 : 'project',
    chatOrder: ctx.storage.get('chatOrder', {}),
    // Hermes' own state for each chat, and the badges copied from its rows.
    marks: new Map(),
    badges: new Map(),
    natives: new Map(),
    menuChat: null,
    menuGroup: null,
    order: { machine: [], project: [], ...ctx.storage.get('order', {}) },
    projects: new Map(),
    projectsAt: 0,
    rows: [],
    views: new Set()
  }
  let avatarVersion = 0
  // The fallback page has no Agent view of its own: there, Agent means Project.
  const grouping = () => (app.mode === 'agent' ? 'project' : app.mode)
  let loading = null
  let again = false

  const activeConnection = () => host.state.connectionId?.get?.() || 'local'

  const cardOwner = (card, machine) =>
    ownerOf(card.getAttribute('aria-label') || '', machine, card.querySelector('[data-session-key]')?.dataset.sessionKey, app.agents.values())

  /** What an avatar looks like now, so it is copied only when that changes. */
  function lookOf(avatar) {
    const pixels = [...(avatar.matches('canvas') ? [avatar] : []), ...avatar.querySelectorAll('canvas')].map(canvas => {
      try {
        return canvas.toDataURL()
      } catch {
        return ''
      }
    })

    return avatar.outerHTML + pixels.join()
  }

  /** Learn each agent's picture from the built-in cards, which stay mounted while hidden. */
  function learnAvatars() {
    for (const machine of document.querySelectorAll(".portal-sidebar [data-slot='gateway-group']")) {
      const machineLabel = machine.querySelector("[data-slot='gateway-heading']")?.getAttribute('aria-label') || ''

      for (const card of machine.querySelectorAll("[data-slot='agent-group']")) {
        const avatar = card.querySelector("[data-slot='agent-heading'] .portal-agent-avatar")
        const owner = avatar && cardOwner(card, machineLabel)

        if (!owner) {
          continue
        }

        const look = lookOf(avatar)

        if (app.avatars.get(owner.key)?.look !== look) {
          app.avatars.set(owner.key, { look, node: copyAvatar(avatar), version: (avatarVersion += 1) })
        }
      }
    }
  }

  function circles(agent) {
    const wrap = el('span', 'cgb-circles')
    const machine = el('span', 'cgb-circle')
    machine.style.background = colorFor(agent?.connectionId ?? 'local')
    machine.title = `Machine: ${agent?.machine ?? 'Unknown'}`
    machine.append(agent?.local ? icon('device-desktop') : document.createTextNode(initials(agent?.machine)))

    const who = el('span', 'cgb-circle', initials(agent?.label))
    who.style.background = colorFor(agent?.key ?? '')
    who.title = `Agent: ${agent?.label ?? 'Unknown'}`

    const avatar = app.avatars.get(agent?.key)

    if (avatar) {
      who.append(copyAvatar(avatar.node))
    }

    wrap.append(machine, who)

    return wrap
  }

  function open(row, agent, event) {
    host
      .openSession(row.id, {
        intent: event.metaKey || event.ctrlKey ? 'tab' : 'in-place',
        profile: agent?.targetProfile ?? row.profile,
        ...(agent?.route ? { route: agent.route } : {})
      })
      .catch(error => host.notifyError(error, 'Could not open the chat'))
  }

  // ---- handing over to the built-in row

  const wait = ms => new Promise(resolve => ctx.setTimeout(resolve, ms))
  const nativeSection = () => document.querySelector(".portal-sidebar [data-slot='agent-section']")
  // Folds of the built-in list that were opened to reach a chat, closed again on return to it.
  const unfolded = new Set()
  let dragging = false

  function nativeRow(row, agent) {
    const item = [...(nativeSection()?.querySelectorAll('[data-session-key]') ?? [])].find(node => isSameChat(node.dataset.sessionKey, row, agent))

    return item?.querySelector('.portal-session-row') ?? null
  }

  /** A machine's built-in group. Two machines with one name cannot be told apart, so neither is used. */
  function nativeMachine(label) {
    const found = [...(nativeSection()?.querySelectorAll("[data-slot='gateway-group']") ?? [])].filter(
      node => node.querySelector("[data-slot='gateway-heading']")?.getAttribute('aria-label') === label
    )

    return found.length === 1 ? found[0] : null
  }

  /** An agent's built-in card, and the fold that still hides its content. */
  function nativeCard(agent) {
    const machine = nativeMachine(agent.machine)

    if (machine?.dataset.open === 'false') {
      return { fold: machine.querySelector('.portal-machine-row') }
    }

    // Without machine headings the whole section is one machine.
    const area = machine ?? (nativeSection()?.querySelector("[data-slot='gateway-group']") ? null : nativeSection())
    const card = [...(area?.querySelectorAll("[data-slot='agent-group']") ?? [])].find(node => cardOwner(node, machine ? agent.machine : '')?.key === agent.key)

    return { card, fold: card?.querySelector(".portal-agent-collapse[aria-expanded='false']") ?? null }
  }

  const nativeProjects = (card, name) =>
    [...(card?.querySelectorAll('.portal-project-row') ?? [])].filter(node => node.querySelector('.portal-project-name')?.textContent === name)
  const nativeProject = (card, name) => nativeProjects(card, name)[0]

  function unfold(fold) {
    // Hermes replaces these nodes over time; do not keep the old ones alive.
    for (const old of unfolded) {
      if (!old.isConnected) {
        unfolded.delete(old)
      }
    }

    if (fold.getAttribute('aria-expanded') === 'false') {
      unfolded.add(fold)
    }

    fold.click()
  }

  /** The next fold between the built-in list and this chat, or null when none is left. */
  function nextFold(row, agent) {
    const { card, fold } = nativeCard(agent)

    if (!card || fold) {
      return fold ?? null
    }

    const name = app.projects.get(row.project_id)?.name
    const project = name && nativeProject(card, name)

    if (project) {
      return project.getAttribute('aria-expanded') === 'false'
        ? project
        : project.closest("[data-slot='portal-project-group']")?.querySelector("[data-slot='portal-project-load-older']:not(:disabled), .portal-session-more:not(.portal-session-less):not(:disabled)")
    }

    return card.querySelector('.portal-session-more-row .portal-session-more:not(.portal-session-less):not(:disabled)')
  }

  async function reveal(row, agent) {
    for (let step = 0; agent && step < 14; step += 1) {
      const found = nativeRow(row, agent)

      if (found) {
        return found
      }

      const fold = nextFold(row, agent)

      if (fold) {
        unfold(fold)
      }

      await wait(150)
    }

    return null
  }

  function restoreFolds() {
    for (const fold of [...unfolded].reverse()) {
      if (fold.isConnected && fold.getAttribute('aria-expanded') === 'true') {
        fold.click()
      }
    }

    unfolded.clear()
  }

  const notReachable = () =>
    host.notify({ kind: 'info', message: 'Hermes has not loaded this chat in its own list. Clear any sidebar filter, or switch Group by to Agent and find it there.' })

  async function openMenu(row, agent, x, y) {
    const target = await reveal(row, agent)

    if (!target) {
      notReachable()

      return false
    }

    rightClick(target, x, y)

    return true
  }

  /** Open a chat's menu, and keep its button showing until the menu closes. */
  async function openRowMenu(row, agent, x, y) {
    if (!(await openMenu(row, agent, x, y))) {
      return
    }

    app.menuChat = chatKey(row)
    render()
    await wait(300)

    while (document.querySelector("[role='menu'][data-state='open']")) {
      await wait(200)
    }

    if (app.menuChat === chatKey(row)) {
      app.menuChat = null
      render()
    }
  }

  function rightClick(target, x, y) {
    target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, button: 2, cancelable: true, clientX: x, clientY: y, view: window }))
  }

  /** While a menu is worked invisibly, keep the user's own clicks and keys out of it. */
  const blockKeys = event => {
    if (event.isTrusted) {
      event.preventDefault()
      event.stopImmediatePropagation()
    }
  }

  function setSilent(on) {
    document.documentElement.toggleAttribute('data-cgb-silent', on)
    window[on ? 'addEventListener' : 'removeEventListener']('keydown', blockKeys, true)
  }

  // ---- card buttons: new chat, menu, new project

  const failed = what => host.notify({ kind: 'info', message: `${what} Switch Group by to Agent and do it from the agent's own card.` })

  /** Look again soon: these actions finish in Hermes' own dialogs. */
  function followUp() {
    for (const ms of [1_500, 5_000, 12_000]) {
      ctx.setTimeout(() => {
        app.projectsAt = 0
        void refresh()
      }, ms)
    }
  }

  async function revealProject(agent, name) {
    for (let step = 0; agent && step < 10; step += 1) {
      const { card, fold } = nativeCard(agent)

      if (fold) {
        unfold(fold)
      }

      // Two projects with one name under one agent look the same here. Its menu can delete, so do not guess.
      if (!fold && nativeProjects(card, name).length > 1) {
        return null
      }

      const item = !fold && nativeProject(card, name)?.closest("[data-slot='portal-project-item']")

      if (item) {
        return item
      }

      await wait(150)
    }

    return null
  }

  let closePicker = null
  // Undoes the borrowed position of a machine heading.
  let placed = null

  /** Ask which agent, only when there is a choice. */
  function pickAgent(anchor, title, agents, run) {
    closePicker?.()

    if (agents.length < 2) {
      if (agents[0]) {
        run(agents[0])
      }

      return
    }

    const menu = el('div', 'cgb-menu')
    menu.setAttribute('role', 'listbox')
    menu.setAttribute('aria-label', title)
    menu.append(el('div', 'cgb-menu-title', title))
    const several = new Set(agents.map(agent => agent.connectionId)).size > 1

    for (const agent of agents) {
      const item = el('button', 'cgb-menu-item')
      item.setAttribute('role', 'option')
      item.append(circles(agent), el('span', 'cgb-title', several ? `${agent.label} · ${agent.machine}` : agent.label))
      item.addEventListener('click', () => {
        close()
        run(agent)
      })
      menu.append(item)
    }

    const box = anchor.getBoundingClientRect()
    document.body.append(menu)
    menu.style.left = `${Math.max(8, Math.min(box.left, window.innerWidth - menu.offsetWidth - 8))}px`
    menu.style.top = `${Math.max(8, Math.min(box.bottom + 4, window.innerHeight - menu.offsetHeight - 8))}px`
    const items = [...menu.querySelectorAll('button')]
    items[0].focus()

    const outside = event => !menu.contains(event.target) && close()
    const keys = event => {
      const step = { ArrowDown: 1, ArrowUp: -1 }[event.key]

      if (step) {
        event.preventDefault()
        items[(items.indexOf(document.activeElement) + step + items.length) % items.length].focus()
      } else if (event.key === 'Escape' || event.key === 'Tab') {
        event.preventDefault()
        event.stopPropagation()
        close()
      }
    }

    function close() {
      menu.remove()
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('keydown', keys, true)
      closePicker = null
    }

    closePicker = close
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('keydown', keys, true)
  }

  /** The projects behind a card. The same name can be a separate project for each agent. */
  const projectsOf = group => [...app.projects.values()].filter(project => !project.archived && `name:${project.name.toLowerCase()}` === group.key)

  /** This agent's project behind a card, or null when there are two: names are all a card has to go by. */
  function projectFor(group, agent) {
    const found = projectsOf(group).filter(project => project.agentKeys.includes(agent.key))

    return found.length === 1 ? found[0] : null
  }

  function newChat(anchor, group) {
    if (grouping() === 'machine') {
      pickAgent(anchor, 'New chat with', [...app.agents.values()].filter(agent => agent.connectionId === group.key), agent =>
        Promise.resolve(host.newChat(agent.route)).catch(error => host.notifyError(error, 'Could not start a chat'))
      )

      return
    }

    const keys = new Set(projectsOf(group).flatMap(project => project.agentKeys))
    pickAgent(anchor, `New chat in ${group.label} with`, [...keys].map(key => app.agents.get(key)).filter(Boolean), async agent => {
      const name = projectFor(group, agent)?.name
      const button = name && (await revealProject(agent, name))?.querySelector('.portal-project-new')

      if (button) {
        button.click()
        ctx.setTimeout(soon, 1_500)
      } else {
        failed(`Could not start a chat in ${group.label}.`)
      }
    })
  }

  async function openMachineMenu(anchor, group) {
    const heading = nativeMachine(group.label)?.querySelector("[data-slot='gateway-heading']")

    if (!heading) {
      failed(`Could not open the menu for ${group.label}.`)

      return
    }

    // Hermes places this panel beside its own heading, which has no position while hidden.
    const box = anchor.closest('.cgb-headwrap').getBoundingClientRect()
    placed?.()
    heading.getBoundingClientRect = () => box
    const undo = () => {
      delete heading.getBoundingClientRect
      placed = placed === undo ? null : placed
    }
    placed = undo
    rightClick(heading, box.left, box.bottom)
    await wait(400)

    while (heading.isConnected && heading.dataset.menuOpen === 'true') {
      await wait(400)
    }

    undo()
    followUp()
  }

  function openGroupMenu(anchor, group, x, y) {
    if (grouping() === 'machine') {
      void openMachineMenu(anchor, group)

      return
    }

    // A shared project needs no question: every agent's menu acts on the same project.
    const owners = new Set(projectsOf(group).map(project => app.agents.get(project.agentKeys[0])).filter(Boolean))
    pickAgent(anchor, `${group.label} of`, [...owners], async agent => {
      const name = projectFor(group, agent)?.name
      const item = name && (await revealProject(agent, name))

      if (item) {
        app.menuGroup = group.key
        rightClick(item, x, y)
        followUp()
      } else {
        failed(`Could not open the menu for ${group.label}.`)
      }
    })
  }

  function newProject(anchor) {
    pickAgent(anchor, 'New project for', [...app.agents.values()], async agent => {
      let done = false
      setSilent(true)

      try {
        for (let step = 0; step < 3 && nativeCard(agent).fold; step += 1) {
          unfold(nativeCard(agent).fold)
          await wait(150)
        }

        const heading = nativeCard(agent).card?.querySelector("[data-slot='agent-heading']")

        if (heading) {
          rightClick(heading, 0, 0)
          const item = await until(() =>
            [...document.querySelectorAll("[role='menu'][data-state='open'] [role='menuitem']")].find(node => node.querySelector('.codicon-folder'))
          )
          item?.click()
          done = Boolean(item)
        }
      } finally {
        await wait(250)
        setSilent(false)
      }

      if (done) {
        followUp()
      } else {
        failed('Could not open New project.')
      }
    })
  }

  // ---- renaming a project: Hermes edits the name inside its own row, so mirror that field here

  let editing = false

  function checkRename() {
    const field = app.mode !== 'agent' && !editing && nativeSection()?.querySelector('.portal-project-rename-input')

    if (!field || field.cgbSeen) {
      return
    }

    field.cgbSeen = true
    const wrap = [...document.querySelectorAll('.cgb-list .cgb-group')].find(node => node.cgbGroup.key === app.menuGroup)
    const input = el('input', 'cgb-rename')
    input.type = 'text'
    input.value = field.value
    input.maxLength = field.maxLength > 0 ? field.maxLength : 100
    input.setAttribute('aria-label', field.getAttribute('aria-label') || 'Rename project')

    if (!wrap) {
      field.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }))

      return
    }

    editing = true
    const before = field.value
    let closed = false

    const finish = async commit => {
      if (closed) {
        return
      }

      closed = true
      const name = input.value.trim()
      const changed = commit && name && name !== before

      try {
        if (changed) {
          // React only sees a value set through the element's own setter.
          Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(field, name)
          field.dispatchEvent(new Event('input', { bubbles: true }))
          await wait(50)
        }

        field.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: changed ? 'Enter' : 'Escape' }))
      } finally {
        // The list does not redraw while editing, so this must always be undone.
        input.remove()
        editing = false
      }

      if (changed) {
        keepPlace(before, name)
      }

      render()
    }

    input.addEventListener('keydown', event => {
      event.stopPropagation()

      if ((event.key === 'Enter' && !event.isComposing) || event.key === 'Escape') {
        event.preventDefault()
        void finish(event.key === 'Enter')
      }
    })
    input.addEventListener('blur', () => void finish(true))
    wrap.querySelector('.cgb-headwrap').append(input)
    // After the menu has handed focus back.
    ctx.setTimeout(() => {
      input.focus()
      input.select()
    }, 60)
  }

  /** Groups are kept by name, so a renamed project takes its place, order and fold along. */
  function keepPlace(before, name) {
    const [from, to] = [before, name].map(text => `name:${text.toLowerCase()}`)

    for (const project of app.projects.values()) {
      if (project.name === before) {
        project.name = name
      }
    }

    app.order = { ...app.order, project: app.order.project.map(key => (key === from ? to : key)) }
    ctx.storage.set('order', app.order)

    if (app.chatOrder[`project:${from}`]) {
      const { [`project:${from}`]: moved, ...rest } = app.chatOrder
      app.chatOrder = { ...rest, [`project:${to}`]: moved }
      ctx.storage.set('chatOrder', app.chatOrder)
    }

    if (app.collapsed.delete(`project:${from}`)) {
      app.collapsed.add(`project:${to}`)
      ctx.storage.set('collapsed', [...app.collapsed])
    }

    app.projectsAt = Date.now()
  }

  // ---- markers

  const BADGES = "[data-slot='branch-arrow'], .portal-session-branch, [data-slot='session-source-badge']"

  /** Index the built-in rows once per redraw, and keep a copy of the badges they wear. */
  function readNatives() {
    app.natives.clear()

    for (const node of nativeSection()?.querySelectorAll('[data-session-key]') ?? []) {
      try {
        const [connectionId, profile, id] = JSON.parse(node.dataset.sessionKey)
        app.natives.set(`${connectionId || 'local'}\n${profile}\n${id}`, node)
      } catch {
        // Not a chat row.
      }
    }

    for (const row of app.rows) {
      const node = nativeOf(row)

      if (!node) {
        continue
      }

      const found = [...node.querySelectorAll(BADGES)]
      const look = found.map(badge => badge.outerHTML).join('')

      if (app.badges.get(chatKey(row))?.look !== look) {
        const lead = []
        const trail = []

        for (const badge of found) {
          const copy = badge.cloneNode(true)
          copy.removeAttribute('tabindex')
          copy.title = badge.getAttribute('aria-label') || badge.textContent.trim()
          ;(badge.dataset.slot === 'branch-arrow' ? lead : trail).push(copy)
        }

        app.badges.set(chatKey(row), { lead, look, trail })
      }
    }
  }

  function nativeOf(row) {
    const agent = app.agents.get(row.agentKey)

    return agent && (app.natives.get(`${agent.connectionId}\n${agent.profile}\n${row.id}`) ?? app.natives.get(`${agent.connectionId}\n${agent.targetProfile}\n${row.id}`))
  }

  const markOf = row =>
    resolveMark(
      nativeOf(row)?.querySelector("[data-slot='session-status']")?.dataset.state,
      app.marks.get(chatKey(row))?.state,
      liveOf(row, app.live),
      host.state.focusedStoredSessionId.get() === row.id
    )

  /** Drawn with the built-in list's own classes, so shape and colour match it in every theme. */
  function markNode(state, color) {
    const node = el('span', 'cgb-dot')
    node.dataset.mark = state

    if (state === 'needs-input' || state === 'unread') {
      node.append(el('span', `portal-indicator-dot ${state === 'unread' ? 'portal-indicator-dot--unread' : 'cgb-attention'}`))
    } else if (RUNNING.has(state)) {
      const orbit = state === 'delegating' || state === 'background'
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      svg.setAttribute('viewBox', '0 0 10 10')
      svg.setAttribute('class', `portal-indicator-glyph ${orbit ? 'portal-indicator-orbit' : 'portal-indicator-spin'}`)
      // In step with the clock, so a redraw does not make it jump.
      svg.style.animationDelay = `-${Math.floor(performance.now() % (orbit ? 2200 : 1200))}ms`
      const shape = (tag, attributes) => {
        const part = document.createElementNS('http://www.w3.org/2000/svg', tag)
        Object.entries({ fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6, ...attributes }).forEach(([name, value]) => part.setAttribute(name, value))
        svg.append(part)
      }

      if (orbit) {
        shape('circle', { cx: 5, cy: 5, r: 3.8, 'stroke-dasharray': '1.6 2.4', 'stroke-linecap': 'round' })
      } else {
        shape('circle', { cx: 5, cy: 5, r: 4, 'stroke-opacity': 0.25 })
        shape('path', { d: 'M5 1a4 4 0 0 1 4 4', 'stroke-linecap': 'round' })
      }

      node.append(svg)
    } else if (color) {
      const dot = el('span', 'portal-indicator-dot')
      dot.style.background = color
      node.append(dot)
    }

    return node
  }

  const MARK_LABELS = { background: 'Working', delegating: 'Working', 'needs-input': 'Needs input', stalled: 'Working', unread: 'Unread', working: 'Working' }

  /** The loudest mark among chats that are folded away. */
  function rollup(rows) {
    const state = loudest(rows.map(markOf))

    if (state === 'idle') {
      return []
    }

    const node = markNode(state)
    node.title = MARK_LABELS[state]

    return [node]
  }

  async function until(find) {
    for (let i = 0; i < 30; i += 1) {
      const found = find()

      if (found) {
        return found
      }

      await wait(40)
    }

    return null
  }

  /** Move a chat with Hermes' own "Move to project" item, kept invisible while it is used. */
  async function moveToProject(row, agent, group, onMoved) {
    const text = node => node.textContent.trim()
    const items = () => [...document.querySelectorAll("[role='menu'][data-state='open'] [role='menuitem']")]
    let problem = 'Could not move the chat. Use Move to project in its right-click menu.'

    setSilent(true)

    try {
      // Hermes ignores the first click right after a drag; let that pass.
      await wait(60)

      if (!(await openMenu(row, agent, 0, 0))) {
        return
      }

      const trigger = await until(() => items().find(node => node.getAttribute('aria-haspopup') === 'menu' && node.querySelector('.codicon-folder')))
      trigger?.click()

      const heading = trigger && (await until(() => document.querySelector("[role='menu'][data-state='open'] .portal-project-submenu-heading")))
      const choices = heading ? [...heading.closest("[role='menu']").querySelectorAll("[role='menuitem']")] : []
      // The project of this agent; its name may differ in case from the card's. Never pick between two.
      const loose = group.key === NO_PROJECT
      const project = loose ? null : projectFor(group, agent)
      const found = choices.filter(node => (loose ? node.querySelector('.codicon-close') && !node.querySelector('.truncate') : project && text(node) === project.name && node.querySelector('.truncate')))
      const choice = found.length === 1 ? found[0] : null

      if (choice) {
        choice.click()
        problem = ''
        const projectId = project?.id ?? ''

        for (const item of new Set([row, ...app.rows])) {
          if (chatKey(item) === chatKey(row)) {
            item.project_id = projectId
          }
        }

        onMoved?.()
        render()
        ctx.setTimeout(soon, 1200)
      } else if (heading) {
        problem = found.length || (!loose && !project && projectsOf(group).some(item => item.agentKeys.includes(agent.key)))
          ? `${agent.label} has more than one project named ${group.label}. Use Move to project in the chat's menu.`
          : `${group.label} is not shared with ${agent.label}. Share the project with that agent first.`
      }
    } finally {
      if (problem) {
        for (let i = 0; i < 2 && items().length; i += 1) {
          document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }))
          await wait(60)
        }
      }

      await wait(250)
      setSilent(false)
    }

    if (problem && nativeRow(row, agent)) {
      host.notify({ kind: 'info', message: problem })
    }
  }

  // ---- dragging

  /** Follow one press. `start` runs once it has moved far enough to be a drag. */
  function track(event, { end, move, start }) {
    const { clientX, clientY, pointerId } = event
    let active = false

    const finish = drop => {
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('pointerup', onUp, true)
      window.removeEventListener('pointercancel', onCancel, true)
      window.removeEventListener('keydown', onKey, true)
      stopTracking = null

      if (!active) {
        end(false, false)

        return
      }

      dragging = false
      document.documentElement.removeAttribute('data-cgb-dragging')

      // The click that follows a drag must not open or fold what was dragged.
      const swallow = click => {
        if (click.target?.closest?.('.cgb-list')) {
          click.preventDefault()
          click.stopPropagation()
        }
      }
      window.addEventListener('click', swallow, true)
      setTimeout(() => window.removeEventListener('click', swallow, true), 50)
      end(drop, true)
      render()
    }

    const onMove = next => {
      if (next.pointerId !== pointerId) {
        return
      }

      if (!active && Math.hypot(next.clientX - clientX, next.clientY - clientY) >= 6) {
        active = true
        dragging = true
        document.documentElement.toggleAttribute('data-cgb-dragging', true)
        start?.()
      }

      if (active) {
        move(next.clientX, next.clientY)
      }
    }
    const onUp = next => next.pointerId === pointerId && finish(true)
    const onCancel = next => next.pointerId === pointerId && finish(false)
    const onKey = next => next.key === 'Escape' && active && finish(false)

    stopTracking?.()
    stopTracking = () => finish(false)
    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('pointerup', onUp, true)
    window.addEventListener('pointercancel', onCancel, true)
    window.addEventListener('keydown', onKey, true)
  }

  let stopTracking = null

  /** The group under the pointer, in the list the drag began in. */
  function groupAt(list, x, y) {
    const area = list.getBoundingClientRect()

    if (x < area.left || x > area.right || y < area.top || y > area.bottom) {
      return null
    }

    return [...list.querySelectorAll('.cgb-group')].find(node => {
      const box = node.getBoundingClientRect()

      return y >= box.top && y <= box.bottom
    })
  }

  function scrollEdge(list, y) {
    const area = list.getBoundingClientRect()
    list.scrollTop += y < area.top + 24 ? -10 : y > area.bottom - 24 ? 10 : 0
  }

  function dragRow(event, node, row, agent) {
    if (event.button !== 0 || event.pointerType === 'touch' || !agent) {
      return
    }

    const list = node.closest('.cgb-list')
    const from = node.closest('.cgb-group')
    // Where it would land: a group, and the chat in it to go before or after (none: just the group).
    let over = null
    let pressed = true

    const clear = () => {
      over?.wrap.removeAttribute('data-cgb-drop')
      over?.at?.removeAttribute('data-cgb-insert')
      over = null
    }

    const aim = (x, y) => {
      clear()
      const wrap = groupAt(list, x, y)

      if (!wrap || (wrap !== from && grouping() !== 'project')) {
        return
      }

      const at = [...wrap.querySelectorAll('.cgb-row')].find(item => {
        const box = item.getBoundingClientRect()

        return y >= box.top && y <= box.bottom
      })

      if (at === node || (!at && wrap === from)) {
        return
      }

      const box = at?.getBoundingClientRect()
      over = { after: Boolean(box) && y > box.top + box.height / 2, at, wrap }
      at?.setAttribute('data-cgb-insert', over.after ? 'after' : 'before')
      wrap.toggleAttribute('data-cgb-drop', wrap !== from)
    }

    // Hermes' own chat drag: open beside, as a tab, or link into the composer. Not marked as the
    // primary pointer, so the built-in list does not also start its reordering.
    const handOver = target =>
      target?.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          button: 0,
          buttons: 1,
          cancelable: true,
          clientX: event.clientX,
          clientY: event.clientY,
          isPrimary: false,
          pointerId: event.pointerId,
          pointerType: event.pointerType,
          view: window
        })
      )
    const ready = nativeRow(row, agent)
    handOver(ready)

    track(event, {
      end: (drop, moved) => {
        pressed = false
        const target = over
        clear()
        node.classList.remove('cgb-lifted')

        if (!drop || !moved || !target) {
          return
        }

        const group = target.wrap.cgbGroup
        const place = () => target.at && saveChatOrder(group, row, target.at.cgbChat, target.after)

        if (target.wrap === from) {
          place()
        } else {
          void moveToProject(row, agent, group, place)
        }
      },
      move: (x, y) => {
        scrollEdge(list, y)
        aim(x, y)
      },
      start: () => {
        node.classList.add('cgb-lifted')

        if (!ready) {
          void reveal(row, agent).then(found => pressed && handOver(found))
        }
      }
    })
  }

  function saveOrder(order) {
    app.order = { ...app.order, [grouping()]: order }
    ctx.storage.set('order', app.order)
    render()
  }

  function saveChatOrder(group, row, target, after) {
    const id = `${grouping()}:${group.key}`
    const order = moveKey(group.rows.map(chatKey), app.chatOrder[id] ?? [], chatKey(row), target, after)
    app.chatOrder = { ...app.chatOrder, [id]: order }
    ctx.storage.set('chatOrder', app.chatOrder)
    render()
  }

  const hasOwnOrder = () => Boolean(app.order[grouping()]?.length) || Object.keys(app.chatOrder).some(id => id.startsWith(`${grouping()}:`))

  function forgetOrder() {
    app.chatOrder = Object.fromEntries(Object.entries(app.chatOrder).filter(([id]) => !id.startsWith(`${grouping()}:`)))
    ctx.storage.set('chatOrder', app.chatOrder)
    saveOrder([])
  }

  const groupsNow = () => buildGroups(app.rows, app.agents, app.projects, grouping(), app.order[grouping()], app.chatOrder)

  function dragGroup(event, wrap, group) {
    if (event.button !== 0 || event.pointerType === 'touch' || group.key === NO_PROJECT) {
      return
    }

    const list = wrap.closest('.cgb-list')
    let over = null
    let after = false

    track(event, {
      end: (drop, moved) => {
        over?.removeAttribute('data-cgb-insert')
        wrap.classList.remove('cgb-lifted')

        if (drop && moved && over) {
          saveOrder(moveKey(groupsNow().map(item => item.key), app.order[grouping()], group.key, over.cgbGroup.key, after))
        }
      },
      move: (x, y) => {
        scrollEdge(list, y)
        over?.removeAttribute('data-cgb-insert')
        const next = groupAt(list, x, y)
        over = next && next !== wrap && next.cgbGroup.key !== NO_PROJECT ? next : null

        if (over) {
          const box = over.getBoundingClientRect()
          after = y > box.top + box.height / 2
          over.setAttribute('data-cgb-insert', after ? 'after' : 'before')
        }
      },
      start: () => wrap.classList.add('cgb-lifted')
    })
  }

  /** Alt+Up and Alt+Down: the keyboard's way to the same order. */
  function nudgeGroup(event, group) {
    const step = event.altKey ? { ArrowDown: 1, ArrowUp: -1 }[event.key] : 0

    if (!step || group.key === NO_PROJECT) {
      return
    }

    event.preventDefault()
    event.stopPropagation()
    const keys = groupsNow().map(item => item.key).filter(key => key !== NO_PROJECT)
    const target = keys[keys.indexOf(group.key) + step]

    if (target) {
      saveOrder(moveKey(keys, app.order[grouping()], group.key, target, step > 0))
    }
  }

  function nudgeChat(event, row, group) {
    const step = event.altKey ? { ArrowDown: 1, ArrowUp: -1 }[event.key] : 0

    if (!step) {
      return
    }

    event.preventDefault()
    event.stopPropagation()
    const target = group.rows[group.rows.indexOf(row) + step]

    if (target) {
      saveChatOrder(group, row, chatKey(target), step > 0)
    }
  }

  const metaOf = (row, state) => (RUNNING.has(state) || state === 'needs-input' ? MARK_LABELS[state] : ageOf(row))
  const showsAll = (group, id) => app.expanded.has(id) || group.rows.length <= GROUP_CAP + 1

  /** Everything a group's drawing and its handlers depend on. Equal text means an equal group. */
  function lookOfGroup(group) {
    const id = `${grouping()}:${group.key}`
    const isOpen = !app.collapsed.has(id)
    const focused = host.state.focusedStoredSessionId.get()
    const shown = !isOpen ? 0 : showsAll(group, id) ? group.rows.length : GROUP_CAP
    const agentsHere = [...new Set(group.rows.map(row => row.agentKey))]

    return JSON.stringify([
      id,
      group.label,
      group.color,
      group.icon,
      group.projectId,
      isOpen,
      app.expanded.has(id),
      agentsHere.map(key => {
        const agent = app.agents.get(key)

        return [key, agent?.label, agent?.machine, agent?.local, agent?.route, app.avatars.get(key)?.version]
      }),
      loudest(group.rows.slice(shown).map(markOf)),
      group.rows.some(row => row.id === focused),
      group.rows.map((row, i) => {
        const key = chatKey(row)

        if (i >= shown) {
          return [key, row.project_id]
        }

        const state = markOf(row)

        return [
          key,
          row.project_id,
          row.source,
          titleOf(row),
          state,
          metaOf(row, state),
          app.marks.get(key)?.color,
          app.badges.get(key)?.look,
          row.id === focused,
          app.menuChat === key
        ]
      })
    ])
  }

  function rowNode(row, group) {
    const agent = app.agents.get(row.agentKey)
    const state = markOf(row)
    const meta = metaOf(row, state)
    const title = titleOf(row)
    const node = el('button', 'cgb-row')
    const current = host.state.focusedStoredSessionId.get() === row.id
    node.dataset.state = state
    node.cgbChat = chatKey(row)
    node.addEventListener('keydown', event => nudgeChat(event, row, group))
    node.dataset.cgbKey = `row:${row.agentKey}:${row.id}`
    node.setAttribute('aria-label', `${title}, ${agent?.label ?? row.profile} on ${agent?.machine ?? 'this machine'}, ${meta}${state === 'unread' ? ', unread' : ''}`)

    if (current) {
      node.setAttribute('aria-current', 'page')
    }

    const name = el('span', 'cgb-title', title)
    name.title = title
    const badges = app.badges.get(chatKey(row))
    const trail = (badges?.trail ?? []).map(badge => badge.cloneNode(true))

    if (!badges && MESSAGING.has(row.source)) {
      const badge = icon('comment-discussion', 'cgb-source')
      badge.title = row.source
      trail.push(badge)
    }

    node.append(
      markNode(state, app.marks.get(chatKey(row))?.color),
      ...(badges?.lead ?? []).map(badge => badge.cloneNode(true)),
      name,
      ...trail,
      circles(agent),
      el('span', 'cgb-meta', meta)
    )
    node.addEventListener('click', event => open(row, agent, event))
    node.addEventListener('pointerdown', event => dragRow(event, node, row, agent))
    node.addEventListener('contextmenu', event => {
      event.preventDefault()
      event.stopPropagation()
      const box = node.getBoundingClientRect()
      void openRowMenu(row, agent, event.clientX || box.left + 24, event.clientY || box.bottom)
    })

    // As in the built-in list: pointing at a chat swaps its time for the menu button.
    const item = el('div', 'cgb-item')
    const more = el('button', 'cgb-action cgb-row-action')
    more.dataset.cgbKey = `actions:${row.agentKey}:${row.id}`
    more.title = 'Chat actions'
    more.setAttribute('aria-label', `Chat actions: ${title}`)
    more.append(icon('ellipsis'))
    more.addEventListener('click', () => {
      const box = more.getBoundingClientRect()
      void openRowMenu(row, agent, box.left, box.bottom + 4)
    })
    item.toggleAttribute('data-menu-open', app.menuChat === chatKey(row))
    item.append(node, more)

    return item
  }

  function groupNode(group) {
    const id = `${grouping()}:${group.key}`
    const isOpen = !app.collapsed.has(id)
    const wrap = el('div', 'cgb-group')
    wrap.cgbGroup = group
    const head = el('button', 'cgb-head')
    head.dataset.cgbKey = `head:${id}`
    head.setAttribute('aria-expanded', String(isOpen))

    const loose = group.key === NO_PROJECT
    const glyph = icon(grouping() === 'machine' ? 'device-desktop' : group.icon || 'folder')
    wrap.toggleAttribute('data-cgb-loose', loose)

    if (group.color) {
      glyph.style.color = group.color
    }

    if (loose) {
      head.append(el('span', 'cgb-head-name', group.label), ...(isOpen ? [] : rollup(group.rows)), el('span', 'cgb-count', String(group.rows.length)))
    } else {
      // Wearing the built-in card's own slot gives the heading its fill, border and texture in
      // every theme. The card of the open chat is lit, as the open agent's is.
      const focused = host.state.focusedStoredSessionId.get()
      head.dataset.slot = 'agent-heading'
      head.toggleAttribute('data-active-agent', group.rows.some(row => row.id === focused))

      const tile = el('span', 'cgb-tile')
      tile.append(glyph)
      const text = el('span', 'cgb-text portal-agent-text')
      const line = el('span', 'cgb-name-line')
      line.append(el('span', 'cgb-head-name portal-agent-name', group.label), ...(isOpen ? [] : rollup(group.rows)))
      text.append(line, el('span', 'cgb-subtitle portal-agent-subtitle', subtitleOf(group, app.agents)))
      head.append(tile, text)
    }

    head.append(icon('chevron-right', 'cgb-caret'))
    head.addEventListener('pointerdown', event => dragGroup(event, wrap, group))
    head.addEventListener('keydown', event => nudgeGroup(event, group))
    head.addEventListener('click', () => {
      app.collapsed[isOpen ? 'add' : 'delete'](id)
      ctx.storage.set('collapsed', [...app.collapsed])
      render()
    })
    const headwrap = el('div', 'cgb-headwrap')
    headwrap.append(head)
    wrap.append(headwrap)

    if (!loose) {
      const actions = el('div', 'cgb-actions')
      const button = (name, glyphName, label, run) => {
        const node = el('button', 'cgb-action')
        node.dataset.cgbKey = `${name}:${id}`
        node.title = label
        node.setAttribute('aria-label', `${label}: ${group.label}`)
        node.append(icon(glyphName))
        node.addEventListener('click', () => run(node))
        actions.append(node)
      }
      button('new', 'add', 'New chat', node => newChat(node, group))
      button('menu', 'kebab-vertical', grouping() === 'machine' ? 'Machine settings' : 'Project settings', node => {
        const box = node.getBoundingClientRect()
        openGroupMenu(node, group, box.left, box.bottom + 4)
      })
      headwrap.append(actions)
      head.addEventListener('contextmenu', event => {
        event.preventDefault()
        event.stopPropagation()
        openGroupMenu(head, group, event.clientX, event.clientY)
      })
    }

    if (isOpen) {
      const all = showsAll(group, id)
      wrap.append(...(all ? group.rows : group.rows.slice(0, GROUP_CAP)).map(row => rowNode(row, group)))

      if (!group.rows.length) {
        wrap.append(el('p', 'cgb-note', loose ? 'Drag a chat here to take it out of its project.' : 'No chats yet. Use + to start one, or drag one here.'))
      }

      if (group.rows.length > GROUP_CAP + 1) {
        const more = el('button', 'cgb-more', all ? 'Show less' : `Show ${group.rows.length - GROUP_CAP} more`)
        more.append(...(all ? [] : rollup(group.rows.slice(GROUP_CAP))))
        more.dataset.cgbKey = `more:${id}`
        more.addEventListener('click', () => {
          app.expanded[all ? 'delete' : 'add'](id)
          render()
        })
        wrap.append(more)
      }
    }

    return wrap
  }

  function paint(view) {
    for (const button of view.bar.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.mode === view.mode()))
    }

    const heading = view.mode() === 'machine' ? 'Machines' : 'Projects'

    if (view.title.textContent !== heading) {
      view.title.textContent = heading
    }

    view.add.hidden = view.mode() !== 'project'

    if (view.mode() === 'agent') {
      view.drawn.clear()
      view.list.replaceChildren()

      return
    }

    const drawn = new Map()
    const focused = view.list.contains(document.activeElement) ? document.activeElement.dataset.cgbKey : null
    const top = view.list.scrollTop
    const nodes = buildGroups(app.rows, app.agents, app.projects, view.mode(), app.order[view.mode()], app.chatOrder).map(group => {
      const look = lookOfGroup(group)
      const last = view.drawn.get(group.key)
      const node = last?.look === look ? last.node : groupNode(group)
      drawn.set(group.key, { look, node })

      return node
    })
    view.drawn = drawn

    if (hasOwnOrder() && nodes.length) {
      nodes.push(view.reset)
    }

    if (nodes.length === 0) {
      nodes.push(el('p', 'cgb-note', app.error ? 'Could not load chats. Retrying…' : app.loaded ? 'No chats yet' : 'Loading…'))
    }

    if (app.failed.length) {
      const names = app.failed.map(key => app.agents.get(key)?.label ?? key).join(', ')
      nodes.push(el('p', 'cgb-note', `Could not load chats for ${names}`))
    }

    if (app.liveError && app.loaded) {
      nodes.push(el('p', 'cgb-note', `Live status unavailable: ${app.liveError}`))
    }

    // Nothing to do when every node is already in place.
    if (nodes.length === view.list.childNodes.length && nodes.every((node, i) => node === view.list.childNodes[i])) {
      return
    }

    view.list.replaceChildren(...nodes)
    view.list.scrollTop = top

    if (focused) {
      ;[...view.list.querySelectorAll('[data-cgb-key]')].find(node => node.dataset.cgbKey === focused)?.focus({ preventScroll: true })
    }
  }

  function render() {
    // Redrawing would pull the dragged row or group out from under the pointer.
    if (dragging || editing || !app.views.size) {
      return
    }

    if (app.agents.size) {
      learnAvatars()
      readNatives()
    }

    for (const view of app.views) {
      view.sync?.()
      paint(view)
    }

    // Only needed while drawing; holding on would keep Hermes' removed rows in memory.
    app.natives.clear()
  }

  const wanted = () => [...app.views].some(view => view.mode() !== 'agent') && document.visibilityState !== 'hidden'

  async function refresh() {
    if (loading) {
      again = true

      return loading
    }

    loading = (async () => {
      try {
        const next = await loadChats(host)
        await loadNames(host, next.agents, activeConnection()).catch(() => {})
        Object.assign(app, next, { error: false, loaded: true })

        app.syncProbes?.()
        const known = new Set(app.rows.map(chatKey))

        for (const key of app.badges.keys()) {
          if (!known.has(key)) {
            app.badges.delete(key)
          }
        }

        for (const key of app.avatars.keys()) {
          if (!app.agents.has(key)) {
            app.avatars.delete(key)
          }
        }

        if (Date.now() - app.projectsAt > PROJECTS_MS) {
          app.projectsAt = Date.now()
          const { answered, projects } = await loadProjects(host, app.agents, activeConnection())
          // A machine that did not answer keeps what it last said.
          app.projects = new Map([...[...app.projects].filter(([, project]) => !answered.has(project.connectionId)), ...projects])
        }
      } catch (error) {
        app.error = true
        console.warn(`[${ID}] chat list failed`, error)
      }
    })()

    await loading
    loading = null
    render()

    if (again) {
      again = false
      soon()
    }
  }

  let checkingLive = false
  let liveAgain = false

  async function refreshLive() {
    // One at a time: a slow old answer must not overwrite a newer one.
    if (!app.agents.size || checkingLive) {
      liveAgain = checkingLive

      return
    }

    checkingLive = true

    try {
      app.live = await loadLive(host, app.agents, activeConnection())
      app.liveError = ''
    } catch (error) {
      // Keep the last known status; the next poll tries again.
      app.liveError = String(error?.message ?? error)
    }

    checkingLive = false
    render()

    if (liveAgain) {
      liveAgain = false
      void refreshLive()
    }
  }

  let cancelSoon = null

  function soon() {
    cancelSoon?.()
    cancelSoon = ctx.setTimeout(() => {
      if (wanted()) {
        void refresh().then(refreshLive)
      }
    }, 400)
  }

  function setMode(mode) {
    app.mode = mode
    ctx.storage.set('mode', mode)

    if (mode === 'agent') {
      restoreFolds()
    }

    render()
    app.syncProbes?.()
    soon()
  }

  function createView(modes, mode) {
    const bar = el('div', 'cgb-bar')
    const seg = el('div', 'cgb-seg')
    seg.setAttribute('role', 'group')
    seg.setAttribute('aria-label', 'Group chats by')

    for (const [id, label] of modes) {
      const button = el('button', '', label)
      button.dataset.mode = id
      button.title = `Group chats by ${label.toLowerCase()}`
      button.addEventListener('click', () => setMode(id))
      seg.append(button)
    }

    bar.append(el('span', 'cgb-bar-label', 'Group by'), seg)

    // The same header the Agents section has: its name, and a button to add one.
    const header = el('div', 'cgb-section portal-section-header')
    const title = el('span', 'cgb-section-title portal-section-label')
    const add = el('button', 'cgb-action portal-section-action')
    add.title = 'New project'
    add.setAttribute('aria-label', 'New project')
    add.append(icon('add'))
    add.addEventListener('click', () => newProject(add))
    header.append(title, add)

    const reset = el('button', 'cgb-more cgb-reset', 'Sort by recent activity')
    reset.dataset.cgbKey = 'reset'
    reset.title = 'Forget the order you dragged groups and chats into'
    reset.addEventListener('click', forgetOrder)

    return { add, bar, drawn: new Map(), header, list: el('div', 'cgb-list'), mode, reset, title }
  }

  ctx.onDispose(() => {
    stopTracking?.()
    closePicker?.()
    setSilent(false)
    placed?.()
    app.natives.clear()
    app.badges.clear()
    app.avatars.clear()
    unfolded.clear()
  })

  return { app, checkRename, createView, refresh, refreshLive, render, soon, wanted }
}

// ---------------------------------------------------------------- plugin

export default {
  id: ID,
  name: 'Chat Group By',
  description: 'Group the Chats sidebar by agent, project or machine, with the machine and agent shown on every chat.',
  register(ctx) {
    const { app, checkRename, createView, refresh, refreshLive, render, soon, wanted } = createApp(ctx)
    const style = el('style')
    style.textContent = CSS
    document.head.append(style)

    // --- inside the Chats sidebar
    let sections = null
    let searching = false
    const view = createView(MODES, () => (searching ? 'agent' : app.mode))
    view.sync = () => {
      if (!sections) {
        return
      }

      const on = view.mode() !== 'agent'
      sections.toggleAttribute('data-cgb-on', on)
      view.list.hidden = !on
      view.header.hidden = !on
    }

    // --- the same list as a page, only while the sidebar cannot be used
    let disposePage = null

    function Page() {
      const ref = useRef(null)

      useEffect(() => {
        const page = createView(MODES.slice(1), () => (app.mode === 'agent' ? 'project' : app.mode))
        ref.current.append(page.bar, page.header, page.list)
        app.views.add(page)
        render()
        soon()

        return () => {
          app.views.delete(page)
          page.bar.remove()
          page.header.remove()
          page.list.remove()
        }
      }, [])

      return jsx('div', { className: 'cgb-page', ref })
    }

    function setFallback(on) {
      if (on && !disposePage) {
        disposePage = ctx.registerMany([
          { area: ROUTES_AREA, data: { path: '/chat-groups' }, id: 'page', render: () => jsx(Page, {}) },
          { area: SIDEBAR_NAV_AREA, data: { codicon: 'list-tree', label: 'Chat groups', path: '/chat-groups' }, id: 'nav' }
        ])
      } else if (!on && disposePage) {
        disposePage()
        disposePage = null
      }
    }

    // Hermes' own status dot for every chat, out of sight: it knows unread, background and
    // subagent states the gateway does not report. The title bar keeps its components mounted.
    // Only the most recent chats: older ones still get their state from the gateway's answers.
    const probed = () =>
      [...app.views].some(item => item.mode() !== 'agent') ? [...app.rows].sort((a, b) => activeAt(b) - activeAt(a)).slice(0, PROBE_CAP) : []

    function Probes() {
      const ref = useRef(null)
      const [, redraw] = useState(0)

      useEffect(() => {
        const read = () => {
          let changed = false
          const marks = new Map()

          for (const probe of ref.current?.children ?? []) {
            const dot = [...probe.querySelectorAll('span')].at(-1)
            const mark = { color: dot?.style.backgroundColor || null, state: stateFromDot(dot?.className ?? '') }
            const known = app.marks.get(probe.dataset.cgbChat)
            changed ||= known?.state !== mark.state || known?.color !== mark.color
            marks.set(probe.dataset.cgbChat, mark)
          }

          app.marks = marks

          if (changed) {
            guard(render)
          }
        }

        const watcher = new MutationObserver(read)
        watcher.observe(ref.current, { attributes: true, childList: true, subtree: true })
        app.syncProbes = () => redraw(n => n + 1)
        app.syncProbes()

        return () => {
          watcher.disconnect()
          app.syncProbes = null
        }
      }, [])

      return jsx('span', {
        'aria-hidden': true,
        children: probed().map(row =>
          jsx('span', { children: jsx(SessionStatusDot, { session: row, storedSessionId: row.id }), 'data-cgb-chat': chatKey(row) }, chatKey(row))
        ),
        ref,
        style: { display: 'none' }
      })
    }

    ctx.register({ area: TITLEBAR_AREAS.right, id: 'status', render: () => jsx(Probes, {}) })

    let missingSince = 0

    const attached = () => Boolean(sections?.isConnected && view.bar.isConnected && view.list.isConnected)

    function attach() {
      if (attached()) {
        return
      }

      const next = document.querySelector('.portal-sidebar .portal-sidebar-sections')

      if (next?.querySelector(":scope > [data-slot='agent-section']")) {
        sections?.removeAttribute('data-cgb-on')
        sections = next
        sections.before(view.bar)
        sections.append(view.header, view.list)
        inside.disconnect()
        inside.observe(sections.closest('.portal-sidebar'), { childList: true, subtree: true })
        app.views.add(view)
        missingSince = 0
        setFallback(false)
        render()
        soon()

        return
      }

      sections = null
      inside.disconnect()
      app.views.delete(view)

      // A closed sidebar is normal. A sidebar without the known section, or the classic one, is not.
      const unusable = document.querySelector('.portal-sidebar') || document.documentElement.dataset.shell !== 'portal'
      missingSince = unusable ? missingSince || Date.now() : 0

      if (missingSince && Date.now() - missingSince > FALLBACK_MS) {
        setFallback(true)
      }
    }

    function guard(fn) {
      try {
        fn()
      } catch (error) {
        // Never leave the built-in list hidden behind a broken one.
        console.warn(`[${ID}]`, error)
        sections?.removeAttribute('data-cgb-on')
      }
    }

    // The built-in search also looks inside messages, so it takes over while there is a query.
    function checkSearch() {
      const now = Boolean(document.querySelector('.portal-sidebar .portal-sidebar-search-row input')?.value.trim())

      if (now !== searching) {
        searching = now
        render()
      }
    }

    // Search and rename fields only appear inside the sidebar, so only its changes need a look.
    // The rest of the page changes with every streamed word: there, just notice a lost sidebar.
    let queued = false
    const later = () => {
      if (!queued) {
        queued = true
        requestAnimationFrame(() => {
          queued = false
          guard(attach)
          guard(checkSearch)
          guard(checkRename)
        })
      }
    }
    const inside = new MutationObserver(later)
    const observer = new MutationObserver(() => {
      if (!attached()) {
        later()
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
    ctx.addEventListener(document, 'input', () => guard(checkSearch))
    ctx.setInterval(() => guard(attach), 2_000)
    ctx.setInterval(() => wanted() && void refresh(), LIST_MS)
    ctx.setInterval(() => wanted() && void refreshLive(), LIVE_MS)
    ctx.addEventListener(document, 'visibilitychange', () => soon())
    ctx.onEvent('*', event => LIST_EVENTS.has(event?.type) && soon())
    ctx.onDispose(host.state.focusedStoredSessionId.listen(() => guard(render)))
    ctx.onDispose(() => {
      observer.disconnect()
      inside.disconnect()
      sections?.removeAttribute('data-cgb-on')
      view.bar.remove()
      view.header.remove()
      view.list.remove()
      style.remove()
      app.views.clear()
    })
    guard(attach)
  }
}
