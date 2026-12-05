// Drives the real panel (panel/app.js) against dev/mock.js in headless Chromium: screenshots of
// every screen plus the typing checks a unit test cannot see (focus, scroll, undo across saves).
//
//   python3 -m http.server 8765 --bind 127.0.0.1 --directory .   (from the repo root)
//   CHROME=/path/to/chrome-headless-shell node dev/check.mjs out/   (PORT=... for another port)
// Needs playwright-core installed next to it (npm i playwright-core); not a repo dependency.
import { chromium } from 'playwright-core'
const out = process.argv[2] || '.'
const url = `http://127.0.0.1:${process.env.PORT || 8765}/dev/harness.html`
const browser = await chromium.launch({ executablePath: process.env.CHROME })
const page = await browser.newPage({ viewport: { width: 380, height: 760 }, deviceScaleFactor: 2 })
const errors = []
page.on('pageerror', (e) => errors.push(String(e)))
const fail = (m) => { console.log('FAIL', m); process.exitCode = 1 }
const snap = async (n) => { await page.waitForTimeout(150); await page.screenshot({ path: `${out}/${n}.png` }) }

await page.goto(url + '#connect'); await snap('0-connect')
await page.goto(url); await page.evaluate(() => sessionStorage.clear()); await page.goto(url); await snap('1-lists')
await page.click('text=VVS Growth'); await snap('2-tasks')

// Add task keeps its text through a redraw and stays focused for the next one.
await page.click('[aria-label="Add task"]'); await page.keyboard.type('half typ')
await page.click('[aria-label="Refresh"]'); await page.waitForTimeout(200)
const kept = await page.inputValue('[aria-label="Add task"]')
if (kept !== 'half typ') fail('add task lost its text on redraw: ' + kept)
await page.click('[aria-label="Add task"]'); await page.keyboard.press('End'); await page.keyboard.type('ed'); await page.keyboard.press('Enter')
await page.waitForTimeout(200)
if ((await page.inputValue('[aria-label="Add task"]')) !== '') fail('add task not cleared after create')
if ((await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))) !== 'Add task') fail('add task lost focus after Enter')

await page.click('[aria-label="Complete Verifica LINK offerta"]'); await snap('3-confirm')
await page.click('text=Cancel')

// The row's Copy button copies the task (title, due, priority) and neither opens nor completes it.
await page.evaluate(() => {
  window.__copies = []
  const orig = document.execCommand.bind(document)
  document.execCommand = (cmd, ...rest) => {
    if (cmd === 'copy') window.__copies.push(document.activeElement?.value)
    return orig(cmd, ...rest)
  }
})
const copyRow = page.locator('.task', { hasText: 'Verifica LINK offerta' }).locator('[aria-label="Copy task"]')
await page.mouse.move(0, 0)
if ((await copyRow.evaluate((b) => getComputedStyle(b).opacity)) !== '0') fail('row Copy button shown without hover')
await page.locator('.task', { hasText: 'Verifica LINK offerta' }).hover()
await copyRow.click(); await page.waitForTimeout(100); await snap('2b-copied')
const copied = await page.evaluate(() => window.__copies.at(-1))
const today = new Date()
const dayText = `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][today.getDay()]} ${today.getDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][today.getMonth()]} ${today.getFullYear()}`
if (copied !== `Verifica LINK offerta\nDue: ${dayText}\nPriority: High`) fail('row copy text wrong: ' + JSON.stringify(copied))
if (!(await page.isVisible('[aria-label="Add task"]'))) fail('row Copy opened the task')
if (await page.isVisible('text=Complete “Verifica LINK offerta”?')) fail('row Copy asked to complete the task')
if (!(await copyRow.evaluate((b) => b.classList.contains('on')))) fail('row Copy shows no check after copying')
await page.waitForTimeout(1700)
if (await copyRow.evaluate((b) => b.classList.contains('on'))) fail('row Copy check did not go away')
// By keyboard: the button takes the focus (and shows), Enter copies and stays on the list.
await page.mouse.move(0, 0)
await page.locator('.task', { hasText: 'Planifichiamo PUNTI DISCUSSIONE' }).focus(); await page.keyboard.press('Tab'); await page.keyboard.press('Tab')
const focused = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))
if (focused !== 'Copy task') fail('Tab from a row does not reach its Copy button: ' + focused)
else {
  if ((await page.evaluate(() => getComputedStyle(document.activeElement).opacity)) !== '1') fail('focused row Copy button not shown')
  await page.keyboard.press('Enter'); await page.waitForTimeout(100)
  if ((await page.evaluate(() => window.__copies.at(-1))) !== 'Planifichiamo PUNTI DISCUSSIONE\nPriority: Medium\n\nx') fail('keyboard copy text wrong')
  if (!(await page.isVisible('[aria-label="Add task"]'))) fail('Enter on Copy opened the task')
}
await page.click('button.section'); await page.waitForTimeout(200)
await page.locator('[data-k="body"]').evaluate((b) => (b.scrollTop = 9999)); await snap('4-completed')
await page.locator('[data-k="body"]').evaluate((b) => (b.scrollTop = 0))

