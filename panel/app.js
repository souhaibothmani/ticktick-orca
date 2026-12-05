// The TickTick panel: plain DOM in Orca's sandboxed frame. It talks only to the plugin's own
// worker (`orca.plugin.request` / `orca.plugin.on`), which is the part that calls TickTick.
// Screens: Connect -> Lists -> Tasks -> Task, with a back button.
import {
  PRIORITY,
  dueKey,
  dueLabel,
  fieldsOf,
  followTask,
  parseDue,
  patchOf,
  shortDate,
  splitName,
  tasksOf,
  touched,
  keptState,
  copyTextOf,
  toTickDate,
  FIELDS
} from './logic.js'
import { keep, kept, keptLoaded, loadKept, onKeptLate } from './keep.js'
import { installAccents } from './accent.js'

const orca = window.orca
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone

// ---------- icons (lucide paths, drawn inline: the frame has no network) ----------

const ICONS = {
  back: '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>',
  refresh:
    '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  calendar: '<rect width="18" height="18" x="3" y="4" rx="2"/><path d="M16 2v4"/><path d="M8 2v4"/><path d="M3 10h18"/>',
  flag: '<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><path d="M4 22v-7"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>',
  chevron: '<path d="m9 18 6-6-6-6"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  alert: '<circle cx="12" cy="12" r="10"/><path d="M12 8v4"/><path d="M12 16h.01"/>',
  note: '<path d="M15 12h-5"/><path d="M15 8h-5"/><path d="M19 17V5a2 2 0 0 0-2-2H4"/><path d="M8 21h12a2 2 0 0 0 2-2v-1a1 1 0 0 0-1-1H11a1 1 0 0 0-1 1v1a2 2 0 1 1-4 0V5a2 2 0 1 0-4 0v2a1 1 0 0 0 1 1h3"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  repeat: '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>'
}

function icon(name, cls) {
  const span = document.createElement('span')
  span.innerHTML = `<svg viewBox="0 0 24 24"${cls ? ` class="${cls}"` : ''}>${ICONS[name]}</svg>`
  return span.firstChild
}

// ---------- tiny DOM helper ----------

/**
 * h('div', { class, key, keep, onclick, ...attrs }, ...children). `key` lets render() keep focus;
 * `keep` (with a key) keeps the very same element across renders on the same screen, so a text
 * field keeps its height, scroll, undo history and an IME composition while the page redraws.
 */
function h(tag, props, ...children) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue
    if (k === 'class') el.className = v
    else if (k === 'key') el.dataset.k = v
    else if (k === 'keep') el.dataset.keep = ''
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else if (k === 'value') el.value = v
    else if (k === 'disabled') el.disabled = true
    else el.setAttribute(k, v === true ? '' : v)
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue
    el.append(typeof c === 'string' ? document.createTextNode(c) : c)
  }
  return el
}

// ---------- state ----------

const S = {
  auth: null,
  data: null,
  /** Set from the kept screen once it is loaded (see start). */
  nav: { screen: 'lists' },
  pending: 0,
  error: null,
  /**
   * A restored draft waits for a fresh read before anything is sent: { taskId, base }, with
   * TickTick's value each restored field was typed over.
   */
  waitFresh: null,
  /** The first load of a restored screen failed: its loading screen offers Refresh. */
  restoreFailed: false,
  /** The task whose tick waits for "Complete" or "Cancel". */
  confirmTick: null,
  /** Completed tasks of the open list, loaded when its section opens. */
  done: null,
  doneOpen: false,
  doneFailed: false,
  /** The task page: what is typed, saved by itself a moment after typing stops. */
  draft: null,
  saveState: 'saved',
  deleteArmed: false,
  menu: null,
  /** The copy button that just copied (its key): it shows a check for a moment. */
  copied: null,
  /** What is typed in "Add task", kept across redraws; `adding` while it is being created. */
  newTitle: '',
  adding: false,
  /** The sign-in: what is typed (client ID and secret), and the flow on its way ({ flowId, url, paste }). */
  signin: { clientId: '', clientSecret: '', flow: null, editApp: false, token: '', tokenOpen: false }
}

function go(nav) {
  S.nav = nav
  S.menu = null
  keep('nav', nav)
  render()
}

// ---------- kept across panel switches (keep.js) ----------
// 'nav': { screen, list?, taskId? }. 'drafts': { 'task:<id>': { at, fields: { title?, ... },
// base: { title?, ... } }, 'add:<list>': { at, text } }: only what TickTick does not have yet.
// `base` is TickTick's value each field was typed over: a kept field is sent only over that value.

const MAX_DRAFTS = 30
const MAX_TEXT = 20_000
/** All drafts together stay under this many characters (keep.js refuses the whole state past 400,000). */
const MAX_DRAFT_CHARS = 300_000
/** A draft older than a day is dropped: what it was typed over is likely gone. */
const DRAFT_MS = 24 * 60 * 60 * 1000
const DROPPED = 'Unsaved edit dropped: the task changed in TickTick.'

/** The kept screen, when it has the shape this panel writes. */
function keptNav() {
  const nav = kept('nav')
  if (!nav || typeof nav !== 'object' || typeof nav.list !== 'string') return { screen: 'lists' }
  if (nav.screen === 'tasks') return { screen: 'tasks', list: nav.list }
  if (nav.screen === 'task' && typeof nav.taskId === 'string') return { screen: 'task', list: nav.list, taskId: nav.taskId }
  return { screen: 'lists' }
}

/**
 * Draft changes made before the stored parts came in (a slow or failing storage): id -> draft, or
 * null for a removal. Writing the drafts then would wipe the saved ones, so they wait here and go
 * on top of the stored drafts when those come in (mergeEarly).
 */
let early = null
/** Per task draft in `early`: the fields changed this session. Only those replace the stored ones. */
const earlyFields = new Map()
/** The stored drafts are in and the early changes merged into them: drafts are written from now. */
let draftsReady = false

/** The kept drafts younger than a day, with the early changes on top. */
function keptDrafts() {
  const d = kept('drafts')
  const all = d && typeof d === 'object' && !Array.isArray(d) ? { ...d } : {}
  if (early) for (const [id, v] of Object.entries(early)) v === null ? delete all[id] : (all[id] = v)
  const since = Date.now() - DRAFT_MS
  return Object.fromEntries(Object.entries(all).filter(([, v]) => v && typeof v === 'object' && v.at > since))
}

