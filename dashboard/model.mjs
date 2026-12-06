// What the dashboard shows, built from what enki already writes: the project registry, each
// task's state and event log, the activity log, Claude's transcripts and herdr's live list.
// Nothing here writes anything.
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { DEFAULTS } from '../src/config.mjs'
import { AGENT_TYPES, hasTeam, LEGACY_TEAM, teamOf, typeOf } from '../src/agents.mjs'
import { notReady, phasesOf, readWorkflowSnapshot, runEnded, waitingApproval } from '../src/workflow.mjs'
import { loadProjectConfig, readMainMemoryTree } from '../src/memory.mjs'
import { mapGraph } from '../src/map.mjs'
import { enkiHome, listTasks, readEvents } from '../src/state.mjs'
import { git, goalOf } from '../src/worktrees.mjs'
import { addUsage, emptyUsage } from './pricing.mjs'

const run = promisify(execFile)

// Tasks from before workflows ran these five, never a planner.
export const AGENT_ROLES = ['orchestrator', ...LEGACY_TEAM]
export const ROLE_LABELS = { orchestrator: 'Orchestrator', scout: 'Scout', coder: 'Coder', tester: 'Tester', qa: 'QA', reviewer: 'Reviewer' }

/** herdr's live agents, or null when herdr can't be reached. */
export async function herdrAgents() {
  try {
    const { stdout } = await run(process.env.ENKI_HERDR_BIN || 'herdr', ['agent', 'list'], { timeout: 5000 })
    return JSON.parse(stdout).result.agents ?? []
  } catch {
    return null
  }
}

export function projects() {
  const path = join(enkiHome(), 'projects.json')
  if (!existsSync(path)) return []
  let registry
  try {
    registry = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return []
  }
  return Object.entries(registry)
    .filter(([, entry]) => existsSync(join(entry.root, '.enki', 'config.json')))
    .map(([id, entry]) => ({ id, root: entry.root, name: basename(entry.root), lastUsedAt: entry.lastUsedAt }))
    .sort((a, b) => (b.lastUsedAt ?? '').localeCompare(a.lastUsedAt ?? ''))
}

function readLines(path) {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap(line => {
      try {
        return [JSON.parse(line)]
      } catch {
        return []
      }
    })
}

// Tasks from before specs have requirements.md instead.
const requirementsGoal = task => {
  const path = ['spec.md', 'requirements.md'].map(name => join(task.taskDir, name)).find(existsSync)
  return path ? goalOf(readFileSync(path, 'utf8')) : null
}

/** The goal's first sentence: the goal itself can be a paragraph. */
export const titleOf = goal => (goal ? goal.split(/(?<=[.!?])\s+/)[0].replace(/[.]$/, '') : null)

function finishedAt(events) {
  return events.findLast(event => event.type === 'task.phase' && event.data.to === 'done')?.t ?? null
}

const byName = agents => new Map((agents ?? []).filter(agent => agent.name).map(agent => [agent.name, agent]))

/**
 * How the page labels and colors each of a task's steps. A step named after its role is the role
 * ("Coder"); another step shows both ("Coder: frontend"), so two coders can be told apart.
 */
function stepStyles(task) {
  const styles = { orchestrator: { label: 'Orchestrator', role: 'orchestrator', color: null, pattern: null } }
  for (const [id, entry] of Object.entries(teamOf(task))) {
    // The type decides the look, now: a task started before a type's look changed shows the new one.
    const look = AGENT_TYPES[typeOf(entry)]
    styles[id] = { label: id === entry.role ? entry.name : `${entry.name}: ${id}`, name: entry.name, role: entry.role, color: look.color, pattern: look.pattern }
  }
  return styles
}

/** The same, by agent type: the project's chart counts each type's tokens, whichever agents ran. */
function typeStyles(task) {
  const styles = { orchestrator: { label: 'Orchestrator', role: 'orchestrator', color: null, pattern: null } }
  for (const entry of Object.values(teamOf(task))) {
    const type = typeOf(entry)
    styles[type] = { label: AGENT_TYPES[type].name, role: type, color: AGENT_TYPES[type].color, pattern: AGENT_TYPES[type].pattern }
  }
  return styles
}

const labelOf = (styles, id) => styles[id]?.label ?? ROLE_LABELS[id] ?? id

/** Steps the orchestrator has to deal with, and those only the user can decide. */
function handedOff(task) {
  return Object.entries(task.run?.steps ?? {}).filter(([, step]) => step.status === 'handed-off')
}

