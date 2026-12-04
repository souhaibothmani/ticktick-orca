// The plugin's own worker: the only part that talks to TickTick (panel frames have no network).
// Orca starts it on the panel's first plugin.request and transpiles this file when it loads.
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  AuthStatus,
  TaskDraft,
  TaskPatch,
  TaskRef,
  TickData,
  TickProject,
  TickTask
} from './protocol'
import { codeFrom, exchange, listen, makeFlow } from './oauth'
import type { App, Flow, Listener } from './oauth'

const API = 'https://api.ticktick.com/open/v1'
const TOKEN_KEY = 'ticktick.token'
/** Your TickTick app (developer.ticktick.com): its client ID in storage, its secret like the token. */
const CLIENT_KEY = 'ticktick.clientId'
const SECRET_KEY = 'ticktick.clientSecret'
/** The last lists, kept in the plugin's storage so a start shows them at once. */
const DATA_KEY = 'ticktick.data'
/** A copy younger than this answers alone; an older one answers too, and a reload starts behind it. */
const CACHE_MS = 30_000
/** Background reloads start at most this often, whatever the number of panels. */
const BACKGROUND_MS = 55_000
/** After a failed background reload, wait 1, 2, then 5 min before the next one. */
const BACKOFF_MS = [60_000, 120_000, 300_000]

type Fail = Error & { code?: string; status?: number }

function fail(code: string, message: string, status?: number): Fail {
  const error: Fail = new Error(message)
  error.code = code
  if (status !== undefined) error.status = status
  return error
}

/** Where the token lives: the OS keychain when Orca has one, else the plugin's own storage. */
async function useKeychain(orca: OrcaWorkerApi): Promise<boolean> {
  try {
    const { status } = await orca.host.call('secrets.protection')
    return status === 'os-keyring'
  } catch {
    return false
  }
}

async function readToken(orca: OrcaWorkerApi): Promise<string | null> {
  if (await useKeychain(orca)) {
    const value = await orca.secrets.get(TOKEN_KEY)
    if (value) return value
  }
  const stored = await orca.storage.get(TOKEN_KEY)
  return typeof stored === 'string' && stored ? stored : null
}

/** A secret: the keychain when Orca has one, else the plugin's storage. */
async function readSecret(orca: OrcaWorkerApi, key: string): Promise<string | null> {
  if (await useKeychain(orca)) {
    const value = await orca.secrets.get(key)
    if (value) return value
  }
  const stored = await orca.storage.get(key)
  return typeof stored === 'string' && stored ? stored : null
}

async function writeSecret(orca: OrcaWorkerApi, key: string, value: string): Promise<'keychain' | 'storage'> {
  if (await useKeychain(orca)) {
    await orca.secrets.set(key, value)
    await orca.storage.delete(key)
    return 'keychain'
  }
  await orca.storage.set(key, value)
  return 'storage'
}

/** The saved TickTick app, when its ID and secret are both there. */
async function savedApp(orca: OrcaWorkerApi): Promise<App | null> {
  const clientId = await orca.storage.get(CLIENT_KEY)
  const clientSecret = await readSecret(orca, SECRET_KEY)
  return typeof clientId === 'string' && clientId && clientSecret ? { clientId, clientSecret } : null
}

async function status(orca: OrcaWorkerApi): Promise<AuthStatus> {
  const app = await savedApp(orca)
  const appInfo = app ? { clientId: app.clientId } : null
  const keychain = await useKeychain(orca)
  if (keychain && (await orca.secrets.get(TOKEN_KEY))) return { connected: true, storedIn: 'keychain', app: appInfo }
  const stored = await orca.storage.get(TOKEN_KEY)
  if (typeof stored === 'string' && stored) return { connected: true, storedIn: 'storage', app: appInfo }
  return { connected: false, storedIn: null, app: appInfo }
}

async function call<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
  let response: Response
  try {
    response = await fetch(API + path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000)
    })
  } catch (error) {
    throw fail('unavailable', `Cannot reach TickTick: ${(error as Error).message}`)
  }
  if (response.status === 401) throw fail('not_permitted', 'TickTick refused the token (401). Connect again.')
  if (response.status === 429) throw fail('rate_limited', 'TickTick allows 100 calls a minute. Wait a minute, then try again.')
  if (response.status === 404) throw fail('action_failed', 'TickTick answered 404: not found.', 404)
  if (!response.ok) {
    const text = (await response.text().catch(() => '')).slice(0, 200)
    throw fail('action_failed', `TickTick answered ${response.status}${text ? `: ${text}` : ''}`, response.status)
  }
  const text = await response.text()
  return (text ? JSON.parse(text) : null) as T
}

