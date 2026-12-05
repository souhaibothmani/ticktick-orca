// The panel's pure logic (panel/logic.js), run in Node by `orca plugin test .`.
import { assert, test } from 'orca/testing'
import * as L from '../panel/logic.js'
import type { TickTask } from './protocol'

function task(extra: Partial<TickTask> = {}): TickTask {
  return {
    id: 't1',
    projectId: 'p1',
    title: 'ISTAT',
    content: 'notes',
    dueDate: null,
    isAllDay: true,
    priority: 0,
    status: 0,
    sortOrder: 0,
    repeatFlag: null,
    completedTime: null,
    modifiedTime: null,
    createdTime: null,
    ...extra
  }
}

function midnight(offset: number): string {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() + offset)
  return d.toISOString().slice(0, 19) + '+0000'
}

test('dates: TickTick format in and out, local day kept', () => {
  const due = L.toTickDate('2026-12-01')
  assert.equal(due, new Date(2026, 11, 1).toISOString().slice(0, 19) + '+0000')
  assert.equal(L.dueKey(task({ dueDate: due })), '2026-12-01')
  assert.equal(L.toTickDate('2026-13-40'), null)
  assert.equal(L.toTickDate('2026-02-30'), null)
  assert.equal(L.parseDue(null), null)
})

test('due labels and their colour', () => {
  const now = new Date(2026, 10, 26, 15)
  assert.deepEqual(L.dueLabel('2026-11-26', now), { label: 'Today', kind: 'today' })
  assert.deepEqual(L.dueLabel('2026-11-27', now), { label: 'Tomorrow', kind: 'later' })
  assert.deepEqual(L.dueLabel('2026-11-25', now), { label: 'Yesterday', kind: 'overdue' })
  assert.equal(L.dueLabel('2026-11-10', now)?.kind, 'overdue')
  assert.equal(L.dueLabel('', now), null)
})

test('tasks of a list: dated first by date, then priority, then TickTick order', () => {
  const all = [
    task({ id: 'a', sortOrder: 2 }),
    task({ id: 'b', dueDate: midnight(3) }),
    task({ id: 'c', dueDate: midnight(-1) }),
    task({ id: 'd', priority: 5, sortOrder: 9 }),
    task({ id: 'x', projectId: 'p2' })
  ]
  assert.deepEqual(L.tasksOf('p1', all).map((t: TickTask) => t.id), ['c', 'b', 'd', 'a'])
})

test('tasks of a list: the most recently created, edited or reopened first', () => {
  const all = [
    task({ id: 'old', createdTime: '2026-11-01T10:00:00.000+0000', modifiedTime: '2026-11-02T10:00:00.000+0000' }),
    task({ id: 'edited', createdTime: '2026-10-01T10:00:00.000+0000', modifiedTime: '2026-11-30T10:00:00.000+0000' }),
    task({ id: 'new', createdTime: '2026-11-29T10:00:00.000+0000' }),
    task({ id: 'unknown', dueDate: midnight(-1), priority: 5 })
  ]
  assert.deepEqual(L.tasksOf('p1', all).map((t: TickTask) => t.id), ['edited', 'new', 'old', 'unknown'])
  assert.equal(L.recentAt(task()), 0)
})

test('list names: the leading emoji comes apart from the text', () => {
  assert.deepEqual(L.splitName('🧡Finikos'), { emoji: '🧡', text: 'Finikos' })
  assert.deepEqual(L.splitName('🇧🇬VVS Growth'), { emoji: '🇧🇬', text: 'VVS Growth' })
  assert.deepEqual(L.splitName('🌿 VIVO SYSTEMS'), { emoji: '🌿', text: 'VIVO SYSTEMS' })
  assert.deepEqual(L.splitName('❤️‍🔥Hot'), { emoji: '❤️‍🔥', text: 'Hot' })
  assert.deepEqual(L.splitName('General'), { emoji: '', text: 'General' })
  assert.deepEqual(L.splitName('2026 plans'), { emoji: '', text: '2026 plans' })
  assert.deepEqual(L.splitName('🧡'), { emoji: '', text: '🧡' })
  assert.deepEqual(L.splitName('🇧🇬'), { emoji: '', text: '🇧🇬' })
  assert.deepEqual(L.splitName('🧡 '), { emoji: '', text: '🧡 ' })
  assert.deepEqual(L.splitName('© Legal'), { emoji: '', text: '© Legal' })
  assert.deepEqual(L.splitName('👍🏽Done'), { emoji: '👍🏽', text: 'Done' })
  assert.deepEqual(L.splitName('🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}London'), { emoji: '🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}', text: 'London' })
})