/**
 * The stored drafts are in: the early changes go on top of them and are written. Runs right after
 * loadKept(), or from keep.js in the same task the late parts come in (no key or click between).
 */
function mergeEarly() {
  const pending = early
  early = null
  draftsReady = true
  if (!pending) return
  const d = kept('drafts')
  const all = d && typeof d === 'object' && !Array.isArray(d) ? { ...d } : {}
  for (const [id, v] of Object.entries(pending)) {
    const stored = all[id]
    if (id.startsWith('task:') && stored?.fields && typeof stored.fields === 'object' && stored.base && typeof stored.base === 'object') {
      // Field by field: a stored field not changed this session stays (checked against TickTick
      // on the next open, as usual).
      const fields = { ...stored.fields }
      const base = { ...stored.base }
      for (const f of earlyFields.get(id) ?? []) {
        delete fields[f]
        delete base[f]
      }
      if (v) {
        Object.assign(fields, v.fields)
        Object.assign(base, v.base)
      }
      if (Object.keys(fields).length) all[id] = { at: v?.at ?? stored.at, fields, base }
      else delete all[id]
    } else v === null ? delete all[id] : (all[id] = v)
  }
  earlyFields.clear()
  keepDrafts(all)
}
onKeptLate(mergeEarly)

/** Writes the drafts; past 30 or 300,000 characters, the oldest go. */
function keepDrafts(all) {
  const ids = Object.keys(all).sort((a, b) => (all[b].at || 0) - (all[a].at || 0))
  for (const old of ids.slice(MAX_DRAFTS)) delete all[old]
  for (const old of ids.slice(0, MAX_DRAFTS).reverse()) {
    if (JSON.stringify(all).length < MAX_DRAFT_CHARS) break
    delete all[old]
  }
  keep('drafts', Object.keys(all).length ? all : undefined)
}

/** Sets one draft (undefined drops it). */
function keepDraft(id, value) {
  if (!draftsReady) {
    // A removal only for a draft changed this session: the stored one was never shown (tasks
    // gone in TickTick are dropped by pruneDrafts).
    if (value === undefined && !(early && id in early)) return
    early = { ...early, [id]: value === undefined ? null : { ...value, at: Date.now() } }
    if (id.startsWith('task:') && value) earlyFields.set(id, new Set([...(earlyFields.get(id) ?? []), ...Object.keys(value.fields)]))
    return
  }
  const all = keptDrafts()
  if (value === undefined) {
    if (!(id in all)) return
    delete all[id]
  } else all[id] = { ...value, at: Date.now() }
  keepDrafts(all)
}

/**
 * Drops the drafts of tasks and lists a fresh read does not have (completed or deleted outside
 * Orca, or another account after a new sign-in), and the ones older than a day.
 */
function pruneDrafts() {
  // Not before the stored drafts are in: the next fresh read prunes them.
  if (!S.data || !draftsReady) return
  const tasks = new Set(S.data.tasks.map((t) => t.id))
  const lists = new Set(S.data.projects.map((p) => p.id))
  const stored = kept('drafts')
  const all = keptDrafts()
  for (const id of Object.keys(all)) {
    const ref = id.slice(id.indexOf(':') + 1)
    if (id.startsWith('task:') ? !tasks.has(ref) : !lists.has(ref)) delete all[id]
  }
  if (stored && typeof stored === 'object' && Object.keys(stored).length !== Object.keys(all).length) keepDrafts(all)
}

/** What "Add task" held for a list. */
function keptAdd(list) {
  const text = keptDrafts()[`add:${list}`]?.text
  return typeof text === 'string' ? text : ''
}

function keepAdd(list, text) {
  keepDraft(`add:${list}`, text && text.length <= MAX_TEXT ? { text } : undefined)
}

/**
 * The open task's fields that TickTick does not have yet. A field longer than 20,000 characters
 * is not kept: a cut text would be saved over the real one.
 */
function keepTaskDraft() {
  const d = S.draft
  if (!d) return
  const fields = {}
  const base = {}
  for (const f of FIELDS)
    if (touched(d, f) && d[f].length <= MAX_TEXT) {
      fields[f] = d[f]
      // While a restored field waits for a fresh read, its base stays the one it was typed over.
      base[f] = S.waitFresh?.taskId === d.taskId && f in S.waitFresh.base ? S.waitFresh.base[f] : d.base[f]
    }
  keepDraft(`task:${d.taskId}`, Object.keys(fields).length ? { fields, base } : undefined)
}

/**
 * The task page's draft: TickTick's fields, with the kept unsaved ones on top unless TickTick has
 * them already. `base` holds the values they were typed over (the kept fields). A field TickTick
 * shows a third value for is kept too, locked: this copy can be the worker's older cache, and
 * followOpen decides on the fresh read.
 */
function draftOf(task) {
  const now = fieldsOf(task)
  const draft = { ...now, taskId: task.id, base: now }
  const base = {}
  const k = keptDrafts()[`task:${task.id}`]
  if (k && typeof k.fields === 'object' && k.fields && typeof k.base === 'object' && k.base)
    for (const f of FIELDS) {
      const value = k.fields[f]
      if (typeof value !== 'string' || typeof k.base[f] !== 'string') continue
      if (keptState(f, value, k.base[f], now[f]) === 'saved') continue
      draft[f] = value
      base[f] = k.base[f]
    }
  return { draft, base }
}

/**
 * The open task as TickTick has it now (a fresh read, a save's answer, another panel's save): the
 * restored fields go through the kept-edit check again, then the draft follows the task. The
 * restored edits wait for the typing pause only from here.
 */
function followOpen(task, fresh) {
  const wait = S.waitFresh
  const settle = fresh && wait?.taskId === task.id
  if (settle) {
    const now = fieldsOf(task)
    const d = { ...S.draft, base: { ...S.draft.base } }
    for (const f of Object.keys(wait.base)) {
      const state = keptState(f, d[f], wait.base[f], now[f])
      if (state !== 'keep') d[f] = now[f]
      d.base[f] = now[f]
      if (state === 'changed') S.error = DROPPED
    }
    S.draft = d
    S.waitFresh = null
    // The fields were readonly: the one with the cursor shows the draft too, so it takes the new value.
    setAll = true
  }
  S.draft = followTask(S.draft, task)
  keepTaskDraft()
  if (settle) {
    clearTimeout(saveTimer)
    const { patch, held } = patchOf(S.draft, task, ZONE)
    setSaveState(patch ? 'pending' : held ? 'invalid' : 'saved')
    if (patch) saveTimer = setTimeout(() => void flush(), 2500)
  }
}