type RawTask = Partial<Omit<TickTask, 'repeatFlag' | 'completedTime' | 'modifiedTime' | 'createdTime'>> & {
  id: string
  projectId: string
  repeatFlag?: string | null
  completedTime?: string | null
  modifiedTime?: string | null
  createdTime?: string | null
}

function toTask(raw: RawTask): TickTask {
  return {
    id: raw.id,
    projectId: raw.projectId,
    title: raw.title ?? '',
    content: raw.content ?? '',
    dueDate: raw.dueDate || null,
    isAllDay: raw.isAllDay ?? false,
    priority: raw.priority ?? 0,
    status: raw.status ?? 0,
    sortOrder: raw.sortOrder ?? 0,
    repeatFlag: raw.repeatFlag || null,
    completedTime: raw.completedTime || null,
    modifiedTime: raw.modifiedTime || null,
    createdTime: raw.createdTime || null
  }
}

/** Now, in TickTick's format: 2026-11-26T18:19:10.562+0000. */
const tickNow = () => new Date().toISOString().replace('Z', '+0000')

/**
 * A change made here goes to the top of its list at once, even if TickTick's answer carries an
 * older `modifiedTime` (or none): the next reload brings TickTick's own time.
 */
function touched(task: TickTask): TickTask {
  const now = tickNow()
  return (task.modifiedTime ?? '') >= now ? task : { ...task, modifiedTime: now }
}

function isData(value: unknown): value is TickData {
  const d = value as TickData | null
  return !!d && typeof d === 'object' && Array.isArray(d.projects) && Array.isArray(d.tasks) && typeof d.loadedAt === 'number'
}

type ProjectData = { tasks?: RawTask[] } | null

async function loadAll(token: string): Promise<TickData> {
  const raw = await call<{ id: string; name: string; color?: string; closed?: boolean }[]>(token, 'GET', '/project')
  const projects: TickProject[] = raw
    .filter((p) => !p.closed)
    .map((p) => ({ id: p.id, name: p.name, color: p.color ?? null }))
  // One call per project, in parallel. The panel shows no Inbox, so it is not read.
  const pages = await Promise.all(projects.map((p) => call<ProjectData>(token, 'GET', `/project/${p.id}/data`)))
  const tasks = pages
    .flatMap((page) => page?.tasks ?? [])
    .map(toTask)
    .filter((t) => t.status === 0)
  return { projects, tasks, loadedAt: Date.now() }
}

/** A sign-in waiting for the browser: closed when Orca stops the plugin. */
let stopSignIn: (() => void) | null = null
export function deactivate(): void {
  stopSignIn?.()
  stopSignIn = null
}