/** The workflow and where its run is, for the graph on the task view. */
function workflowView(task, styles, cards = []) {
  if (!task.run) return null
  let workflow
  try {
    workflow = readWorkflowSnapshot(task.taskDir)
  } catch {
    return null
  }
  const steps = task.run.steps
  const { before } = phasesOf(workflow)
  const BUILTIN_LABELS = { start: 'Start', 'spec-approval': 'Spec approval', approval: 'Approval', end: 'End', verify: 'Tests' }
  // Start has always passed the request on; the approvals wait for the user; End is reached or not.
  const statusOf = node => {
    if (node.kind === 'start') return 'done'
    if (node.kind === 'end') return task.run.endReached ? 'done' : 'idle'
    if (node.kind === 'spec-approval') return waitingApproval(task.run) === 'spec-approval' ? 'waiting' : task.specApproved || task.approved ? 'done' : 'idle'
    if (node.kind === 'approval') return waitingApproval(task.run) === 'approval' ? 'waiting' : task.approved ? 'done' : 'idle'
    return steps[node.id]?.status ?? 'idle'
  }
  return {
    id: workflow.id,
    name: workflow.name ?? workflow.id,
    layout: workflow.layout ?? null,
    routes: workflow.routes ?? null,
    nodes: workflow.nodes.map(node => {
      const step = steps[node.id]
      return {
        id: node.id,
        kind: node.kind ?? null,
        agent: node.agent ?? null,
        label: node.kind ? (BUILTIN_LABELS[node.kind] ?? node.kind) : labelOf(styles, node.id),
        phase: node.kind && node.kind !== 'verify' ? null : before.has(node.id) ? 'before' : 'after',
        status: statusOf(node),
        ready: step && !node.kind?.match(/^(spec-approval|approval)$/) ? !notReady(task.run, workflow, node.id) : false,
        visits: step?.visits ?? 0,
        outcome: step?.outcome ?? null,
        reason: step?.reason ?? null,
        handoffs: step?.handoffs ?? 0,
        outcomes: node.kind ? null : (teamOf(task)[node.id]?.outcomes ?? []).map(outcome => outcome.id),
        // The agent behind an agent step: what it runs on, and how full its context is.
        agent: agentInfo(cards.find(card => card.role === node.id)),
      }
    }),
    edges: workflow.edges.map(edge => ({ from: edge.from, on: edge.on, to: Array.isArray(edge.to) ? edge.to : [edge.to], max: edge.max ?? null, taken: task.run.edges[`${edge.from}:${edge.on}`] ?? 0 })),
    endReached: task.run.endReached,
    ended: runEnded(task.run),
    orchestrator: agentInfo(cards.find(card => card.role === 'orchestrator')),
  }
}

const agentInfo = card => (card ? { state: card.state, model: card.model, effort: card.effort ?? null, context: card.context, contextWindow: card.contextWindow } : null)

/** One task, short: for lists. */
export function taskSummary(task, events, live) {
  const abandoned = events.some(event => event.type === 'task.abandoned')
  const done = task.phase === 'done'
  const names = byName(live)
  // The user has to act: a worker waits on a prompt, or a loop reached its limit and only they can go on.
  const waiting =
    !done &&
    (Object.values(task.agents ?? {}).some(agent => names.get(agent.name)?.agent_status === 'blocked') || handedOff(task).some(([, step]) => step.reason?.startsWith('limit')))
  const status = done ? (abandoned ? 'abandoned' : 'done') : waiting ? 'needs-you' : 'running'
  const end = done ? finishedAt(events) : null
  const goal = requirementsGoal(task)
  return {
    id: task.id,
    slug: task.slug,
    title: titleOf(goal) ?? task.slug,
    goal,
    status,
    phase: task.phase,
    round: task.round,
    branch: task.worktrees?.[0]?.branch ?? null,
    base: task.worktrees?.[0]?.base?.branch ?? null,
    // The earlier task this one adds to, or the branch when it was a plain one.
    continues: task.continues ? (task.continues.slug ?? task.continues.branch) : null,
    startedAt: task.createdAt,
    finishedAt: end,
    elapsedMs: Date.parse(end ?? new Date().toISOString()) - Date.parse(task.createdAt),
  }
}

const STATES = { working: 'running', blocked: 'needs-you', idle: 'idle', done: 'done' }

