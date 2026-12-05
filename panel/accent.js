// Italian accents by holding a vowel, in every text box of the panel. Shared by the Orca plugins:
// copy this file as it is (md5 must match across the repos) and call installAccents() once.
//
// Hold a, e, i, o or u: after a moment the letter becomes à, è, ì, ò or ù. Holding e longer turns è
// into é (perché). The key's repeats ("eeee") are held back until it is let go. Capitals work the
// same (È). Nothing else changes: a short press types the plain letter. A box marked
// `data-no-accent` is left alone. If an input method composes (macOS's own accent menu can), this
// steps aside; macOS sends key repeats only with press-and-hold off.

/** The accents a held vowel goes through, in order (the first comes after HOLD_MS). */
export const ACCENTS = { a: ['à'], e: ['è', 'é'], i: ['ì'], o: ['ò'], u: ['ù'] }
/** How long a key stays down before its letter takes the accent, then each next step. */
export const HOLD_MS = 450

/** The letter after `step` holds of `key` (null when the key has no such step). Exported for tests. */
export function accentOf(key, step) {
  const list = ACCENTS[key.toLowerCase()]
  const out = list?.[step]
  if (!out) return null
  return key === key.toLowerCase() ? out : out.toUpperCase()
}

const editable = (el) =>
  !!el &&
  !el.closest?.('[data-no-accent]') &&
  ((el.tagName === 'TEXTAREA' && !el.readOnly) || (el.tagName === 'INPUT' && !el.readOnly && /^(text|search|url|tel)?$/i.test(el.type || '')) || el.isContentEditable)

const plain = (el) => el.tagName === 'TEXTAREA' || el.tagName === 'INPUT'

/** Where the caret is, with nothing selected (null otherwise): a box offset, or a text node and offset. */
function caret(el) {
  if (plain(el)) {
    const at = el.selectionStart
    return at !== null && at === el.selectionEnd ? { node: el, at } : null
  }
  const sel = el.ownerDocument.getSelection()
  return sel?.isCollapsed && sel.anchorNode ? { node: sel.anchorNode, at: sel.anchorOffset } : null
}

/** The character just before the caret `c` (null when there is none). */
function charBefore(el, c) {
  if (!c || c.at === 0) return null
  if (plain(el)) return el.value.slice(c.at - 1, c.at)
  return c.node.nodeType === Node.TEXT_NODE ? c.node.textContent.slice(c.at - 1, c.at) : null
}

/** Replaces the character before the caret, as typing would (undo and the box's input event work). */
function replaceBefore(el, text) {
  const doc = el.ownerDocument
  if (plain(el)) el.setSelectionRange(el.selectionStart - 1, el.selectionStart)
  else doc.getSelection().modify('extend', 'backward', 'character')
  if (doc.execCommand('insertText', false, text)) return true
  // No execCommand (deprecated, but still the only way that keeps undo): by hand where possible.
  if (plain(el)) {
    el.setRangeText(text, el.selectionStart, el.selectionEnd, 'end')
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }))
    return true
  }
  doc.getSelection().collapseToEnd()
  return false
}

let installed = false

/** Listens on the panel's document once; safe to call again. */
export function installAccents(doc = document) {
  if (installed) return
  installed = true
  /**
   * The vowel being held: its box, its timer, how many accents it went through, and where the
   * caret must be (right after the letter) for the next one. Kept until the key is let go, so
   * its repeats stay held back after the last accent too.
   */
  let held = null
  const stop = () => {
    if (held) clearTimeout(held.timer)
    held = null
  }
  const tick = () => {
    if (!held) return
    held.timer = null
    const next = accentOf(held.key, held.step)
    if (!next) return // the last accent is there: wait for the key to go up
    const want = held.step === 0 ? held.key : accentOf(held.key, held.step - 1)
    const c = held.el.ownerDocument.activeElement === held.el ? caret(held.el) : null
    // The caret must still sit right after the letter this hold typed (no letter seen: no accent).
    const moved = !held.where || !c || c.node !== held.where.node || c.at !== held.where.at
    // No accent then, but the repeats stay held back until the key goes up.
    if (moved || charBefore(held.el, c) !== want || !replaceBefore(held.el, next)) return
    held.where = caret(held.el)
    held.step++
    held.timer = setTimeout(tick, HOLD_MS)
  }
  doc.addEventListener(
    'keydown',
    (e) => {
      // Shift let go first still repeats the same key ("e" after "E").
      if (held && e.key.toLowerCase() === held.key.toLowerCase() && e.repeat) {
        // The repeats of the held vowel: no "eeee".
        e.preventDefault()
        return
      }
      stop()
      if (e.repeat || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.key.length !== 1) return
      if (!ACCENTS[e.key.toLowerCase()] || !editable(e.target)) return
      // In a plain box the letter will sit at the caret + 1: an accent goes only there.
      const c = caret(e.target)
      held = { key: e.key, el: e.target, step: 0, where: c && plain(e.target) ? { node: c.node, at: c.at + 1 } : null, timer: setTimeout(tick, HOLD_MS) }
    },
    true
  )
  // Where the letter really landed (unknown before: a selection, or a rich box).
  doc.addEventListener('input', () => held && held.step === 0 && !held.where && (held.where = caret(held.el)), true)
  doc.addEventListener('keyup', (e) => held && e.key.toLowerCase() === held.key.toLowerCase() && stop(), true)
  // The system's accent menu (or any input method) works on its own: no second accent on top.
  doc.addEventListener('compositionstart', stop, true)
  // The panels take the focus off a box and give it back while they redraw: only the window losing
  // the focus ends the hold. The accent itself still needs the caret right after the letter.
  doc.defaultView?.addEventListener('blur', stop)
}
