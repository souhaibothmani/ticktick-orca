// Runs src/worker.ts's activate(orca) over a mock host, with a fake TickTick behind fetch.
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

type Call = { method: string; url: string; body: unknown }

/** A tiny in-memory TickTick: two projects, an Inbox, and the token "good". */
function fakeTickTick(options: { inboxStatus?: number; projectStatus?: number; singleStatus?: number } = {}) {
  const calls: Call[] = []
  const tasks = [
    { id: 't1', projectId: 'p1', title: 'Write plugin', status: 0, priority: 5, sortOrder: 1 },
    { id: 't2', projectId: 'inbox42', title: 'Inbox thing', status: 0, priority: 0, sortOrder: 1 }
  ]
  const json = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
  const original = globalThis.fetch
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if (String(input) === 'https://ticktick.com/oauth/token') {
      const form = init?.body as URLSearchParams
      calls.push({ method: 'POST', url: 'oauth/token', body: { code: form.get('code') } })
      const basic = (init?.headers as Record<string, string>)?.Authorization
      if (basic !== `Basic ${Buffer.from('cid:csecret').toString('base64')}`) return json({ error: 'invalid_client' }, 401)
      return form.get('code') === 'c-ok' ? json({ access_token: 'good', token_type: 'bearer', expires_in: 15551999 }) : json({ error: 'invalid_grant' }, 400)
    }
    const url = String(input).replace('https://api.ticktick.com/open/v1', '')
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ method, url, body })
    const auth = (init?.headers as Record<string, string>)?.Authorization
    if (auth !== 'Bearer good') return new Response('', { status: 401 })
    if (method === 'GET' && url === '/project')
      return json([
        { id: 'p1', name: 'Finikos', color: '#FFAC38' },
        { id: 'p2', name: 'Old', closed: true }
      ])
    const data = /^\/project\/([^/]+)\/data$/.exec(url)
    if (method === 'GET' && data) {
      const id = data[1]
      if (id === 'inbox' && options.inboxStatus) return new Response('', { status: options.inboxStatus })
      if (id !== 'inbox' && options.projectStatus) return new Response('', { status: options.projectStatus })
      return json({ tasks: tasks.filter((t) => (id === 'inbox' ? t.projectId.startsWith('inbox') : t.projectId === id)) })
    }
    if (method === 'POST' && url === '/task') {
      const task = { id: `t${tasks.length + 1}`, projectId: (body as { projectId?: string }).projectId ?? 'inbox42', status: 0, sortOrder: 9, ...(body as object) }
      tasks.push(task as (typeof tasks)[number])
      return json(task)
    }
    const done = /^\/project\/([^/]+)\/task\/([^/]+)\/complete$/.exec(url)
    if (method === 'POST' && done) {
      const t = tasks.find((x) => x.id === done[2])
      if (!t) return new Response('', { status: 404 })
      // As TickTick does: a repeating task keeps its id, stays open, moves to its next date.
      if ((t as { repeatFlag?: string }).repeatFlag) Object.assign(t, { dueDate: '2026-11-28T23:00:00.000+0000' })
      else t.status = 2
      return new Response('', { status: 200 })
    }
    if (method === 'POST' && url === '/task/completed') {
      const ids = (body as { projectIds: string[] }).projectIds
      return json([
        { id: 'd1', projectId: ids[0], title: 'Older', status: 2, completedTime: '2026-11-01T10:00:00.000+0000' },
        { id: 'd2', projectId: ids[0], title: 'Newer', content: 'a very long prompt', status: 2, completedTime: '2026-11-20T10:00:00.000+0000' }
      ])
    }
    const one = /^\/project\/([^/]+)\/task\/([^/]+)$/.exec(url)
    if (method === 'GET' && one) {
      if (options.singleStatus) return new Response('', { status: options.singleStatus })
      const t = tasks.find((x) => x.id === one[2])
      return t ? json(t) : new Response('', { status: 404 })
    }
    const del = /^\/project\/([^/]+)\/task\/([^/]+)$/.exec(url)
    if (method === 'DELETE' && del) {
      if (!tasks.some((x) => x.id === del[2])) return new Response('', { status: 404 })
      tasks.splice(tasks.findIndex((x) => x.id === del[2]), 1)
      return new Response('', { status: 200 })
    }
    const upd = /^\/task\/([^/]+)$/.exec(url)
    if (method === 'POST' && upd) {
      const t = tasks.find((x) => x.id === upd[1])
      if (!t) return new Response('', { status: 404 })
      Object.assign(t, body)
      return json(t)
    }
    return new Response('', { status: 404 })
  }) as typeof fetch
  return { calls, tasks, realFetch: original, restore: () => (globalThis.fetch = original) }
}