/** The orchestrator's sessions: one per start or /clear, recorded at task creation and by the SessionStart hook. */
const orchestratorSessions = (events, task, live) => {
  const sessions = events.filter(event => event.type === 'orchestrator.session').map(event => event.data.session)
  const current = task && (live ?? []).find(agent => agent.pane_id === task.orchestratorPane)?.agent_session?.value
  if (current && task.phase !== 'done') sessions.push(current)
  return [...new Set(sessions.filter(Boolean))]
}

/**
 * The model's context window. Claude Code gives every plan, Pro included, the full 1M window on the
 * models that have one: the 5 family and Opus or Sonnet 4.6 and later. A "[1m]" model name asks for it
 * on older ones. Anything seen above the table's figure means the session had the larger window.
 */
export function windowFor(model, context = 0) {
  const name = model ?? ''
  const large = /\[1m\]$/i.test(name) || /^claude-(fable|mythos|opus|sonnet|haiku)-5/.test(name) || /^claude-(opus|sonnet)-4-([6-9]|\d\d)/.test(name)
  const size = large ? 1000000 : 200000
  return context > size ? 1000000 : size
}

function agentCards(task, events, live, tokens, config, styles) {
  const names = byName(live)
  const activity = readLines(join(task.taskDir, 'activity.jsonl'))
  const done = task.phase === 'done'
  const team = teamOf(task)
  // The orchestrator, then the task's agent steps: those its workflow runs, and any that already ran.
  const steps = Object.keys(team).filter(id => !task.run || task.run.steps[id] || task.agents?.[id])
  const roles = task.run || hasTeam(task) ? ['orchestrator', ...steps] : AGENT_ROLES.filter(role => role !== 'qa' || task.qa !== false)
  return roles.map(role => {
    const known = role === 'orchestrator' ? null : task.agents?.[role]
    const herdr = role === 'orchestrator' ? (live ?? []).find(agent => agent.pane_id === task.orchestratorPane) : known && names.get(known.name)
    let state
    if (role !== 'orchestrator' && !known) state = 'not-started'
    else if (done) state = 'done'
    else if (herdr) state = STATES[herdr.agent_status] ?? 'idle'
    else if (role === 'orchestrator' || live === null) state = 'stopped'
    else state = 'error'
    const sessions = role === 'orchestrator' ? orchestratorSessions(events, task, live) : [known?.session].filter(Boolean)
    const found = sessions.map(session => tokens.session(session)).filter(Boolean)
    const usage = found.reduce((sum, item) => addUsage(sum, item.usage), emptyUsage())
    const latest = found.sort((a, b) => (a.at ?? '').localeCompare(b.at ?? '')).at(-1)
    const calls = activity.filter(entry => entry.role === role).length
    const stepN = role === 'orchestrator' ? task.steps?.find(step => step.owner === 'orchestrator' && step.status === 'active')?.n : known?.step
    const step = task.steps?.find(item => item.n === stepN) ?? null
    return {
      role,
      label: labelOf(styles, role),
      name: herdr?.name ?? known?.name ?? null,
      state,
      model: latest?.model ?? (role === 'orchestrator' ? null : team[role]?.stepModel ?? team[role]?.model ?? null),
      effort: role === 'orchestrator' ? null : team[role]?.stepEffort ?? team[role]?.effort ?? 'high',
      step: step ? { n: step.n, text: step.text, status: step.status } : null,
      calls,
      usage,
      context: latest?.context ?? 0,
      contextWindow: latest ? windowFor(latest.model, latest.context) : null,
    }
  })
}

const STEP_WORD = { todo: 'to do', active: 'in progress', done: 'done', failed: 'failed' }