const busy = () => S.pending > 0

/** A list name as nodes: its leading emoji in its own span, with space before the text. */
function nameNodes(name) {
  const { emoji, text } = splitName(name)
  return emoji ? [h('span', { class: 'emoji', 'aria-hidden': 'true' }, emoji), text] : [text]
}

function listName(list) {
  return nameNodes(S.data?.projects.find((p) => p.id === list)?.name ?? 'Tasks')
}

// ---------- worker calls ----------

let lastCode
let reloadWanted = false
async function run(work, quiet = false) {
  S.pending += 1
  if (!quiet) S.error = null
  lastCode = undefined
  let stale = false
  render()
  try {
    return await work()
  } catch (e) {
    lastCode = e && e.code
    // The saved app stays known: the Connect screen offers it.
    if (lastCode === 'not_permitted') S.auth = { connected: false, storedIn: null, app: S.auth?.app ?? null }
    // The task changed in TickTick meanwhile: reload once. Task calls answer `conflict`, and a
    // load that read the account before a reconnect; the next reload reads the current one.
    if (lastCode === 'conflict') stale = true
    if (!quiet || !S.error) S.error = (e && e.message) || String(e)
    return undefined
  } finally {
    S.pending -= 1
    render()
    // A reload that landed while a change was on its way is taken now, after the change.
    if (S.pending === 0 && reloadWanted && !stale) {
      reloadWanted = false
      setTimeout(() => void load(false, true, true), 0)
    }
    // Next tick: the caller must read `lastCode` before the reload resets it.
    if (stale) setTimeout(() => void load(true, true), 0)
  }
}

const request = (name, input) => orca.plugin.request(name, input)

/**
 * `news`: the answer is TickTick's copy now (a fresh read, or the worker's copy right after another
 * panel reloaded), not a cache that may be older than what was kept.
 */
async function load(fresh = false, quiet = false, news = fresh) {
  const answer = await run(() => request('data.load', { fresh }), quiet)
  if (!answer) {
    if (restoring) S.restoreFailed = true
    // A restored draft that could not be checked stays unsent and locked; Refresh tries again.
    if (S.waitFresh && S.waitFresh.taskId === S.draft?.taskId) setSaveState('failed')
    render()
    return
  }
  S.restoreFailed = false
  S.data = answer
  const open = S.draft && answer.tasks.find((t) => t.id === S.draft.taskId)
  if (open) followOpen(open, news)
  else if (news && S.waitFresh) S.waitFresh = null
  if (news) pruneDrafts()
  if (restoring) {
    restoring = false
    if (restoreOpen()) return
  }
  render()
}

/** The next render sets every kept field's value, the focused one too (see followOpen). */
let setAll = false

/** Set at start when the kept screen needs the lists to open; cleared by the first load. */
let restoring = false

/**
 * Opens the kept list or task now that the lists are in. A list that is gone falls back to the
 * lists, a task that is gone to its list. True when it rendered.
 */
function restoreOpen() {
  const n = S.nav
  if (n.screen === 'lists') return false
  if (!S.data.projects.some((p) => p.id === n.list)) {
    go({ screen: 'lists' })
    return true
  }
  if (n.screen !== 'task') return false
  const task = S.data.tasks.find((t) => t.id === n.taskId)
  // Its draft stays: this can be the worker's older copy, and pruneDrafts drops it on a fresh read.
  if (!task) {
    go({ screen: 'tasks', list: n.list })
    return true
  }
  startDraft(task)
  render()
  return true
}

/** A task the worker answered or announced: in the lists if open, out if done. */
function applyTask(task) {
  if (S.draft && S.draft.taskId === task.id && task.status === 0) followOpen(task, true)
  if (S.data) {
    const rest = S.data.tasks.filter((t) => t.id !== task.id)
    S.data = { ...S.data, tasks: task.status === 0 ? [...rest, task] : rest }
  }
  if (S.done && task.status === 0) S.done = { ...S.done, tasks: S.done.tasks.filter((t) => t.id !== task.id) }
  render()
}

function applyRemoved(id) {
  keepDraft(`task:${id}`, undefined)
  if (S.data) S.data = { ...S.data, tasks: S.data.tasks.filter((t) => t.id !== id) }
  render()
}

async function connect(token) {
  const answer = await run(() => request('auth.connect', { token }))
  if (!answer) return
  S.signin.token = ''
  S.auth = answer
  go({ screen: 'lists' })
  await load(true)
}

/** The redirect address the TickTick app must have, exactly (src/oauth.ts REDIRECT). */
const REDIRECT = 'http://localhost:47914/'

/** Opens TickTick's consent page; the worker waits for the browser to come back. */
async function signIn() {
  // Enter in a field while a start is on its way does nothing (the button is off too).
  if (busy()) return
  const si = S.signin
  const answer = await run(() => request('auth.start', { clientId: si.clientId, clientSecret: si.clientSecret }))
  if (!answer) return
  si.clientSecret = ''
  si.editApp = false
  si.flow = { flowId: answer.flowId, url: answer.url, paste: '', listening: answer.listening }
  render()
  const opened = await orca.shell?.openExternal(answer.url).catch(() => null)
  if (opened && opened.opened === false) S.error = 'The browser did not open. Use "Open the browser again".'
  render()
}

async function finishSignIn() {
  const f = S.signin.flow
  if (!f || !f.paste.trim()) return
  const answer = await run(() => request('auth.finish', { flowId: f.flowId, redirect: f.paste }))
  if (answer) signedIn(answer)
}

async function signedIn(answer) {
  if (answer) S.auth = answer
  S.signin.flow = null
  go({ screen: 'lists' })
  await load(true)
}

/** The browser's consent page again; a refusal shows the same note as at the start. */
async function reopenBrowser(url) {
  const opened = await orca.shell?.openExternal(url).catch(() => null)
  if (opened && opened.opened === false) {
    S.error = 'The browser did not open. Try again.'
    render()
  }
}

