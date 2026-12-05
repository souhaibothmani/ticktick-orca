// What the panel shows and what is typed in it, kept when the person goes to another panel and
// back, and across restarts. Orca closes a panel when another one is shown, and the frame's own
// localStorage does not last, so this lives in the plugin's storage (the worker's too: other keys).
// The same file in every Orca plugin of this set (Slack, WhatsApp, Mail, Morgen, TickTick): change
// it in one, copy it to all.
//
// `await loadKept()` once, before the first screen. `kept(part)` reads a part; `keep(part, value)`
// changes it (undefined removes it). Changes are written 300 ms after the last one (at most 1 s
// after the first), and at once when the panel hides or closes (`flushKeptNow()` does it too).

const KEY = 'panel.kept'
const DELAY_MS = 300
const MAX_DELAY_MS = 1000
/** The plugin's storage is one file of at most 5 MB, shared with the worker: past this, no write. */
const MAX_CHARS = 400_000
/** A storage that does not answer does not hold the first screen back longer than this. */
const LOAD_MS = 3000

let state = {}
/** Parts changed before the stored ones came in: those changes win, removals too. */
const touched = new Set()
let dirty = false
/** A write is waiting in the queue and has not started yet. */
let queued = false
let timer = null
/** When the first change not yet written was made. */
let since = 0
let writing = Promise.resolve()
/** The stored parts came in (or there were none). A read that failed is tried again before a write. */
let loaded = false
/** loadKept() went on without the stored parts (slow or failing storage). */
let late = false
/** Called once, at the moment stored parts come in late (see onKeptLate). */
let onLate = null
/** Waits before the next try after a read, or a write, that failed: each doubles up to 30 s. */
let readRetryMs = 1000
let writeRetryMs = 1000

let reading = null

/** Reads the stored parts in; false when the storage did not answer. One read at a time. */
function readIn() {
  reading ??= (async () => {
    try {
      const v = await orca.storage.get(KEY)
      if (v && typeof v === 'object' && !Array.isArray(v)) for (const [part, value] of Object.entries(v)) if (!touched.has(part)) state[part] = value
      loaded = true
      if (late) {
        late = false
        // In the same task as the parts coming in: no click or key can come between.
        try {
          onLate?.()
        } catch (e) {
          warn(e)
        }
      }
    } catch {}
    return loaded
  })().finally(() => (reading = null))
  return reading
}

/** A read that failed is tried again, with or without changes to write. */
function readLater() {
  if (loaded) return
  setTimeout(async () => {
    if (!loaded && !(await readIn())) readLater()
  }, readRetryMs)
  readRetryMs = Math.min(readRetryMs * 2, 30_000)
}

export async function loadKept() {
  const loading = readIn()
  // No write before the stored parts are in: a write would drop them.
  writing = loading
  await Promise.race([loading, new Promise((resolve) => setTimeout(resolve, LOAD_MS))])
  if (!loaded) {
    late = true
    void loading.then((ok) => ok || readLater())
  }
  return state
}

/**
 * `fn` runs once if the stored parts come in after loadKept() gave up waiting (a slow storage, or
 * a read that failed and is tried again), right when they do. A panel that read its parts as empty at start merges
 * the stored ones there, before anything it keeps can replace them.
 */
export function onKeptLate(fn) {
  onLate = fn
}

/**
 * True once the stored parts came in. Until then (a slow or failing storage) a part the panel read
 * as empty must not be kept back over the stored one: a list of drafts would wipe the saved list.
 */
export function keptLoaded() {
  return loaded
}

export function kept(part) {
  return state[part]
}

export function keep(part, value) {
  touched.add(part)
  if (value === undefined) delete state[part]
  else state[part] = value
  if (!dirty) since = Date.now()
  dirty = true
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => void flushKept(), Math.max(0, Math.min(DELAY_MS, since + MAX_DELAY_MS - Date.now())))
}

/** Tried again later (or with the next change, whichever comes first). */
function retry() {
  dirty = true
  since = Date.now()
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => void flushKept(), writeRetryMs)
  writeRetryMs = Math.min(writeRetryMs * 2, 30_000)
}

/** The parts as they are now, as JSON, or null past the size limit. */
function snapshot() {
  const text = JSON.stringify(state)
  if (text.length <= MAX_CHARS) return JSON.parse(text)
  console.warn(`panel state not kept: ${text.length} characters`)
  return null
}

const warn = (e) => console.warn(`panel state not kept: ${e?.message || e}`)

export function flushKept() {
  if (timer) clearTimeout(timer)
  timer = null
  if (!dirty) return writing
  dirty = false
  queued = true
  // Read when the write runs, after the stored parts came in: an earlier copy would drop them.
  writing = writing
    .then(async () => {
      queued = false
      // Never a write over parts that could not be read: they would be lost.
      if (!loaded && !(await readIn())) return retry()
      const value = snapshot()
      if (value) await orca.storage.set(KEY, value)
      writeRetryMs = 1000
    })
    .catch((e) => {
      warn(e)
      retry()
    })
  return writing
}

/**
 * Written at once, not behind a write that may never answer: when the panel closes, and for a panel
 * that has its own last parts to keep then (call it after them).
 */
export function flushKeptNow() {
  if (timer) clearTimeout(timer)
  timer = null
  if (!(dirty || queued) || !loaded) return void flushKept()
  dirty = false
  const value = snapshot()
  if (value) Promise.resolve(orca.storage.set(KEY, value)).catch(warn)
}

addEventListener('pagehide', flushKeptNow)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushKeptNow()
})