/** A sentence for each event worth showing. Agent-written text stays plain text. */
function feedLine(event, styles) {
  const d = event.data ?? {}
  const label = id => labelOf(styles, id)
  switch (event.type) {
    case 'step.outcome':
      if (d.intake) return null
      if (d.step === 'spec-approval') return ['orchestrator', d.outcome === 'approved' ? 'the user approved the spec' : 'the user asked for changes to the spec']
      if (d.step === 'approval') return ['orchestrator', d.outcome === 'approved' ? 'the user approved the plan' : d.outcome === 'change-spec' ? 'the user asked for changes to the spec, when they saw the plan' : 'the user asked for changes to the plan']
      if (d.by === 'user') return [d.step, `goes on as "${d.outcome}", the user's decision`]
      if (d.to?.[0] === 'spec-approval') return [d.step, 'wrote the spec: it waits for the user\'s approval']
      if (d.to?.[0] === 'approval') return [d.step, 'wrote the plan: it waits for the user\'s approval']
      return [d.step, d.to?.[0] === 'orchestrator' ? `reported "${d.outcome}"` : `reported "${d.outcome}" → ${d.to.map(target => (target === 'end' ? 'the end' : label(target))).join(', ')}`]
    case 'step.handed_off':
      return [d.step, d.stop ? 'was handed to the orchestrator too many times: the task stops here' : `went to the orchestrator (${d.reason})`]
    case 'step.resumed':
      return ['orchestrator', `sent ${label(d.step)} back to work${d.note ? `: ${d.note}` : ''}`]
    case 'edge.limit':
      return [d.step, 'reached its loop limit: the user decides how to go on']
    case 'task.created':
      return ['orchestrator', 'started the task']
    case 'plan.approved':
      return ['orchestrator', d.steps ? `got the plan approved, with ${d.steps} steps` : 'got the plan approved']
    case 'team.started':
      return ['orchestrator', 'started the team']
    case 'agent.started':
      return [d.role, 'joined']
    case 'agent.asked':
      return [d.role, 'was given a brief']
    case 'agent.finished':
      return [d.role, 'reported back']
    case 'agent.blocked':
      return [d.role, 'is waiting on a prompt']
    case 'agent.answered':
      return ['orchestrator', `answered ${label(d.role)}'s prompt: ${d.label}`]
    case 'agent.timeout':
      return [d.role, 'took longer than its time limit']
    case 'step.status':
      return [d.owner, `step ${d.n}, ${d.text}: ${STEP_WORD[d.status] ?? d.status}`]
    case 'verify.finished':
      return ['orchestrator', d.baseline ? `ran the baseline: ${d.passed ? 'passed' : 'failing'}` : d.passed ? `tests passed in round ${d.round}` : d.accepted ? `tests accepted as known failures in round ${d.round}` : `tests failed in round ${d.round}`]
    case 'task.round':
      return ['orchestrator', `started fix round ${d.round}`]
    case 'task.phase':
      return ['orchestrator', `moved to ${d.to}`]
    case 'server.started':
      return ['qa', `started the ${d.repo} server`]
    case 'server.failed':
      return ['qa', `couldn't start the ${d.repo} server`]
    case 'policy.denied':
      return [d.role, `was refused: ${d.reason}`]
    case 'worktree.finished':
      return ['orchestrator', d.results.map(result => (result.committed ? `committed to branch ${result.branch}` : `left branch ${result.branch} empty`)).join(', ')]
    case 'task.abandoned':
      return ['orchestrator', 'abandoned the task']
    default:
      return null
  }
}

function feed(events, styles) {
  return events
    .flatMap(event => {
      const line = feedLine(event, styles)
      return line ? [{ at: event.t, role: line[0] ?? 'orchestrator', label: labelOf(styles, line[0] ?? 'orchestrator'), text: line[1] }] : []
    })
    .reverse()
}

function alerts(task, events, cards) {
  const list = []
  for (const card of cards) {
    if (card.state === 'needs-you') list.push({ kind: 'warning', word: 'Needs you:', text: `${card.label} is waiting on a prompt in its pane.` })
    if (card.state === 'error') list.push({ kind: 'danger', word: 'Error:', text: `${card.label} is no longer running, but the task is still open.` })
  }
  const verify = task.verify
  if (verify && verify.round === task.round && !verify.baseline && !verify.passed && !verify.accepted) {
    list.push({ kind: 'danger', word: 'Error:', text: `Tests failed in round ${task.round}.` })
  }
  if (events.some(event => event.type === 'task.round_limit')) list.push({ kind: 'danger', word: 'Error:', text: 'The fix round limit was reached.' })
  for (const [id, step] of handedOff(task)) {
    const who = cards.find(card => card.role === id)?.label ?? id
    if (step.reason?.startsWith('limit')) list.push({ kind: 'warning', word: 'Needs you:', text: `${who} reached a loop limit. Only you can decide how to go on: tell the orchestrator.` })
    else list.push({ kind: 'warning', word: 'With the orchestrator:', text: `${who} handed its work over (${step.reason}).` })
  }
  const waiting = task.phase !== 'done' ? waitingApproval(task.run) : null
  if (waiting) list.push({ kind: 'warning', word: 'Needs you:', text: `The ${waiting === 'spec-approval' ? 'spec' : 'plan'} is ready for your approval, in the orchestrator’s terminal.` })
  const lastCommitFailure = events.findLast(event => event.type === 'worktree.commit_failed')
  if (lastCommitFailure && task.phase !== 'done') list.push({ kind: 'danger', word: 'Error:', text: 'The final commit failed. A git hook may have refused it.' })
  return list
}