// Task page: typing across an autosave keeps focus, text, scroll and undo.
await page.click('text=Long prompt')
await page.click('[aria-label="Description"]'); await page.keyboard.press('Control+End')
await page.locator('[data-k="body"]').evaluate((b) => (b.scrollTop = b.scrollHeight))
const before = await page.locator('[data-k="body"]').evaluate((b) => b.scrollTop)
await page.keyboard.type(' end', { delay: 20 })
await page.waitForTimeout(2800)
const after = await page.locator('[data-k="body"]').evaluate((b) => b.scrollTop)
if (Math.abs(after - before) > 40) fail(`page jumped on autosave: ${before} -> ${after}`)
await page.keyboard.type(' more', { delay: 20 })
const val = await page.inputValue('[aria-label="Description"]')
if (!val.endsWith(' end more')) fail('lost typing across autosave: ' + val.slice(-30))
await page.keyboard.press('Control+z')
if ((await page.inputValue('[aria-label="Description"]')) === val) fail('undo did nothing after an autosave')
await page.click('.back'); await page.waitForTimeout(300)

await page.click('text=nuova implemenazione'); await snap('5-task')
// The task page's Copy button copies what the page shows.
await page.click('.detail-bar [aria-label="Copy task"]'); await page.waitForTimeout(100)
if ((await page.evaluate(() => window.__copies.at(-1))) !== 'nuova implemenazione di "inserimento lead dopo richiesta cliente" -> slack\n\nciao come stai') fail('task page copy text wrong: ' + JSON.stringify(await page.evaluate(() => window.__copies.at(-1))))
if (!(await page.isVisible('.detail-bar .copy.on'))) fail('task page Copy shows no check')
await page.click('[aria-label="Title"]'); await page.keyboard.press('End'); await page.keyboard.press('Enter')
if ((await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))) !== 'Description') fail('Enter in title did not move to description')
await page.click('[aria-label="Priority"]'); await snap('6-priority')
await page.click('.menu >> text=High priority'); await page.waitForTimeout(300); await snap('7-after-priority')

console.log('saves sent:', (await page.evaluate(() => window.__sent || [])).length)

// The panel comes back where it was, with what was typed (Orca closes it on a panel switch).
await page.click('.back'); await page.waitForTimeout(300)
await page.click('[aria-label="Add task"]'); await page.keyboard.type('add draft')
await page.click('text=Planifichiamo PUNTI DISCUSSIONE')
await page.click('[aria-label="Description"]'); await page.keyboard.press('Control+End'); await page.keyboard.type(' typed then left')
await page.waitForTimeout(500)
await page.reload(); await page.waitForTimeout(400); await snap('8-restored-task')
if ((await page.inputValue('[aria-label="Title"]').catch(() => '')) !== 'Planifichiamo PUNTI DISCUSSIONE') fail('task page not restored after reload')
else if ((await page.inputValue('[aria-label="Description"]')) !== 'x typed then left') fail('task draft not restored: ' + (await page.inputValue('[aria-label="Description"]')))
// The restored draft is sent after the typing pause, then dropped from what is kept.
await page.waitForTimeout(2900)
if (!(await page.evaluate(() => (window.__sent || []).some((p) => p.content === 'x typed then left')))) fail('restored draft was not saved')
if (await page.evaluate(() => JSON.stringify(JSON.parse(sessionStorage.getItem('mock.storage.panel.kept')).drafts || {}).includes('typed then left'))) fail('saved draft still kept')
await page.click('.back'); await page.waitForTimeout(300)
if ((await page.inputValue('[aria-label="Add task"]')) !== 'add draft') fail('add task text not restored')

// Typed and the panel closed at once: the hide flush keeps it.
await page.click('text=GDPR check'); await page.click('[aria-label="Title"]'); await page.keyboard.press('End'); await page.keyboard.type(' now')
await page.reload(); await page.waitForTimeout(400)
if ((await page.inputValue('[aria-label="Title"]').catch(() => '')) !== 'GDPR check now') fail('quick close lost the title draft')