let restore: (() => void) | null = null
afterEach(() => restore?.())

test('refuses a bad token and stores nothing', async () => {
  const api = fakeTickTick()
  restore = api.restore
  const worker = await mountWorker(main, { host: mockHost() })
  await assert.rejects(worker.request('auth.connect', { token: 'bad' }), /401/)
  assert.deepEqual(await worker.request('auth.status'), { connected: false, storedIn: null, app: null })
  await assert.rejects(worker.request('data.load', {}), /Not connected/)
  await worker.deactivate()
})

test('connects, loads open tasks, and keeps the token out of plain storage when a keychain exists', async () => {
  const api = fakeTickTick()
  restore = api.restore
  const host = mockHost({ results: { 'secrets.protection': { status: 'os-keyring' } } })
  const worker = await mountWorker(main, { host })
  const status = await worker.request('auth.connect', { token: '  Bearer good ' })
  assert.deepEqual(status, { connected: true, storedIn: 'keychain', app: null })
  assert.equal(host.data().secrets['ticktick.token'], 'good')
  assert.equal(host.data().storage['ticktick.token'], undefined)

  const data = await worker.request('data.load', {})
  assert.deepEqual(data.projects, [{ id: 'p1', name: 'Finikos', color: '#FFAC38' }])
  assert.deepEqual(data.tasks.map((t) => t.id), ['t1'])
  // Second load inside the cache window: no new call to TickTick.
  const before = api.calls.length
  await worker.request('data.load', {})
  assert.equal(api.calls.length, before)
  await worker.deactivate()
})

test('falls back to plugin storage when there is no keychain', async () => {
  const api = fakeTickTick()
  restore = api.restore
  const host = mockHost({ results: { 'secrets.protection': { status: 'unavailable' } } })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('auth.connect', { token: 'good' }), { connected: true, storedIn: 'storage', app: null })
  assert.equal(host.data().storage['ticktick.token'], 'good')
  assert.deepEqual(await worker.request('auth.disconnect'), { connected: false, storedIn: null, app: null })
  assert.equal(host.data().storage['ticktick.token'], undefined)
  await worker.deactivate()
})