/**
 * Tasks finished before enki marked these steps itself: the scout's step was done before the plan was
 * approved, and the orchestrator's own steps are done once the task finished.
 */
function shownStatus(step, task, events) {
  if (step.status === 'done' || step.status === 'failed') return step.status
  if (step.owner === 'scout' && events.some(event => event.type === 'agent.finished' && event.data.role === 'scout')) return 'done'
  if (step.owner === 'orchestrator' && task.phase === 'done' && !events.some(event => event.type === 'task.abandoned')) return 'done'
  // A test run's own step, from before enki moved those itself: done if that run last passed.
  if (task.run?.steps?.[step.owner]?.outcome === 'pass' && readWorkflowNode(task, step.owner)?.kind === 'verify') return 'done'
  return step.status
}

/** One step of a task's own copy of its workflow, or null. */
function readWorkflowNode(task, id) {
  try {
    return readWorkflowSnapshot(task.taskDir).nodes.find(node => node.id === id) ?? null
  } catch {
    return null
  }
}

function readTask(root, id) {
  return listTasks(root).find(task => task.id === id) ?? null
}

const PHASE_NOW = { baseline: 'Running the baseline tests', notes: 'Updating the codebase map', reporting: 'Writing the report' }

/**
 * What the task is doing now. The phase alone stays "coding" from the baseline to the notes, so a
 * running workflow says which of its steps are at work, from the run and herdr's live states.
 */
function nowLine(task, cards, styles) {
  if (task.phase === 'done') return null
  if (!task.run || ['baseline', 'notes', 'reporting'].includes(task.phase)) return PHASE_NOW[task.phase] ?? `Phase: ${task.phase}`
  const waiting = waitingApproval(task.run)
  if (waiting) return `Waiting for your approval of the ${waiting === 'spec-approval' ? 'spec' : 'plan'}`
  // A running step whose agent is idle has finished: the orchestrator hasn't read its report yet.
  // Without herdr (stopped) or an agent (a test run), enki's own record is all there is.
  const working = Object.entries(task.run.steps)
    .filter(([id, step]) => step.status === 'running' && ['running', 'needs-you', 'stopped', undefined].includes(cards.find(card => card.role === id)?.state))
    .map(([id]) => (readWorkflowNode(task, id)?.kind === 'verify' ? 'Tests' : labelOf(styles, id)))
  if (working.length) return `Working: ${working.join(', ')}`
  const handed = handedOff(task).map(([id]) => labelOf(styles, id))
  if (handed.length) return `With the orchestrator: ${handed.join(', ')}`
  return 'Waiting on the orchestrator'
}

/** Everything for the task view. */
export function taskDetail(project, taskId, live, tokens) {
  const task = readTask(project.root, taskId)
  if (!task) return null
  const events = readEvents(task.taskDir)
  let config = null
  try {
    config = loadProjectConfig(project.root)
  } catch {
    // An invalid config still shows the task, without the configured models.
  }
  const styles = stepStyles(task)
  const cards = agentCards(task, events, live, tokens, config, styles)
  const steps = (task.steps ?? []).map(step => ({ ...step, status: shownStatus(step, task, events), label: labelOf(styles, step.owner) }))
  return {
    ...taskSummary(task, events, live),
    now: nowLine(task, cards, styles),
    project: { id: project.id, name: project.name },
    agents: cards,
    roles: styles,
    workflow: workflowView(task, styles, cards),
    steps,
    feed: feed(events, styles),
    alerts: alerts(task, events, cards),
    stats: {
      active: cards.filter(card => card.state === 'running').length,
      agents: cards.filter(card => card.state !== 'not-started').length,
      usage: cards.reduce((sum, card) => addUsage(sum, card.usage), emptyUsage()),
      stepsDone: steps.filter(step => step.status === 'done').length,
      steps: steps.length,
    },
  }
}

const dayKey = date => date.toLocaleDateString('sv-SE')

/** Each repo's checked-out branch, for the project header. */
function repoBranches(project) {
  try {
    return loadProjectConfig(project.root).repos.map(repo => {
      const dir = join(project.root, repo.path)
      return { name: repo.name, branch: existsSync(dir) ? git(dir, ['branch', '--show-current'], { allowFail: true }) || null : null }
    })
  } catch {
    return []
  }
}