function cancelSignIn() {
  S.signin.flow = null
  void request('auth.cancel').catch(() => undefined)
  render()
}

async function forgetApp() {
  const answer = await run(() => request('auth.forgetApp'))
  if (!answer) return
  S.auth = answer
  S.signin.editApp = true
  render()
}

async function disconnect() {
  const answer = await run(() => request('auth.disconnect'))
  if (!answer) return
  S.auth = answer
  S.data = null
  S.done = null
  // Drafts belong to the account that is gone.
  early = null
  earlyFields.clear()
  keep('drafts', undefined)
  S.newTitle = ''
  render()
}

function openList(list) {
  S.confirmTick = null
  S.done = null
  S.doneOpen = false
  S.doneFailed = false
  S.newTitle = keptAdd(list)
  go({ screen: 'tasks', list })
}

async function addTask(list) {
  const title = S.newTitle.trim()
  // A second Enter while the first is on its way does nothing (the field stays usable).
  if (!title || S.adding) return
  S.adding = true
  try {
    const answer = await run(() => request('task.create', { title, projectId: list }))
    if (!answer) return
    // Cleared only now: a failed create keeps what was typed.
    if (S.newTitle.trim() === title) {
      S.newTitle = ''
      keepAdd(list, '')
    }
    const add = document.querySelector('[data-k="add"]')
    if (add) add.value = S.newTitle
    applyTask(answer.task)
  } finally {
    S.adding = false
  }
}

async function complete(task) {
  S.confirmTick = null
  applyRemoved(task.id)
  const ref = task.repeatFlag ? { id: task.id, projectId: task.projectId, repeats: true } : { id: task.id, projectId: task.projectId }
  const answer = await run(() => request('task.complete', ref))
  if (!answer) {
    // Put back only this row, unless TickTick says the task is gone.
    if (lastCode !== 'conflict' && !S.data?.tasks.some((t) => t.id === task.id)) applyTask(task)
    return
  }
  // A repeating task comes back with its next date.
  if (answer.task) return applyTask(answer.task)
  if (S.done && S.done.list === task.projectId) {
    const finished = { ...task, status: 2, completedTime: new Date().toISOString() }
    S.done = { ...S.done, tasks: [finished, ...S.done.tasks.filter((t) => t.id !== task.id)] }
    render()
  }
}

async function reopen(task) {
  const answer = await run(() => request('task.reopen', { id: task.id, projectId: task.projectId }))
  if (answer) applyTask(answer.task)
}

async function loadDone(list) {
  S.doneFailed = false
  const answer = await run(() => request('tasks.completed', { projectId: list }))
  if (answer) S.done = { list, tasks: answer.tasks }
  else S.doneFailed = true
  render()
}

async function remove(list, task) {
  const answer = await run(() => request('task.delete', { id: task.id, projectId: task.projectId }))
  if (!answer) return
  S.deleteArmed = false
  applyRemoved(task.id)
  go({ screen: 'tasks', list })
}

// ---------- the task page saves by itself ----------

function openTask(list, task) {
  S.confirmTick = null
  S.deleteArmed = false
  startDraft(task)
  go({ screen: 'task', list, taskId: task.id })
}

/**
 * Opens the draft of a task. Kept unsaved edits wait for a fresh read of TickTick (the first
 * answer can be the worker's older copy), are checked again on it, and only then go after the
 * usual pause (followOpen).
 */
function startDraft(task) {
  const { draft, base } = draftOf(task)
  S.draft = draft
  S.saveState = 'saved'
  clearTimeout(saveTimer)
  S.waitFresh = Object.keys(base).length ? { taskId: task.id, base } : null
  // The kept draft now holds only the edits still good.
  keepTaskDraft()
  if (S.waitFresh) {
    S.saveState = 'checking'
    void load(true, true)
  }
}

let saveTimer
let flushing = null
let saveAgain = false

const draftTask = () => (S.draft ? S.data?.tasks.find((t) => t.id === S.draft.taskId) : undefined)

/** One round of what is typed now; false when it failed. */
async function saveOnce() {
  const task = draftTask()
  if (!S.draft || !task) return true
  const { patch } = patchOf(S.draft, task, ZONE)
  if (!patch) return true
  setSaveState('saving')
  const answer = await run(() => request('task.update', patch))
  // applyTask moves `base` to what TickTick now has, so the next round sends only newer typing.
  if (answer) applyTask(answer.task)
  return answer !== undefined
}

/** Sends what is typed now. One save at a time, so TickTick gets the edits in order. */
function flush() {
  clearTimeout(saveTimer)
  // A restored draft is not sent before the fresh read: followOpen starts the pause again.
  if (S.waitFresh && S.waitFresh.taskId === S.draft?.taskId) return Promise.resolve()
  if (flushing) {
    saveAgain = true
    return flushing
  }
  flushing = (async () => {
    let ok = true
    do {
      saveAgain = false
      ok = await saveOnce()
    } while (saveAgain && ok)
    const task = draftTask()
    const left = S.draft && task ? patchOf(S.draft, task, ZONE) : { patch: null, held: false }
    setSaveState(!ok ? 'failed' : left.held ? 'invalid' : left.patch ? 'pending' : 'saved')
  })().finally(() => {
    flushing = null
  })
  return flushing
}

/**
 * Typing waits for a pause of 2.5 s (one call, not one per key: TickTick allows 100 a minute and
 * the MCP shares them); a picked date or priority saves at once.
 */
function patchDraft(change, now = false) {
  if (!S.draft) return
  S.draft = { ...S.draft, ...change }
  keepTaskDraft()
  setSaveState('pending')
  clearTimeout(saveTimer)
  if (now) void flush()
  else saveTimer = setTimeout(() => void flush(), 2500)
}

const SAVE_TEXT = {
  saved: 'Saved',
  pending: 'Editing…',
  checking: 'Checking TickTick…',
  saving: 'Saving…',
  invalid: 'Title or date not saved: a title is needed',
  failed: 'Not saved, see the error above'
}

/** Updates only the footer text: typing must not rebuild the page under the cursor. */
function setSaveState(state) {
  S.saveState = state
  const el = document.querySelector('[data-k="save-state"]')
  if (el) {
    el.textContent = SAVE_TEXT[state]
    el.classList.toggle('bad', state === 'invalid' || state === 'failed')
  }
}