export default function activate(orca: OrcaWorkerApi): void {
  let cache: TickData | null = null
  /** Two panels opening together share one reload instead of paying for two. */
  let loading: Promise<TickData> | null = null
  /**
   * Changes made while a reload is on its way, by task id (null = gone). The reload read TickTick
   * before them, so they are put back on top of its answer instead of being lost.
   */
  let during: Map<string, TickTask | null> | null = null
  /** Grows on connect and disconnect: a reload that started before must not keep its answer. */
  let epoch = 0
  /** The account `loading` reads for; a reload of an older one is not shared. */
  let loadingEpoch = 0
  /** When the next background reload may start, and how many failed in a row. */
  let nextBackground = 0
  let failures = 0
  /** A background reload found the token refused: loads say so at once, not after the backoff. */
  let refused = false

  /** The copy kept by the last start, read once. */
  let hydrated: Promise<void> | null = null
  function hydrate(): Promise<void> {
    hydrated ??= orca.storage
      .get(DATA_KEY)
      .then((value) => {
        if (!cache && isData(value)) cache = value
      })
      .catch((e) => orca.log(`kept lists not read: ${(e as Error).message}`))
    return hydrated
  }

  /** Writes the copy, one write at a time and always the newest. */
  let writing: Promise<unknown> = Promise.resolve()
  function persist(): Promise<unknown> {
    writing = writing
      .then(() => (cache ? orca.storage.set(DATA_KEY, cache as unknown as never) : orca.storage.delete(DATA_KEY)))
      .catch((e) => orca.log(`lists not kept: ${(e as Error).message}`))
    return writing
  }

  /** Forgets the lists, in memory and in storage (connect and disconnect). */
  async function forget(): Promise<void> {
    await hydrate()
    epoch += 1
    cache = null
    during = null
    failures = 0
    nextBackground = 0
    refused = false
    await persist()
  }

  /** Every call goes through here, so a change never lands before the kept copy is read. */
  async function token(): Promise<string> {
    await hydrate()
    const value = await readToken(orca)
    if (!value) throw fail('not_permitted', 'Not connected to TickTick.')
    return value
  }

  /**
   * Full reload (one call per list). Other panels hear a small `data.reloaded` and ask for the
   * cached copy: a post is capped at 256 KiB and task descriptions can be long.
   */
  function refresh(): Promise<TickData> {
    if (loading && loadingEpoch === epoch) return loading
    const started = epoch
    const changes = new Map<string, TickTask | null>()
    during = changes
    // Read in `finally` only, after the first await: by then it holds this very reload.
    let mine: Promise<TickData> | undefined
    mine = (async () => {
      try {
        const loaded = await loadAll(await token())
        if (epoch !== started) throw fail('conflict', 'The TickTick account changed while loading.')
        let tasks = loaded.tasks
        for (const [id, task] of changes) {
          tasks = tasks.filter((t) => t.id !== id)
          if (task) tasks.push(task)
        }
        cache = { ...loaded, tasks }
        failures = 0
        nextBackground = Date.now() + BACKGROUND_MS
        refused = false
        void persist()
        orca.panels.post('data.reloaded', { loadedAt: cache.loadedAt })
        return cache
      } finally {
        if (during === changes) during = null
        if (loading === mine) loading = null
      }
    })()
    loading = mine
    loadingEpoch = started
    return loading
  }

  /** A reload behind the kept copy: one at a time for every panel, slower after failures. */
  function background(): void {
    if (loading || Date.now() < nextBackground) return
    nextBackground = Date.now() + BACKGROUND_MS
    const started = epoch
    refresh().catch(
      (e: Fail) => {
        // A reload of the account before a reconnect says nothing about the current one.
        if (epoch !== started) return
        nextBackground = Date.now() + BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)]
        failures += 1
        orca.log(`background reload failed: ${e.message}`)
        // A refused token shows Connect, as a load the panel waits for would.
        if (e.code === 'not_permitted') {
          refused = true
          // The saved app stays: "Sign in with TickTick" is one click.
          void savedApp(orca)
            .catch(() => null)
            .then((app) => orca.panels.post('auth.changed', { connected: false, storedIn: null, app: app ? { clientId: app.clientId } : null }))
        }
      }
    )
  }

  /**
   * After a change, edit the cached lists in place instead of reloading them (TickTick allows
   * 100 calls a minute), and tell every panel with a small event. The asking panel also applies
   * the answer itself, so it stays right when the worker restarted with an empty cache.
   */
  function upsert(task: TickTask): void {
    if (task.status !== 0) return drop(task.id)
    during?.set(task.id, task)
    if (cache) {
      cache = { ...cache, tasks: [...cache.tasks.filter((t) => t.id !== task.id), task] }
      void persist()
    }
    orca.panels.post('task.upserted', { task })
  }

  function drop(id: string): void {
    during?.set(id, null)
    if (cache) {
      cache = { ...cache, tasks: cache.tasks.filter((t) => t.id !== id) }
      void persist()
    }
    orca.panels.post('task.removed', { id })
  }

  /**
   * A task gone in TickTick (completed, moved or deleted elsewhere) leaves the lists too, and
   * answers `conflict` so the panel reloads once. Only task calls do this: a 404 while loading
   * the lists stays `action_failed`, or a list that always 404s would reload without end.
   */
  async function onTask<T>(id: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work()
    } catch (error) {
      if ((error as Fail).status !== 404) throw error
      drop(id)
      throw fail('conflict', 'This task no longer exists in TickTick.', 404)
    }
  }

  orca.panels.handle('auth.status', () => status(orca))

  /** Checks a token with TickTick, then keeps it: from a paste or from the sign-in. */
  async function keepToken(clean: string): Promise<AuthStatus> {
    // Prove the token works before keeping it.
    await call(clean, 'GET', '/project')
    await writeSecret(orca, TOKEN_KEY, clean)
    await forget()
    const result = await status(orca)
    orca.panels.post('auth.changed', result)
    orca.log(`connected, token kept in ${result.storedIn}`)
    return result
  }

  orca.panels.handle('auth.connect', async ({ token: value }) => {
    const clean = value.trim().replace(/^Bearer\s+/i, '')
    if (!clean) throw fail('invalid_params', 'Paste a token first.')
    return keepToken(clean)
  })

  // ---------- sign-in with your own TickTick app ----------

  type Pending = { flow: Flow; app: App; listener: Listener | null; finishing: Promise<AuthStatus> | null }
  let pending: Pending | null = null
  /** Starts in order: a start overtaken by a newer one closes its own listener. */
  let startSeq = 0
  const stopPending = () => {
    pending?.listener?.close()
    pending = null
  }
  stopSignIn = stopPending

  /** The browser's return (or a paste): one finish runs; a failed one lets a second try. */
  function finish(flowId: string, redirect: string): Promise<AuthStatus> {
    const p = pending
    if (!p || p.flow.id !== flowId) return Promise.reject(fail('conflict', 'This sign-in ended. Start again.'))
    if (!p.finishing) {
      const run = (async () => keepToken(await exchange(p.app, codeFrom(p.flow, redirect))))()
      p.finishing = run
      run.then(
        () => {
          p.listener?.close()
          if (pending === p) pending = null
          orca.panels.post('auth.flow', { flowId, ok: true })
        },
        (e: Error) => {
          if (p.finishing === run) p.finishing = null
          orca.panels.post('auth.flow', { flowId, ok: false, error: e.message })
        }
      )
    }
    return p.finishing
  }

  orca.panels.handle('auth.start', async ({ clientId, clientSecret }) => {
    const id = (clientId ?? '').trim()
    const secret = (clientSecret ?? '').trim()
    // New values are kept; empty ones use the app saved before.
    if (id || secret) {
      if (!id || !secret) throw fail('invalid_params', 'Paste both the client ID and the client secret.')
      await orca.storage.set(CLIENT_KEY, id)
      await writeSecret(orca, SECRET_KEY, secret)
    }
    const app = await savedApp(orca)
    if (!app) throw fail('invalid_params', 'Paste the client ID and the client secret of your TickTick app.')
    // One sign-in at a time: an older one stops listening (the port is fixed).
    const seq = ++startSeq
    stopPending()
    const flow = makeFlow(app)
    const listener = await listen(
      async (url) => {
        try {
          await finish(flow.id, url)
          return null
        } catch (e) {
          return (e as Error).message
        }
      },
      (params) => params.get('state') === flow.state,
      (m) => orca.log(m)
    )
    if (seq !== startSeq) {
      // A newer start came while this one opened the port: it gives way.
      listener?.close()
      throw fail('conflict', 'Another sign-in started.')
    }
    pending = { flow, app, listener, finishing: null }
    return { flowId: flow.id, url: flow.url, listening: listener !== null }
  })

  orca.panels.handle('auth.finish', ({ flowId, redirect }) => finish(flowId, redirect))

  /** Stops waiting for the browser (Cancel in the panel). */
  orca.panels.handle('auth.cancel', () => {
    startSeq++
    stopPending()
    return { ok: true as const }
  })

  /** Forgets the saved TickTick app (the token stays until Disconnect). */
  orca.panels.handle('auth.forgetApp', async () => {
    startSeq++
    stopPending()
    await orca.storage.delete(CLIENT_KEY)
    if (await useKeychain(orca)) await orca.secrets.delete(SECRET_KEY)
    await orca.storage.delete(SECRET_KEY)
    const result = await status(orca)
    orca.panels.post('auth.changed', result)
    return result
  })

  orca.panels.handle('auth.disconnect', async () => {
    if (await useKeychain(orca)) await orca.secrets.delete(TOKEN_KEY)
    await orca.storage.delete(TOKEN_KEY)
    await forget()
    const result = await status(orca)
    orca.panels.post('auth.changed', result)
    return result
  })

  /**
   * The kept copy answers at once (from memory, else from the last start's storage). When it is
   * older than CACHE_MS a reload runs behind it and `data.reloaded` tells the panels it is there.
   */
  orca.panels.handle('data.load', async ({ fresh }) => {
    if (fresh) return refresh()
    await token()
    if (refused) throw fail('not_permitted', 'TickTick refused the token (401). Connect again.')
    if (!cache) return refresh()
    if (Date.now() - cache.loadedAt >= CACHE_MS) background()
    return cache
  })

  orca.panels.handle('task.create', async (draft: TaskDraft) => {
    const title = draft.title.trim()
    if (!title) throw fail('invalid_params', 'A task needs a title.')
    const body: Record<string, unknown> = { title, priority: draft.priority ?? 0 }
    if (draft.projectId && draft.projectId !== 'inbox') body.projectId = draft.projectId
    if (draft.dueDate) {
      body.dueDate = draft.dueDate
      body.startDate = draft.dueDate
      body.isAllDay = draft.isAllDay ?? true
      if (draft.timeZone) body.timeZone = draft.timeZone
    }
    const task = touched(toTask(await call<RawTask>(await token(), 'POST', '/task', body)))
    upsert(task)
    return { task }
  })

  orca.panels.handle('task.update', async (patch: TaskPatch) => {
    const body: Record<string, unknown> = { id: patch.id, projectId: patch.projectId }
    if (patch.title !== undefined) body.title = patch.title.trim()
    if (patch.content !== undefined) body.content = patch.content
    if (patch.priority !== undefined) body.priority = patch.priority
    if (patch.dueDate !== undefined) {
      // null clears the date (verified live); an empty string is silently ignored.
      body.dueDate = patch.dueDate
      body.startDate = patch.dueDate
      if (patch.dueDate) body.isAllDay = patch.isAllDay ?? true
      if (patch.timeZone) body.timeZone = patch.timeZone
    }
    if (body.title === '') throw fail('invalid_params', 'A task needs a title.')
    const task = await onTask(patch.id, async () =>
      touched(toTask(await call<RawTask>(await token(), 'POST', `/task/${patch.id}`, body)))
    )
    upsert(task)
    return { task }
  })

  orca.panels.handle('task.complete', async ({ id, projectId, repeats }: TaskRef & { repeats?: boolean }) => {
    const key = await token()
    await onTask(id, () => call(key, 'POST', `/project/${projectId}/task/${id}/complete`))
    if (!repeats) {
      drop(id)
      return { task: null }
    }
    // A repeating task keeps its id and moves to its next date (verified live): read it back.
    // The complete already landed, so a failed read-back must not surface as an error: the
    // panel would put the old date back and a second tick would skip an occurrence.
    try {
      const next = toTask(await call<RawTask>(key, 'GET', `/project/${projectId}/task/${id}`))
      upsert(next)
      return { task: next }
    } catch (error) {
      orca.log(`read-back after complete failed: ${(error as Error).message}`)
      drop(id)
      return { task: null }
    }
  })

  orca.panels.handle('task.reopen', async ({ id, projectId }: TaskRef) => {
    const task = await onTask(id, async () =>
      touched(toTask(await call<RawTask>(await token(), 'POST', `/task/${id}`, { id, projectId, status: 0 })))
    )
    if (task.status !== 0) throw fail('action_failed', 'TickTick did not reopen the task.')
    upsert(task)
    return { task }
  })

  orca.panels.handle('tasks.completed', async ({ projectId }) => {
    const day = 24 * 60 * 60 * 1000
    const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 23) + '+0000'
    const raw = await call<RawTask[] | null>(await token(), 'POST', '/task/completed', {
      projectIds: [projectId],
      startDate: stamp(Date.now() - 30 * day),
      endDate: stamp(Date.now() + day)
    })
    // The section shows title and date only: leave descriptions out, an answer is capped at 1 MiB.
    const tasks = (raw ?? [])
      .map((t) => ({ ...toTask(t), content: '' }))
      .filter((t) => t.status !== 0)
      .sort((a, b) => (b.completedTime ?? '').localeCompare(a.completedTime ?? ''))
      .slice(0, 100)
    return { tasks }
  })

  orca.panels.handle('task.delete', async ({ id, projectId }: TaskRef) => {
    const key = await token()
    await onTask(id, () => call(key, 'DELETE', `/project/${projectId}/task/${id}`))
    drop(id)
    return { ok: true as const }
  })
}