test('create, update, complete, reopen and delete hit the right endpoints and refresh panels', async () => {
  const api = fakeTickTick()
  restore = api.restore
  const host = mockHost({ storage: { 'ticktick.token': 'good' } })
  const worker = await mountWorker(main, { host })
  await worker.request('data.load', {})
  const loadCalls = api.calls.length

  const created = await worker.request('task.create', {
    title: ' New one ',
    projectId: 'p1',
    dueDate: '2026-11-26T23:00:00+0000',
    timeZone: 'Europe/Rome'
  })
  assert.equal(created.task.title, 'New one')
  const create = api.calls.find((c) => c.method === 'POST' && c.url === '/task')
  assert.deepEqual(create?.body, {
    title: 'New one',
    priority: 0,
    projectId: 'p1',
    dueDate: '2026-11-26T23:00:00+0000',
    startDate: '2026-11-26T23:00:00+0000',
    isAllDay: true,
    timeZone: 'Europe/Rome'
  })

  // An Inbox task is created without projectId.
  await worker.request('task.create', { title: 'Inbox one', projectId: 'inbox' })
  assert.equal((api.calls.filter((c) => c.url === '/task').at(-1)?.body as { projectId?: string }).projectId, undefined)

  await worker.request('task.update', { id: 't1', projectId: 'p1', title: 'Renamed', priority: 3, dueDate: null })
  const update = api.calls.find((c) => c.url === '/task/t1')
  assert.deepEqual(update?.body, { id: 't1', projectId: 'p1', title: 'Renamed', priority: 3, dueDate: null, startDate: null })

  assert.deepEqual(await worker.request('task.complete', { id: 't1', projectId: 'p1' }), { task: null })
  assert.deepEqual(worker.posts.at(-1), { event: 'task.removed', payload: { id: 't1' } })

  const reopened = await worker.request('task.reopen', { id: 't1', projectId: 'p1' })
  assert.equal(reopened.task.status, 0)
  assert.equal(worker.posts.at(-1)?.event, 'task.upserted')

  await worker.request('task.delete', { id: 't2', projectId: 'inbox42' })
  assert.ok(api.calls.some((c) => c.method === 'DELETE' && c.url === '/project/inbox42/task/t2'))
  // Six changes, six calls: no full reload after each one (TickTick allows 100 calls a minute).
  assert.equal(api.calls.length - loadCalls, 6)
  // Small events only: a post is capped at 256 KiB, so the full lists never travel as an event.
  assert.deepEqual(
    worker.posts.map((p) => p.event),
    ['data.reloaded', 'task.upserted', 'task.upserted', 'task.upserted', 'task.removed', 'task.upserted', 'task.removed']
  )
  const cached = await worker.request('data.load', {})
  assert.deepEqual(cached.tasks.map((t) => t.id).sort(), ['t1', 't3', 't4'])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('an empty title is refused before calling TickTick', async () => {
  const api = fakeTickTick()
  restore = api.restore
  const worker = await mountWorker(main, { host: mockHost({ storage: { 'ticktick.token': 'good' } }) })
  await assert.rejects(worker.request('task.create', { title: '   ' }), /needs a title/)
  await assert.rejects(worker.request('task.update', { id: 't1', projectId: 'p1', title: ' ' }), /needs a title/)
  assert.equal(api.calls.length, 0)
  await worker.deactivate()
})

test('the Inbox is not read: the panel does not show it', async () => {
  const api = fakeTickTick()
  restore = api.restore
  const worker = await mountWorker(main, { host: mockHost({ storage: { 'ticktick.token': 'good' } }) })
  const data = await worker.request('data.load', {})
  assert.deepEqual(data.tasks.map((t) => t.id), ['t1'])
  assert.deepEqual(api.calls.map((c) => c.url), ['/project', '/project/p1/data'])
  await worker.deactivate()
})

test('a repeating task is read back after complete and stays open with its next date', async () => {
  const api = fakeTickTick()
  restore = api.restore
  Object.assign(api.tasks[0], { repeatFlag: 'RRULE:FREQ=DAILY;INTERVAL=1', dueDate: '2026-11-27T23:00:00.000+0000' })
  const worker = await mountWorker(main, { host: mockHost({ storage: { 'ticktick.token': 'good' } }) })
  const answer = await worker.request('task.complete', { id: 't1', projectId: 'p1', repeats: true })
  assert.equal(answer.task?.status, 0)
  assert.equal(answer.task?.dueDate, '2026-11-28T23:00:00.000+0000')
  assert.equal(answer.task?.repeatFlag, 'RRULE:FREQ=DAILY;INTERVAL=1')
  assert.equal(worker.posts.at(-1)?.event, 'task.upserted')
  await worker.deactivate()
})

test('a task gone in TickTick is dropped from the lists and reported as conflict', async () => {
  const api = fakeTickTick()
  restore = api.restore
  const worker = await mountWorker(main, { host: mockHost({ storage: { 'ticktick.token': 'good' } }) })
  await worker.request('data.load', {})
  api.tasks.splice(0, 1)
  await assert.rejects(worker.request('task.delete', { id: 't1', projectId: 'p1' }), (e: unknown) => (e as { code?: string }).code === 'conflict')
  // A 404 while loading a list is not a conflict: the panel must not reload on it.
  api.tasks.length = 0
  assert.deepEqual(worker.posts.at(-1), { event: 'task.removed', payload: { id: 't1' } })
  assert.ok(!(await worker.request('data.load', {})).tasks.some((t) => t.id === 't1'))
  await worker.deactivate()
})

test('two loads at once share one reload', async () => {
  const api = fakeTickTick()
  restore = api.restore
  const worker = await mountWorker(main, { host: mockHost({ storage: { 'ticktick.token': 'good' } }) })
  await Promise.all([worker.request('data.load', { fresh: true }), worker.request('data.load', { fresh: true })])
  assert.equal(api.calls.filter((c) => c.url === '/project').length, 1)
  await worker.deactivate()
})

test('a list that answers 404 fails the load as action_failed, not conflict', async () => {
  const api = fakeTickTick({ projectStatus: 404 })
  restore = api.restore
  const worker = await mountWorker(main, { host: mockHost({ storage: { 'ticktick.token': 'good' } }) })
  await assert.rejects(worker.request('data.load', {}), (e: unknown) => (e as { code?: string }).code === 'action_failed')
  await worker.deactivate()
})

test('a repeating task whose read-back fails is still reported as completed', async () => {
  const api = fakeTickTick({ singleStatus: 429 })
  restore = api.restore
  Object.assign(api.tasks[0], { repeatFlag: 'RRULE:FREQ=DAILY;INTERVAL=1' })
  const worker = await mountWorker(main, { host: mockHost({ storage: { 'ticktick.token': 'good' } }) })
  assert.deepEqual(await worker.request('task.complete', { id: 't1', projectId: 'p1', repeats: true }), { task: null })
  assert.deepEqual(worker.posts.at(-1), { event: 'task.removed', payload: { id: 't1' } })
  await worker.deactivate()
})

test('completed tasks of one list: one call, newest first, last 30 days', async () => {
  const api = fakeTickTick()
  restore = api.restore
  const worker = await mountWorker(main, { host: mockHost({ storage: { 'ticktick.token': 'good' } }) })
  const { tasks } = await worker.request('tasks.completed', { projectId: 'p1' })
  assert.deepEqual(tasks.map((t) => t.id), ['d2', 'd1'])
  assert.equal(tasks[0].completedTime, '2026-11-20T10:00:00.000+0000')
  assert.equal(tasks[0].content, '', 'descriptions stay out of the answer')
  assert.equal(api.calls.length, 1)
  const body = api.calls[0].body as { projectIds: string[]; startDate: string; endDate: string }
  assert.deepEqual(body.projectIds, ['p1'])
  const days = (Date.parse(body.endDate.replace('+0000', 'Z')) - Date.parse(body.startDate.replace('+0000', 'Z'))) / 86_400_000
  assert.equal(Math.round(days), 31)
  await worker.deactivate()
})

test('the kept copy answers at once after a restart; an old one reloads behind it', async () => {
  const api = fakeTickTick()
  restore = api.restore
  const host = mockHost({ storage: { 'ticktick.token': 'good' } })
  const first = await mountWorker(main, { host })
  await first.request('data.load', {})
  await first.request('task.create', { title: 'Kept', projectId: 'p1' })
  await first.deactivate()
  await new Promise((r) => setTimeout(r, 0))
  const kept = host.data().storage['ticktick.data'] as { tasks: { title: string; modifiedTime: string | null }[]; loadedAt: number }
  assert.deepEqual(kept.tasks.map((t) => t.title).sort(), ['Kept', 'Write plugin'])
  assert.ok(kept.tasks.find((t) => t.title === 'Kept')?.modifiedTime, 'a change made here carries a time')

  // A new start, copy still young: no call to TickTick at all.
  const second = await mountWorker(main, { host })
  const before = api.calls.length
  const young = await second.request('data.load', {})
  assert.deepEqual(young.tasks.map((t) => t.title).sort(), ['Kept', 'Write plugin'])
  assert.equal(api.calls.length, before)
  await second.deactivate()

  // A start with an old copy: it answers at once, then the reload lands and is announced.
  const third = await mountWorker(main, { host: mockHost({ storage: { 'ticktick.token': 'good', 'ticktick.data': { ...kept, loadedAt: 1 } } }) })
  const old = await third.request('data.load', {})
  assert.equal(old.loadedAt, 1)
  for (let i = 0; i < 50 && !third.posts.some((p) => p.event === 'data.reloaded'); i++) await new Promise((r) => setTimeout(r, 5))
  assert.ok(third.posts.some((p) => p.event === 'data.reloaded'), 'reload announced')
  assert.notEqual((await third.request('data.load', {})).loadedAt, 1)
  await third.deactivate()
})

test('a change made while a reload is on its way is not lost', async () => {
  const api = fakeTickTick()
  restore = api.restore
  const worker = await mountWorker(main, { host: mockHost({ storage: { 'ticktick.token': 'good' } }) })
  await worker.request('data.load', {})
  // The reload reads TickTick first; the create lands while it is on its way.
  const slow = globalThis.fetch
  let release: () => void = () => undefined
  const gate = new Promise<void>((r) => (release = r))
  const snapshot = JSON.parse(JSON.stringify(api.tasks.filter((t) => t.projectId === 'p1')))
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if (String(input).endsWith('/project/p1/data')) {
      await gate
      return new Response(JSON.stringify({ tasks: snapshot }), { status: 200 })
    }
    return slow(input, init)
  }) as typeof fetch
  const reload = worker.request('data.load', { fresh: true })
  await new Promise((r) => setTimeout(r, 5))
  await worker.request('task.create', { title: 'During', projectId: 'p1' })
  await worker.request('task.delete', { id: 't1', projectId: 'p1' })
  release()
  const data = await reload
  globalThis.fetch = slow
  assert.deepEqual(data.tasks.map((t) => t.title), ['During'])
  await worker.deactivate()
})