test('patchOf sends only touched fields, and holds back a bad one alone', () => {
  const t = task({ priority: 3 })
  const base = L.fieldsOf(t)
  const d = { ...base, taskId: 't1', base }
  assert.deepEqual(L.patchOf(d, t, 'Europe/Rome'), { patch: null, held: false })
  assert.deepEqual(L.patchOf({ ...d, content: 'more' }, t, 'Europe/Rome'), {
    patch: { id: 't1', projectId: 'p1', content: 'more' },
    held: false
  })
  // Empty title held, description still goes.
  assert.deepEqual(L.patchOf({ ...d, title: ' ', content: 'x' }, t, 'Europe/Rome'), {
    patch: { id: 't1', projectId: 'p1', content: 'x' },
    held: true
  })
  // Unfinished date held; a cleared date is null; a full date carries zone and all-day.
  assert.equal(L.patchOf({ ...d, due: '2026-1' }, t, 'Europe/Rome').held, true)
  assert.deepEqual(L.patchOf({ ...d, due: '' , base: { ...base, due: '2026-12-01' } }, t, 'Europe/Rome').patch, {
    id: 't1',
    projectId: 'p1',
    dueDate: null
  })
  assert.deepEqual(L.patchOf({ ...d, due: '2026-12-01' }, t, 'Europe/Rome').patch, {
    id: 't1',
    projectId: 'p1',
    dueDate: L.toTickDate('2026-12-01'),
    isAllDay: true,
    timeZone: 'Europe/Rome'
  })
  // A title with an end space is not "touched" once TickTick has the trimmed one.
  assert.equal(L.patchOf({ ...d, title: 'ISTAT ' }, t, 'Europe/Rome').patch, null)
})

test('followTask: news from elsewhere reaches untouched fields only, and keeps an end space', () => {
  const t = task()
  const base = L.fieldsOf(t)
  const typing = { ...base, taskId: 't1', base, content: 'typed here', title: 'Hello ' }
  const elsewhere = task({ priority: 1, content: 'changed elsewhere', title: 'Hello' })
  const next = L.followTask(typing, elsewhere)
  assert.equal(next.priority, '1', 'untouched priority follows')
  assert.equal(next.content, 'typed here', 'touched description stays')
  assert.equal(next.title, 'Hello ', 'the space is not trimmed away')
  assert.deepEqual(next.base, L.fieldsOf(elsewhere))
  // Then only the description is sent: the priority set elsewhere is not overwritten.
  assert.deepEqual(L.patchOf(next, elsewhere, 'Europe/Rome').patch, { id: 't1', projectId: 'p1', content: 'typed here' })
})

test('keptState: a kept edit is sent only over the value it was made on', () => {
  assert.equal(L.keptState('content', 'typed', 'old', 'old'), 'keep')
  assert.equal(L.keptState('content', 'typed', 'old', 'typed'), 'saved')
  assert.equal(L.keptState('content', 'typed', 'old', 'changed elsewhere'), 'changed')
  assert.equal(L.keptState('title', 'Hello ', 'Hell', 'Hello'), 'saved', 'TickTick trims the title')
  assert.equal(L.keptState('due', '', '2026-12-01', '2026-12-01'), 'keep', 'a cleared date')
})

test('copy text: title, due and priority when set, then the description', () => {
  assert.equal(L.copyTextOf(task({ content: '' })), 'ISTAT')
  assert.equal(L.copyTextOf(task({ title: '  ', content: '  ' })), 'Untitled')
  assert.equal(L.copyTextOf(task({ content: '\n\n  first line\nsecond line \n' })), 'ISTAT\n\n  first line\nsecond line')
  const at = new Date(2026, 11, 5, 14, 0).toISOString().slice(0, 19) + '+0000'
  assert.equal(
    L.copyTextOf(task({ title: 'Call the bakery', dueDate: at, isAllDay: false, priority: 5, content: 'Ask about Saturday.' })),
    'Call the bakery\nDue: Sat 5 Dec 2026, 14:00\nPriority: High\n\nAsk about Saturday.'
  )
  const day = L.toTickDate('2026-12-07')
  assert.equal(L.copyTextOf(task({ dueDate: day, content: '' })), 'ISTAT\nDue: Mon 7 Dec 2026')
  assert.equal(L.copyTextOf(task({ priority: 1, content: '' })), 'ISTAT\nPriority: Low')
  assert.equal(L.copyTextOf(task({ priority: 3, content: '' })), 'ISTAT\nPriority: Medium')
})