// A kept draft whose field changed in TickTick meanwhile is dropped, not sent over the change.
await page.waitForTimeout(2900)
await page.click('.back'); await page.waitForTimeout(300)
await page.click('text=Registra fathom CS'); await page.click('[aria-label="Description"]'); await page.keyboard.type('old text')
await page.waitForTimeout(500)
await page.evaluate(() => sessionStorage.setItem('mock.changed', JSON.stringify({ f: { content: 'changed in TickTick' } })))
await page.reload(); await page.waitForTimeout(3200); await snap('8b-dropped-draft')
if (await page.evaluate(() => (window.__sent || []).some((p) => p.content === 'old text'))) fail('kept draft sent over a newer TickTick change')
if ((await page.inputValue('[aria-label="Description"]').catch(() => '')) !== 'changed in TickTick') fail('dropped draft still shown: ' + (await page.inputValue('[aria-label="Description"]').catch(() => '?')))
if (!(await page.isVisible('text=Unsaved edit dropped'))) fail('no note for the dropped draft')
if (await page.evaluate(() => JSON.stringify(JSON.parse(sessionStorage.getItem('mock.storage.panel.kept')).drafts || {}).includes('old text'))) fail('dropped draft still kept')

// While a restored draft waits for the fresh read, its fields cannot be typed in: a third value
// in TickTick then replaces the draft, with nothing typed left over it.
// (The mock's tasks start over on each reload: the draft is typed on a task the reload keeps as is.)
await page.waitForTimeout(500)
await page.click('.back'); await page.waitForTimeout(300)
await page.click('text=Onboarding -> migliorare offerta'); await page.click('[aria-label="Description"]'); await page.keyboard.type('waits')
await page.waitForTimeout(500)
await page.evaluate(() => {
  sessionStorage.setItem('mock.changed', JSON.stringify({ g: { content: 'third value' } }))
  sessionStorage.setItem('mock.slowFresh', '1500')
})
await page.reload(); await page.waitForTimeout(400)
if (!(await page.locator('[aria-label="Description"]').evaluate((e) => e.readOnly).catch(() => false))) fail('restored field not readonly while waiting for the fresh read')
if (!(await page.textContent('[data-k="save-state"]')).startsWith('Checking TickTick')) fail('no Checking TickTick footer while waiting')
await page.click('[aria-label="Description"]'); await page.keyboard.press('Control+End'); await page.keyboard.type(' typed early')
if ((await page.inputValue('[aria-label="Description"]')).includes('typed early')) fail('typing went into a restored field before the fresh read')
await page.waitForTimeout(1600); await snap('8c-checked')
if ((await page.inputValue('[aria-label="Description"]')) !== 'third value') fail('field does not show TickTick\'s third value: ' + (await page.inputValue('[aria-label="Description"]')))
if (await page.locator('[aria-label="Description"]').evaluate((e) => e.readOnly)) fail('field still readonly after the fresh read')
const foot = () => page.textContent('[data-k="save-state"]').catch(() => '')
if ((await foot()) !== 'Saved') fail('footer not Saved after the dropped draft: ' + (await foot()))
await page.waitForTimeout(2800)
if (await page.evaluate(() => (window.__sent || []).some((p) => /waits|typed early/.test(p.content || '')))) fail('a draft was sent over TickTick\'s third value')

// A fresh read that fails: the footer says so, Refresh shows, and a later Refresh unlocks.
await page.click('.back'); await page.waitForTimeout(300)
await page.click('text=Fai video utilizzo'); await page.click('[aria-label="Description"]'); await page.keyboard.type('retry')
await page.waitForTimeout(500)
await page.evaluate(() => sessionStorage.setItem('mock.failFresh', '1'))
await page.reload(); await page.waitForTimeout(500); await snap('8d-check-failed')
if (!(await foot()).startsWith('Not saved')) fail('failed fresh read leaves the footer as is: ' + (await foot()))
if (!(await page.locator('[aria-label="Description"]').evaluate((e) => e.readOnly).catch(() => false))) fail('field unlocked without a fresh read')
await page.click('[aria-label="Refresh"]'); await page.waitForTimeout(300)
if (await page.locator('[aria-label="Description"]').evaluate((e) => e.readOnly)) fail('Refresh did not unlock the field')
await page.waitForTimeout(2800)
if (!(await page.evaluate(() => (window.__sent || []).some((p) => p.content === 'retry')))) fail('draft not saved after Refresh')