test('disconnect forgets the kept lists', async () => {
  const api = fakeTickTick()
  restore = api.restore
  const host = mockHost({ storage: { 'ticktick.token': 'good' } })
  const worker = await mountWorker(main, { host })
  await worker.request('data.load', {})
  await new Promise((r) => setTimeout(r, 0))
  assert.ok(host.data().storage['ticktick.data'])
  await worker.request('auth.disconnect')
  assert.equal(host.data().storage['ticktick.data'], undefined)
  await worker.deactivate()
})

test('a failed background reload is not retried on every ask, and many panels share one', async () => {
  const api = fakeTickTick()
  restore = api.restore
  const old = { projects: [{ id: 'p1', name: 'Finikos', color: null }], tasks: [], loadedAt: 1 }
  const worker = await mountWorker(main, { host: mockHost({ storage: { 'ticktick.token': 'good', 'ticktick.data': old } }) })
  const real = globalThis.fetch
  globalThis.fetch = (async () => new Response('', { status: 429 })) as typeof fetch
  await worker.request('data.load', {})
  for (let i = 0; i < 50 && !worker.logs.some((l) => l.includes('background reload failed')); i++) await new Promise((r) => setTimeout(r, 5))
  assert.ok(worker.logs.some((l) => l.includes('background reload failed')))
  globalThis.fetch = real
  const before = api.calls.length
  await Promise.all([worker.request('data.load', {}), worker.request('data.load', {}), worker.request('data.load', {})])
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(api.calls.length, before, 'no new reload inside the backoff')
  await worker.deactivate()
})