// ---------- pieces ----------

function page(body, foot) {
  return h('div', { class: 'page' }, h('div', { class: 'body', key: 'body' }, body), foot ? h('div', { class: 'foot' }, foot) : null)
}

function errorBanner() {
  if (!S.error) return null
  return h(
    'div',
    { class: 'banner error' },
    icon('alert'),
    h('div', { class: 'msg' }, S.error),
    h('button', { class: 'icon-btn', title: 'Dismiss', 'aria-label': 'Dismiss', onclick: () => ((S.error = null), render()) }, icon('x'))
  )
}

function refreshButton() {
  return h(
    'button',
    { class: 'icon-btn', title: 'Refresh', 'aria-label': 'Refresh', disabled: busy(), onclick: () => load(true) },
    icon('refresh', busy() ? 'spin' : '')
  )
}

function backButton(label, onclick) {
  return h('button', { class: 'back', onclick }, icon('back'), h('span', {}, label))
}

/** The checkbox square, coloured by priority. */
function checkbox(task, onclick, { on = false, disabled = false, title } = {}) {
  const p = PRIORITY[task.priority]?.key ?? 'none'
  return h(
    'button',
    {
      class: `check p-${p}${on ? ' on' : ''}`,
      title: title ?? (on ? 'Mark as not done' : 'Complete'),
      'aria-label': `${on ? 'Untick' : 'Complete'} ${task.title}`,
      disabled: disabled || busy(),
      onclick: (e) => {
        e.stopPropagation()
        onclick()
      }
    },
    icon('check')
  )
}

// ---------- copy ----------

/**
 * Puts `text` on the clipboard; answers whether it worked. Orca's frame denies every permission,
 * so the clipboard API fails there; a copy from a hidden field during the click needs none.
 */
function copyText(text) {
  const keep = document.activeElement
  const field = h('textarea', { readonly: true, 'aria-hidden': 'true' })
  field.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0'
  field.value = text
  document.body.append(field)
  field.select()
  let done = false
  try {
    done = document.execCommand('copy')
  } catch {}
  field.remove()
  keep?.focus?.({ preventScroll: true })
  if (!done) void navigator.clipboard?.writeText(text).catch(() => undefined)
  return done
}

/** Read out "Copied" to a screen reader; outside the redrawn tree so it is not replaced. */
const live = h('div', { class: 'sr-only', role: 'status', 'aria-live': 'polite' })
document.body.append(live)
let copiedTimer = 0
const COPY_FAILED = 'Could not copy the task.'

/** A Copy button: copies `textOf()` on click and turns into a check for 1.5 s. */
function copyButton(key, textOf, cls = '') {
  const on = S.copied === key
  return h(
    'button',
    {
      class: `icon-btn copy${cls ? ' ' + cls : ''}${on ? ' on' : ''}`,
      key,
      title: on ? 'Copied' : 'Copy task',
      'aria-label': 'Copy task',
      onclick: (e) => {
        // Not the row's click: copying neither opens nor completes the task.
        e.stopPropagation()
        // Stopped here, so the document's click does not close the priority menu: close it now.
        S.menu = null
        if (!copyText(textOf())) {
          S.error = COPY_FAILED
          return render()
        }
        if (S.error === COPY_FAILED) S.error = null
        S.copied = key
        live.textContent = ''
        requestAnimationFrame(() => (live.textContent = 'Copied'))
        clearTimeout(copiedTimer)
        copiedTimer = setTimeout(() => {
          S.copied = null
          render()
        }, 1500)
        render()
      }
    },
    icon(on ? 'check' : 'copy')
  )
}

/** The task page as shown: what is typed, with TickTick's time kept while the day is untouched. */
function shownTask(task, d) {
  const due = touched(d, 'due') ? (d.due.trim() ? toTickDate(d.due) : null) : task.dueDate
  return {
    ...task,
    title: d.title,
    content: d.content,
    priority: Number(d.priority),
    dueDate: due,
    isAllDay: touched(d, 'due') ? true : task.isAllDay
  }
}

// ---------- screens ----------

function connectScreen() {
  const si = S.signin
  const app = S.auth?.app
  const field = (key, placeholder, secret) =>
    h('input', {
      class: 'field',
      key: `si-${key}`,
      keep: true,
      type: secret ? 'password' : 'text',
      placeholder,
      value: si[key],
      oninput: (e) => (si[key] = e.target.value),
      onkeydown: (e) => e.key === 'Enter' && !busy() && signIn()
    })
  const tokenInput = h('input', {
    class: 'field',
    type: 'password',
    placeholder: 'Paste a TickTick access token',
    key: 'token',
    keep: true,
    value: si.token,
    oninput: (e) => (si.token = e.target.value),
    onkeydown: (e) => e.key === 'Enter' && !busy() && connect(si.token)
  })
  const flow = si.flow
  let main
  if (flow)
    main = [
      h('p', {}, 'Allow access in the browser. This page moves on by itself when it is done.'),
      h(
        'p',
        { class: 'note' },
        flow.listening
          ? 'If the browser shows "can\'t connect", copy the whole address from its bar and paste it here:'
          : 'Port 47914 is in use on this computer: after you allow access, copy the whole address from the browser bar and paste it here:'
      ),
      h('input', {
        class: 'field',
        key: 'si-paste',
        keep: true,
        placeholder: `${REDIRECT}?code=…`,
        value: flow.paste,
        oninput: (e) => (flow.paste = e.target.value),
        onkeydown: (e) => e.key === 'Enter' && finishSignIn()
      }),
      h(
        'div',
        { class: 'btns' },
        h('button', { class: 'btn primary', disabled: busy(), onclick: finishSignIn }, 'Finish'),
        h('button', { class: 'btn ghost', onclick: () => reopenBrowser(flow.url) }, 'Open the browser again'),
        h('button', { class: 'btn ghost', onclick: cancelSignIn }, 'Cancel')
      )
    ]
  else if (app && !si.editApp)
    main = [
      h('p', {}, `Your TickTick app (${app.clientId.length > 12 ? `${app.clientId.slice(0, 12)}…` : app.clientId}) is saved: sign in with it.`),
      h(
        'div',
        { class: 'btns' },
        h('button', { class: 'btn primary', disabled: busy(), onclick: signIn }, busy() ? 'Opening…' : 'Sign in with TickTick'),
        h('button', { class: 'btn ghost', onclick: () => ((si.editApp = true), render()) }, 'Use another app'),
        h('button', { class: 'btn ghost', onclick: forgetApp }, 'Forget the app')
      )
    ]
  else
    main = [
      h('p', {}, 'Once: make your own TickTick app, paste its ID and secret, sign in. The secret and the token stay in your keychain (plugin storage when there is none).'),
      h(
        'ol',
        { class: 'steps' },
        h('li', {}, 'Open ', h('a', { onclick: () => orca.shell?.openExternal('https://developer.ticktick.com/manage') }, 'developer.ticktick.com/manage'), ' and sign in.'),
        h('li', {}, 'Click "+ App Name", name it "Orca", Add.'),
        h('li', {}, 'Open the app → Edit. OAuth redirect URL: ', h('code', {}, REDIRECT), ' exactly. Save.'),
        h('li', {}, 'Copy the Client ID and the Client Secret here, then Sign in.')
      ),
      field('clientId', 'Client ID'),
      field('clientSecret', 'Client secret', true),
      h(
        'div',
        { class: 'btns' },
        h('button', { class: 'btn primary', disabled: busy(), onclick: signIn }, busy() ? 'Opening…' : 'Sign in with TickTick'),
        app ? h('button', { class: 'btn ghost', onclick: () => ((si.editApp = false), render()) }, 'Cancel') : null
      )
    ]
  return page(
    h(
      'div',
      { class: 'connect' },
      h('h1', {}, 'Connect TickTick'),
      main,
      h('div', { class: 'gap' }),
      errorBanner(),
      h(
        'details',
        { class: 'how', open: si.tokenOpen, ontoggle: (e) => (si.tokenOpen = e.target.open) },
        h('summary', {}, 'Or paste an access token'),
        h('p', {}, 'A token you already have (for example TICKTICK_ACCESS_TOKEN of the TickTick MCP). The plugin checks it with TickTick first.'),
        tokenInput,
        h('button', { class: 'btn primary', disabled: busy(), onclick: () => connect(si.token) }, busy() ? 'Connecting…' : 'Connect')
      )
    )
  )
}