// A slow storage: drafts typed before the stored ones came in are added to them, not written over.
await page.evaluate(() => {
  const k = JSON.parse(sessionStorage.getItem('mock.storage.panel.kept'))
  k.nav = { screen: 'lists' }
  k.drafts = { ...k.drafts, 'add:p4': { at: Date.now(), text: 'stored add' } }
  sessionStorage.setItem('mock.storage.panel.kept', JSON.stringify(k))
  sessionStorage.setItem('mock.slowStorage', '4000')
})
await page.reload(); await page.waitForTimeout(3300)
await page.click('text=Board Of Innovation'); await page.click('[aria-label="Add task"]'); await page.keyboard.type('early add')
await page.waitForTimeout(2000)
const drafts = await page.evaluate(() => JSON.parse(sessionStorage.getItem('mock.storage.panel.kept')).drafts || {})
if (drafts['add:p4']?.text !== 'stored add') fail('early draft wiped the stored drafts: ' + JSON.stringify(drafts))
if (drafts['add:p2']?.text !== 'early add') fail('early draft not kept: ' + JSON.stringify(drafts))

// The stored drafts come in just after loadKept() gave up (3 s): a draft typed after that is
// added to them, not written over them.
await page.evaluate(() => {
  const k = JSON.parse(sessionStorage.getItem('mock.storage.panel.kept'))
  k.nav = { screen: 'lists' }
  k.drafts = { ...k.drafts, 'add:p5': { at: Date.now(), text: 'stored late' } }
  sessionStorage.setItem('mock.storage.panel.kept', JSON.stringify(k))
  sessionStorage.setItem('mock.slowStorage', '3500')
})
await page.reload(); await page.waitForTimeout(3900)
await page.click('text=Finikos'); await page.click('[aria-label="Add task"]'); await page.keyboard.press('Control+A'); await page.keyboard.type('late add')
await page.waitForTimeout(2000)
const lateDrafts = await page.evaluate(() => JSON.parse(sessionStorage.getItem('mock.storage.panel.kept')).drafts || {})
for (const [id, text] of [['add:p5', 'stored late'], ['add:p2', 'early add'], ['add:p4', 'late add']])
  if (lateDrafts[id]?.text !== text) fail(`late storage lost ${id}: ` + JSON.stringify(lateDrafts))

// The stored drafts come in late (3.5 s) and the task is reopened before that: opening it does not
// drop its stored draft, and a field typed meanwhile joins the stored ones field by field.
await page.evaluate(() => {
  const k = JSON.parse(sessionStorage.getItem('mock.storage.panel.kept'))
  k.nav = { screen: 'lists' }
  k.drafts = { ...k.drafts, 'task:e': { at: Date.now(), fields: { content: 'stored body' }, base: { content: '' } } }
  sessionStorage.setItem('mock.storage.panel.kept', JSON.stringify(k))
  sessionStorage.setItem('mock.slowStorage', '3500')
})
await page.reload(); await page.waitForTimeout(3050)
await page.click('text=VVS Growth'); await page.click('text=GDPR check'); await page.click('[aria-label="Title"]'); await page.keyboard.press('End'); await page.keyboard.type('X')
const typedAt = await page.evaluate(() => performance.now())
await page.waitForTimeout(1500)
const reopened = await page.evaluate(() => JSON.parse(sessionStorage.getItem('mock.storage.panel.kept')).drafts || {})
if (typedAt > 3500) console.log('note: typed after the stored drafts came in (' + Math.round(typedAt) + ' ms), the check is weaker')
if (reopened['task:e']?.fields?.content !== 'stored body') fail('reopening the task before the stored drafts came in dropped its draft: ' + JSON.stringify(reopened['task:e']))
if (reopened['task:e']?.fields?.title !== 'GDPR checkX') fail('title typed meanwhile not kept: ' + JSON.stringify(reopened['task:e']))
if (reopened['task:e']?.base?.content !== '') fail('stored base lost in the merge: ' + JSON.stringify(reopened['task:e']))
await page.waitForTimeout(2500)
await page.click('.back'); await page.waitForTimeout(300)

// A kept task or list that is gone falls back without errors.
await page.evaluate(() => { const k = JSON.parse(sessionStorage.getItem('mock.storage.panel.kept')); k.nav = { screen: 'task', list: 'p3', taskId: 'gone' }; sessionStorage.setItem('mock.storage.panel.kept', JSON.stringify(k)) })
await page.reload(); await page.waitForTimeout(400)
if (!(await page.isVisible('[aria-label="Add task"]'))) fail('gone task did not fall back to its list')
await page.evaluate(() => { const k = JSON.parse(sessionStorage.getItem('mock.storage.panel.kept')); k.nav = { screen: 'task', list: 'nolist', taskId: 'gone' }; sessionStorage.setItem('mock.storage.panel.kept', JSON.stringify(k)) })
await page.reload(); await page.waitForTimeout(400); await snap('9-fallback')
if (!(await page.isVisible('text=Disconnect'))) fail('gone list did not fall back to the lists')

console.log('errors', JSON.stringify(errors))
if (errors.length) process.exitCode = 1
await browser.close()