test('a refused token in a background reload shows Connect', async () => {
  const api = fakeTickTick()
  restore = api.restore
  const old = { projects: [], tasks: [], loadedAt: 1 }
  const worker = await mountWorker(main, { host: mockHost({ storage: { 'ticktick.token': 'revoked', 'ticktick.data': old } }) })
  await worker.request('data.load', {})
  for (let i = 0; i < 50 && !worker.posts.some((p) => p.event === 'auth.changed'); i++) await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(worker.posts.find((p) => p.event === 'auth.changed')?.payload, { connected: false, storedIn: null, app: null })
  // The next open says so at once, not after the backoff.
  await assert.rejects(worker.request('data.load', {}), (e: unknown) => (e as { code?: string }).code === 'not_permitted')
  await worker.deactivate()
})

test('sign-in with your own TickTick app: address, code for a token, app kept for the next time', async () => {
  const api = fakeTickTick()
  restore = api.restore
  const worker = await mountWorker(main, { host: mockHost() })
  await assert.rejects(worker.request('auth.start', {}), /client ID and the client secret/)
  await assert.rejects(worker.request('auth.start', { clientId: 'cid' }), /both/)
  const { flowId, url } = await worker.request('auth.start', { clientId: ' cid ', clientSecret: 'csecret' })
  const u = new URL(url)
  assert.equal(u.origin + u.pathname, 'https://ticktick.com/oauth/authorize')
  assert.equal(u.searchParams.get('redirect_uri'), 'http://localhost:47914/')
  assert.equal(u.searchParams.get('scope'), 'tasks:read tasks:write')
  const state = u.searchParams.get('state')
  await assert.rejects(worker.request('auth.finish', { flowId, redirect: 'http://localhost:47914/?code=c-ok&state=other' }), /another sign-in/)
  await assert.rejects(worker.request('auth.finish', { flowId, redirect: `http://localhost:47914/?code=c-bad&state=${state}` }), /Sign-in failed/)
  // A failed finish lets a second paste try again.
  const st = await worker.request('auth.finish', { flowId, redirect: `http://localhost:47914/?code=c-ok&state=${state}` })
  assert.deepEqual(st, { connected: true, storedIn: st.storedIn, app: { clientId: 'cid' } })
  assert.equal(api.calls.find((c) => c.url === 'oauth/token' && (c.body as Record<string, string>).code === 'c-ok')?.body && true, true)
  // The secret never comes back to the panel; the next sign-in needs no ID or secret.
  assert.ok(!JSON.stringify(st).includes('csecret'))
  const again = await worker.request('auth.start', {})
  assert.ok(again.url.includes('client_id=cid'))
  assert.equal((await worker.request('auth.forgetApp')).app, null)
})