/** The Map page: each repo's codebase map on its checked-out branch, as a graph. */
export function projectMap(project) {
  const repos = loadProjectConfig(project.root).repos.map(repo => ({ name: repo.name, files: readMainMemoryTree(project.root, repo, 'map') }))
  return { name: project.name, branches: repoBranches(project), ...mapGraph(project.name, repos) }
}

/** Everything for the project view: tasks, a year of finished tasks, 90 days of usage by agent type. */
export function projectDetail(project, live, tokens) {
  const tasks = listTasks(project.root)
  const withEvents = tasks.map(task => ({ task, events: readEvents(task.taskDir) }))
  const sessionsOf = ({ task, events }) => [
    ...orchestratorSessions(events, task, live).map(session => ['orchestrator', session]),
    // By agent type, not step: a step's id can mean another agent in another task.
    ...Object.entries(task.agents ?? {}).filter(([, agent]) => agent.session).map(([step, agent]) => [teamOf(task)[step] ? typeOf(teamOf(task)[step]) : step, agent.session]),
  ]
  const summaries = withEvents
    .map(item => ({ ...taskSummary(item.task, item.events, live), usage: sessionsOf(item).reduce((sum, [, session]) => addUsage(sum, tokens.session(session)?.usage), emptyUsage()) }))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  const names = byName(live)
  const agentsWorking = withEvents
    .filter(({ task }) => task.phase !== 'done')
    .reduce((sum, { task }) => sum + Object.values(task.agents ?? {}).filter(agent => names.get(agent.name)?.agent_status === 'working').length, 0)

  const finished = {}
  for (const summary of summaries) {
    if (summary.status !== 'done' || !summary.finishedAt) continue
    const key = dayKey(new Date(summary.finishedAt))
    finished[key] = (finished[key] ?? 0) + 1
  }
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const start = new Date(today)
  start.setDate(start.getDate() - 52 * 7 - today.getDay())
  const heatmap = []
  for (let i = 0; i < 53 * 7; i++) {
    const date = new Date(start)
    date.setDate(start.getDate() + i)
    const key = dayKey(date)
    heatmap.push({ day: key, count: finished[key] ?? 0, future: date > today })
  }

  const byDay = {}
  for (const item of withEvents) {
    for (const [role, session] of sessionsOf(item)) {
      for (const row of tokens.daily(session)) {
        byDay[row.day] ??= {}
        byDay[row.day][role] = addUsage(byDay[row.day][role] ?? emptyUsage(), row.usage)
      }
    }
  }
  const tokensByDay = []
  for (let i = 89; i >= 0; i--) {
    const date = new Date(today)
    date.setDate(today.getDate() - i)
    const key = dayKey(date)
    tokensByDay.push({ day: key, roles: byDay[key] ?? {} })
  }

  return {
    id: project.id,
    name: project.name,
    root: project.root,
    tasks: summaries,
    agentsWorking,
    heatmap,
    tokensByDay,
    // Every agent type any task used, for the chart's colors and labels.
    roles: Object.assign({}, ...withEvents.map(({ task }) => typeStyles(task))),
    repos: repoBranches(project),
  }
}

/** The sidebar's project list, with counts. */
export function projectList(live) {
  return projects().map(project => {
    const summaries = listTasks(project.root).map(task => taskSummary(task, readEvents(task.taskDir), live))
    return {
      id: project.id,
      name: project.name,
      running: summaries.filter(summary => summary.status === 'running').length,
      needsYou: summaries.filter(summary => summary.status === 'needs-you').length,
      total: summaries.length,
      tasks: summaries.sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
    }
  })
}

/** Cheap to compute every two seconds: changes whenever anything the page shows could change. */
export function fingerprint(live, tokens) {
  const parts = [JSON.stringify((live ?? []).map(agent => [agent.name, agent.pane_id, agent.agent_status]))]
  const registry = join(enkiHome(), 'projects.json')
  if (existsSync(registry)) parts.push(statSync(registry).mtimeMs)
  let open = 0
  for (const project of projects()) {
    for (const task of listTasks(project.root)) {
      if (task.phase !== 'done') open += 1
      for (const file of ['state.json', 'events.jsonl', 'activity.jsonl']) {
        const path = join(task.taskDir, file)
        if (existsSync(path)) parts.push(statSync(path).mtimeMs)
      }
      if (task.phase !== 'done') {
        for (const agent of Object.values(task.agents ?? {})) parts.push(tokens.size(agent.session))
        for (const session of orchestratorSessions(readEvents(task.taskDir), task, live)) parts.push(tokens.size(session))
      }
    }
  }
  return { key: parts.join('|'), open }
}