function listsScreen() {
  const d = S.data
  const body = [
    h('div', { class: 'bar' }, h('h1', { class: 'flat' }, 'TickTick'), h('div', { class: 'spacer' }), refreshButton()),
    errorBanner()
  ]
  if (!d) body.push(h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' }))
  else if (d.projects.length === 0) body.push(h('div', { class: 'empty' }, 'No lists. Create one in TickTick, then refresh.'))
  else
    for (const p of d.projects) {
      const open = tasksOf(p.id, d.tasks)
      const overdue = open.filter((t) => dueLabel(dueKey(t))?.kind === 'overdue').length
      body.push(
        h(
          'button',
          { class: 'row', key: `list-${p.id}`, onclick: () => openList(p.id) },
          h('span', { class: 'name' }, nameNodes(p.name)),
          overdue ? h('span', { class: 'num overdue', title: `${overdue} overdue` }, String(overdue)) : null,
          h('span', { class: 'num' }, String(open.length)),
          h('span', { class: 'go', 'aria-hidden': 'true' }, icon('chevron'))
        )
      )
    }
  return page(body, [
    h('span', { class: 'grow' }, S.auth?.storedIn === 'keychain' ? 'Connected · token in keychain' : 'Connected'),
    h('button', { class: 'btn ghost', onclick: disconnect }, 'Disconnect')
  ])
}

function taskRow(list, task) {
  if (S.confirmTick === task.id) {
    return h(
      'div',
      { class: 'ask', key: `ask-${task.id}` },
      h('span', { class: 'q' }, `Complete “${task.title}”?`),
      h('button', { class: 'btn ghost', onclick: () => ((S.confirmTick = null), render()) }, 'Cancel'),
      h('button', { class: 'btn primary', key: `yes-${task.id}`, disabled: busy(), onclick: () => complete(task) }, 'Complete')
    )
  }
  const due = dueLabel(dueKey(task))
  return h(
    'div',
    {
      class: 'task',
      key: `task-${task.id}`,
      role: 'button',
      tabindex: '0',
      onclick: () => openTask(list, task),
      onkeydown: (e) => {
        if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
          e.preventDefault()
          openTask(list, task)
        }
      }
    },
    checkbox(task, () => ((S.confirmTick = task.id), render()), { title: task.repeatFlag ? 'Complete (repeats)' : 'Complete' }),
    h('div', { class: 'text' }, h('div', { class: 'title' }, task.title || 'Untitled')),
    task.content.trim() ? h('span', { class: 'note', title: 'Has a description' }, icon('note')) : null,
    task.repeatFlag ? h('span', { class: 'note', title: 'Repeats' }, icon('repeat')) : null,
    due ? h('span', { class: `due ${due.kind}` }, due.label) : null,
    copyButton(`copy-${task.id}`, () => copyTextOf(task), 'row-action')
  )
}

function doneRow(task) {
  const at = parseDue(task.completedTime)
  return h(
    'div',
    { class: 'task done', key: `done-${task.id}` },
    checkbox(task, () => reopen(task), {
      on: true,
      disabled: task.repeatFlag !== null,
      title: task.repeatFlag ? 'Repeating task: its next date is already open' : 'Mark as not done'
    }),
    h('div', { class: 'text' }, h('div', { class: 'title' }, task.title)),
    at ? h('span', { class: 'due' }, shortDate(at)) : null
  )
}