test('sign-in through the local port: the browser comes back, the token is kept, the port closes', async () => {
  const api = fakeTickTick()
  restore = api.restore
  const worker = await mountWorker(main, { host: mockHost() })
  const { url, listening } = await worker.request('auth.start', { clientId: 'cid', clientSecret: 'csecret' })
  // Port 47914 held by something else (a real sign-in in Orca): this part cannot run here.
  if (!listening) {
    await worker.deactivate()
    return
  }
  const state = new URL(url).searchParams.get('state')
  // The real fetch, to the worker's own server (the fake only knows TickTick).
  const local = (q: string) => api.realFetch(`http://127.0.0.1:47914/?${q}`)
  assert.equal((await local('code=c-ok&state=wrong')).status, 404)
  const back = await local(`code=c-ok&state=${state}`)
  assert.equal(back.status, 200)
  assert.match(await back.text(), /TickTick connected/)
  for (let i = 0; i < 50 && !worker.posts.some((p) => p.event === 'auth.flow'); i++) await new Promise((r) => setTimeout(r, 5))
  assert.equal((worker.posts.find((p) => p.event === 'auth.flow')?.payload as { ok?: boolean } | undefined)?.ok, true)
  assert.equal((await worker.request('auth.status')).connected, true)
  // A second start overtakes nothing now and listens again; Cancel frees the port.
  const again = await worker.request('auth.start', {})
  assert.equal(again.listening, true)
  await worker.request('auth.cancel')
  await new Promise((r) => setTimeout(r, 50))
  await assert.rejects(local('code=x&state=y'))
  await worker.deactivate()
})