function completedSection(list) {
  const loaded = S.done && S.done.list === list ? S.done.tasks : null
  const out = [
    h(
      'button',
      {
        class: `section${S.doneOpen ? ' open' : ''}`,
        key: 'completed',
        'aria-expanded': String(S.doneOpen),
        onclick: () => {
          S.doneOpen = !S.doneOpen
          render()
          if (S.doneOpen && !loaded) void loadDone(list)
        }
      },
      icon('chevron'),
      'Completed',
      loaded ? h('span', { class: 'num' }, String(loaded.length)) : null
    )
  ]
  if (!S.doneOpen) return out
  if (!loaded && S.doneFailed)
    out.push(
      h('div', { class: 'hint' }, 'Could not load completed tasks. ', h('button', { onclick: () => loadDone(list) }, 'Retry'))
    )
  else if (!loaded) out.push(h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' }))
  else if (loaded.length === 0) out.push(h('div', { class: 'hint' }, 'Nothing completed in the last 30 days.'))
  else out.push(...loaded.map(doneRow))
  return out
}

function tasksScreen(list) {
  const d = S.data
  if (d && !d.projects.some((p) => p.id === list)) {
    return page([
      h('div', { class: 'bar' }, backButton('Lists', () => go({ screen: 'lists' }))),
      h('div', { class: 'empty' }, 'This list no longer exists. It was closed or deleted in TickTick.')
    ])
  }
  const tasks = tasksOf(list, d?.tasks ?? [])
  const add = h('input', {
    placeholder: 'Add task, press Enter',
    key: 'add',
    keep: true,
    'aria-label': 'Add task',
    value: S.newTitle,
    oninput: (e) => {
      S.newTitle = e.target.value
      keepAdd(list, S.newTitle)
    },
    onkeydown: (e) => e.key === 'Enter' && !e.isComposing && addTask(list)
  })
  return page([
    h('div', { class: 'bar' }, backButton('Lists', () => go({ screen: 'lists' })), h('div', { class: 'spacer' }), refreshButton()),
    h('h1', {}, h('span', {}, listName(list)), h('span', { class: 'count' }, String(tasks.length))),
    h('label', { class: 'add' }, icon('plus'), add),
    errorBanner(),
    !d
      ? [h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' })]
      : tasks.length === 0
        ? h('div', { class: 'empty' }, 'All done. Add a task above.')
        : tasks.map((t) => taskRow(list, t)),
    completedSection(list)
  ])
}

/** A textarea that grows with its text, so the page scrolls, not the field. */
function autoGrow(el) {
  el.style.height = 'auto'
  el.style.height = `${el.scrollHeight}px`
}

function taskScreen(list) {
  const task = draftTask()
  const d = S.draft
  const back = () => {
    // Send what is still waiting for the typing pause, then leave.
    void flush()
    S.confirmTick = null
    S.deleteArmed = false
    go({ screen: 'tasks', list })
  }
  // A kept task page waits for the lists before it knows the task.
  if (!S.data || restoring) {
    return page([
      h('div', { class: 'bar' }, backButton(listName(list), back), S.restoreFailed ? [h('div', { class: 'spacer' }), refreshButton()] : null),
      errorBanner(),
      h('div', { class: 'skeleton' }),
      h('div', { class: 'skeleton' })
    ])
  }
  if (!task || !d || d.taskId !== S.nav.taskId) {
    return page([
      h('div', { class: 'bar' }, backButton(listName(list), back)),
      h('div', { class: 'empty' }, 'This task is gone. It was completed or deleted.')
    ])
  }
  const due = dueLabel(d.due)
  const p = PRIORITY[Number(d.priority)] ?? PRIORITY[0]
  // A restored draft waits for TickTick's copy now: nothing can be typed over it before that.
  const waiting = S.waitFresh?.taskId === d.taskId

  const dateInput = h('input', {
    type: 'date',
    key: 'due',
    keep: true,
    value: d.due,
    disabled: waiting,
    'aria-label': 'Due date',
    onchange: (e) => {
      patchDraft({ due: e.target.value }, true)
      render()
    }
  })
  const priorityMenu =
    S.menu === 'priority'
      ? h(
          'div',
          { class: 'menu', onclick: (e) => e.stopPropagation() },
          [5, 3, 1, 0].map((n) =>
            h(
              'button',
              {
                class: String(n) === d.priority ? 'on' : '',
                onclick: () => {
                  S.menu = null
                  patchDraft({ priority: String(n) }, true)
                  render()
                }
              },
              h('span', { class: `flag p-${PRIORITY[n].key}` }, icon('flag')),
              PRIORITY[n].label
            )
          )
        )
      : null

  const title = h('textarea', {
    class: 'ttl',
    key: 'title',
    keep: true,
    rows: 1,
    placeholder: 'Title',
    'aria-label': 'Title',
    readonly: waiting,
    value: d.title,
    oninput: (e) => {
      // A title is one line: a pasted line break becomes a space.
      if (/[\r\n]/.test(e.target.value)) e.target.value = e.target.value.replace(/[\r\n]+/g, ' ')
      autoGrow(e.target)
      patchDraft({ title: e.target.value })
    },
    onkeydown: (e) => {
      // Enter saves and moves to the description, as in TickTick.
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault()
        void flush()
        document.querySelector('[data-k="desc"]')?.focus()
      }
    }
  })
  const desc = h('textarea', {
    class: 'desc',
    key: 'desc',
    keep: true,
    placeholder: 'Write something',
    'aria-label': 'Description',
    readonly: waiting,
    value: d.content,
    oninput: (e) => {
      autoGrow(e.target)
      patchDraft({ content: e.target.value })
    },
    onkeydown: (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void flush()
    }
  })

  const asks = []
  if (S.confirmTick === task.id)
    asks.push(
      h(
        'div',
        { class: 'banner ask-box' },
        h('div', { class: 'msg' }, 'Complete this task?'),
        h(
          'div',
          { class: 'actions' },
          h(
            'button',
            {
              class: 'btn primary',
              disabled: busy(),
              onclick: async () => {
                await flush()
                await complete(task)
                go({ screen: 'tasks', list })
              }
            },
            'Complete'
          ),
          h('button', { class: 'btn ghost', onclick: () => ((S.confirmTick = null), render()) }, 'Cancel')
        )
      )
    )
  if (S.deleteArmed)
    asks.push(
      h(
        'div',
        { class: 'banner ask-box del' },
        h('div', { class: 'msg' }, 'Delete this task? It is removed from TickTick for good.'),
        h(
          'div',
          { class: 'actions' },
          h('button', { class: 'btn danger', disabled: busy(), onclick: () => remove(list, task) }, 'Delete'),
          h('button', { class: 'btn ghost', onclick: () => ((S.deleteArmed = false), render()) }, 'Cancel')
        )
      )
    )

  return page(
    [
      h('div', { class: 'bar' }, backButton(listName(list), back), waiting ? [h('div', { class: 'spacer' }), refreshButton()] : null),
      h(
        'div',
        { class: 'detail-bar' },
        checkbox(task, () => ((S.confirmTick = task.id), render())),
        h('span', { class: 'sep' }),
        h(
          'label',
          { class: `chip${due ? ` set ${due.kind}` : ''}`, title: 'Due date' },
          icon('calendar'),
          due ? due.label : 'Due Date',
          dateInput
        ),
        d.due
          ? h(
              'button',
              { class: 'icon-btn', title: 'Clear date', 'aria-label': 'Clear date', disabled: waiting, onclick: () => (patchDraft({ due: '' }, true), render()) },
              icon('x')
            )
          : null,
        task.repeatFlag ? h('span', { class: 'repeat', title: 'Repeats' }, icon('repeat')) : null,
        h('div', { class: 'spacer' }),
        copyButton('copy-page', () => copyTextOf(shownTask(task, S.draft ?? d))),
        h(
          'div',
          { class: 'anchor' },
          h(
            'button',
            {
              class: `icon-btn flag p-${p.key}`,
              title: p.label,
              'aria-label': 'Priority',
              disabled: waiting,
              onclick: (e) => {
                e.stopPropagation()
                S.menu = S.menu === 'priority' ? null : 'priority'
                render()
              }
            },
            icon('flag')
          ),
          priorityMenu
        )
      ),
      errorBanner(),
      asks,
      title,
      desc
    ],
    [
      h('span', { class: 'grow' }, listName(list), ' · ', h('span', { key: 'save-state', class: S.saveState === 'invalid' || S.saveState === 'failed' ? 'bad' : '' }, SAVE_TEXT[S.saveState])),
      h(
        'button',
        { class: 'icon-btn danger', title: 'Delete', 'aria-label': 'Delete', onclick: () => ((S.deleteArmed = true), render()) },
        icon('trash')
      )
    ]
  )
}

// ---------- render, keeping focus and scroll ----------

const root = document.getElementById('root')

function screen() {
  if (S.auth === null || !started) return page([h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' })])
  if (!S.auth.connected) return connectScreen()
  if (S.nav.screen === 'tasks') return tasksScreen(S.nav.list)
  if (S.nav.screen === 'task') return taskScreen(S.nav.list)
  return listsScreen()
}

let lastScreen = ''

function render() {
  const active = document.activeElement
  const key = active && active.dataset ? active.dataset.k : undefined
  const sel = key && 'selectionStart' in active ? [active.selectionStart, active.selectionEnd] : null
  const scroll = root.querySelector('[data-k="body"]')?.scrollTop ?? 0
  const where = JSON.stringify(S.nav)
  const same = where === lastScreen
  // Fields marked `keep` survive the redraw on the same screen: the old element takes the new
  // one's place, with the value updated only when it is not the one being typed in.
  const reuse = new Map()
  if (same) for (const el of root.querySelectorAll('[data-keep]')) reuse.set(el.dataset.k, el)
  const next = screen()
  for (const fresh of next.querySelectorAll('[data-keep]')) {
    const old = reuse.get(fresh.dataset.k)
    if (!old || old.tagName !== fresh.tagName) continue
    if ((old !== active || setAll) && old.value !== fresh.value) old.value = fresh.value
    old.disabled = fresh.disabled
    if ('readOnly' in old) old.readOnly = fresh.readOnly
    fresh.replaceWith(old)
  }
  setAll = false
  root.replaceChildren(next)
  // Grow text areas before the scroll comes back, or a short page would clip it.
  for (const el of root.querySelectorAll('textarea')) autoGrow(el)
  const body = root.querySelector('[data-k="body"]')
  // Same screen: keep the scroll; a new screen starts at the top.
  if (body && same) body.scrollTop = scroll
  lastScreen = where
  if (key && document.activeElement !== active) {
    const again = root.querySelector(`[data-k="${CSS.escape(key)}"]`)
    if (again && !again.disabled) {
      again.focus()
      if (sel && 'setSelectionRange' in again) {
        try {
          again.setSelectionRange(sel[0], sel[1])
        } catch {}
      }
    }
  }
}

// A click anywhere else closes the priority menu.
document.addEventListener('click', () => {
  if (S.menu) {
    S.menu = null
    render()
  }
})

// ---------- start ----------

orca.plugin.on('auth.changed', (payload) => {
  S.auth = payload
  render()
})
// The browser came back to the worker: the sign-in ended, well or not.
orca.plugin.on('auth.flow', ({ flowId, ok, error }) => {
  if (S.signin.flow?.flowId !== flowId) return
  if (ok) void signedIn(null)
  else S.error = error ?? 'Sign-in failed.'
  render()
})
orca.plugin.on('task.upserted', ({ task }) => applyTask(task))
orca.plugin.on('task.removed', ({ id }) => applyRemoved(id))
// Another panel reloaded: take the worker's cached copy (no call to TickTick).
orca.plugin.on('data.reloaded', ({ loadedAt }) => {
  if (!S.auth?.connected || S.data?.loadedAt === loadedAt) return
  // A tick on its way is already out of the rows: wait for it, or the row comes back a moment.
  if (busy()) reloadWanted = true
  else void load(false, true, true)
})

/**
 * While the panel is shown, ask every minute: the worker answers with its kept copy and, when
 * that copy is older than 30 s, reloads behind it; `data.reloaded` above brings the news. The
 * answer itself is not used: it is the copy the panel already has.
 */
const POLL_MS = 60_000
function poll() {
  if (document.visibilityState !== 'visible' || !S.auth?.connected || busy()) return
  request('data.load', {}).catch(() => undefined)
}
setInterval(poll, POLL_MS)
document.addEventListener('visibilitychange', poll)

/** False until the kept screen is in: until then every screen is the loading one. */
let started = false

render()
// The status call and the kept screen come in together; the first real screen is the kept one.
// Started from a function, as in the other panels: no top-level await in the module.
async function start() {
  const [status] = await Promise.all([run(() => request('auth.status')), loadKept()])
  // Stored drafts in time: merged now. Else keep.js calls mergeEarly when they come in.
  if (keptLoaded()) mergeEarly()
  S.nav = keptNav()
  S.newTitle = S.nav.screen === 'lists' ? '' : keptAdd(S.nav.list)
  restoring = S.nav.screen !== 'lists'
  started = true
  if (status) S.auth = status
  render()
  if (status?.connected) void load()
}
void start()

// Hold a vowel for its Italian accent (à è ì ò ù, then é), in every text box.
installAccents()
