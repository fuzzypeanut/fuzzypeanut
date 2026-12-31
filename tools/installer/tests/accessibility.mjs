// The part of PRD 0061's accessibility gates that a machine can check, on an installed suite: the accessibility phase of
// suite-browser.mjs. It does not replace the owner's manual screen-reader review (docs/owner-checklist.md).
//
// Every view below is opened with seeded data in the real Shells, in the light and the dark theme. Rules reported:
//   axe rule IDs         axe-core, every WCAG 2.0, 2.1 and 2.2 A and AA rule
//   reflow-page          the page scrolls sideways at 320 CSS pixels (WCAG 1.4.10)
//   reflow-clipped       at that width a control lies outside the page where no scrolling reaches it
//   keyboard-unreachable Tab never reaches a visible, enabled control (2.1.1)
//   keyboard-trap        Tab, and Escape then Tab, leave the focus on the same element, or in a ring of the last controls (2.1.2)
//   keyboard-escape      only Escape then Tab leaves the element, and its accessible description does not say so (2.1.2)
//   focus-visible        nothing about a focused control changes (2.4.7)
//   focus-offscreen      at 320 CSS pixels a closed drawer beside the page keeps its controls in the tab order (2.4.7)
//   focus-obscured       a focused control is completely covered (2.4.11)
//   forced-colors-focus  the same with forced colors, where shadows and backgrounds disappear
//   forced-colors-opt-out  an element opts out of forced colors
//   reduced-motion       an element still moves or animates although the member asked for reduced motion
//   dialog-open, dialog-initial-focus, dialog-trap, dialog-close, dialog-return
//                        a dialog opens from the keyboard, takes the focus, keeps it, closes with Escape and gives it back
//
// accessibility-known.json lists the known findings, with the largest number of elements that each entry covers. The
// phase fails on a finding that is not listed, on more elements than listed and on a listed finding that no longer
// occurs. The report goes to /evidence/accessibility.json.
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {readFile, writeFile} from 'node:fs/promises'

// Two-dimensional editing surfaces, exempt from reflow by WCAG 1.4.10. They draw their own selection or cursor instead
// of a focus ring. Everything around them (toolbars, panels, dialogs) is checked.
export const canvases = {
  Documents: ['.fp-canvas'],
  Spreadsheets: ['[data-testid=grid]'],
  Presentations: ['.canvas-wrap'],
  Calendar: ['.scroll > .schedule'],
}
const wide = {width: 1440, height: 900}
const narrow = {width: 320, height: 640}

// ---- In the page. Sent with page.evaluate, which the content security policy of the Shells does not restrict. ----
export function install(exempt) {
  const all = function* (root) {
    for (const element of root.querySelectorAll('*')) {
      yield element
      if (element.shadowRoot) yield* all(element.shadowRoot)
    }
  }
  const parent = element => element.parentElement ?? element.getRootNode().host ?? null
  const within = (element, test) => { for (let at = element; at; at = parent(at)) if (test(at)) return true; return false }
  // A name without texts, generated IDs, dates or states, so that the same element has the same name in every run.
  const label = element => element.tagName.toLowerCase()
    + (element.id && !/\d/.test(element.id) ? '#' + element.id : '')
    + [...element.classList].filter(name => !/^svelte-|\d|^(active|selected|current|on|open|reading|.*-focused)$/.test(name)).map(name => '.' + name).join('')
    + ['type', 'role', 'data-testid'].filter(name => element.getAttribute(name) && !/\d/.test(element.getAttribute(name)))
      .map(name => '[' + name + '=' + element.getAttribute(name) + ']').join('')
  const describe = element => {
    const parts = []
    for (let at = element; at && parts.length < 3 && at !== document.body; at = parent(at)) parts.unshift(label(at))
    return parts.join(' > ') || label(element)
  }
  const sample = element => element.outerHTML.replace(/\s+/g, ' ').slice(0, 240)
  const exempted = element => within(element, at => exempt.some(selector => at.matches(selector)))
  const visible = element => {
    if (!element.isConnected || !element.checkVisibility({visibilityProperty: true, contentVisibilityAuto: true})) return false
    const box = element.getBoundingClientRect()
    return box.width > 0 && box.height > 0
  }
  const top = () => [...all(document)].filter(element => element.matches('dialog:modal, [role=dialog][aria-modal=true]') && visible(element)).at(-1)
  // What Tab must reach: the native and scripted tab stops that are visible, enabled and outside inert content.
  const controls = scope => {
    const found = [...all(scope)].filter(element => element.tabIndex >= 0
      && (element.matches('a[href], area[href], button, input, select, textarea, summary, iframe, audio[controls], video[controls], [tabindex]')
        || (element.isContentEditable && !element.parentElement?.isContentEditable))
      && !element.matches(':disabled') && !within(element, at => at.inert) && visible(element))
    // One radio button of a group is its tab stop.
    return found.filter(element => element.type !== 'radio' || !element.name
      || element === (found.find(other => other.type === 'radio' && other.name === element.name && other.checked)
        ?? found.find(other => other.type === 'radio' && other.name === element.name)))
  }
  const focused = () => {
    let element = document.activeElement
    while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement
    return element === document.body || element === document.documentElement ? null : element
  }
  // Everything that can show the focus on a control: its own look and that of its label and nearest containers.
  const look = element => {
    const seen = [element, ...element.labels ?? [], element.nextElementSibling]
    for (let at = parent(element), depth = 0; at && depth < 3; at = parent(at), depth++) seen.push(at)
    return seen.filter(Boolean).map(at => {
      const style = getComputedStyle(at)
      return [style.outlineStyle === 'none' || style.outlineWidth === '0px' ? '' : style.outlineStyle + style.outlineWidth + style.outlineColor,
        style.boxShadow, style.borderColor, style.borderWidth, style.backgroundColor, style.color, style.textDecoration,
        style.transform, style.opacity, style.clipPath].join('|')
    }).join('\n')
  }
  const texts = 'textarea, input:not([type]), input[type=text], input[type=search], input[type=email], input[type=password], input[type=tel], input[type=url], input[type=number]'
  const caret = element => (element.isContentEditable || element.matches(texts)) && !element.readOnly
    && getComputedStyle(element).caretColor !== 'rgba(0, 0, 0, 0)' && getComputedStyle(element).opacity !== '0'
  const covered = element => {
    const box = element.getBoundingClientRect()
    const points = [[.5, .5], [.1, .5], [.9, .5], [.5, .15], [.5, .85]].map(([x, y]) => [box.left + box.width * x, box.top + box.height * y])
      .filter(([x, y]) => x >= 0 && y >= 0 && x < innerWidth && y < innerHeight)
    if (!points.length) return true
    return !points.some(([x, y]) => {
      let hit = document.elementFromPoint(x, y)
      while (hit?.shadowRoot?.elementFromPoint(x, y) && hit.shadowRoot.elementFromPoint(x, y) !== hit) hit = hit.shadowRoot.elementFromPoint(x, y)
      return hit && (within(hit, at => at === element) || within(element, at => at === hit)
        || [...element.labels ?? []].some(at => at.contains(hit)))
    })
  }
  const finding = (rule, element, detail) => ({rule, element: describe(element), sample: sample(element), ...(detail ? {detail} : {})})
  // For the evidence only: a name that a reader finds in the application. It may differ between runs, unlike describe().
  const called = element => (element.getAttribute('aria-label') || element.getAttribute('title') || (element.isContentEditable ? '' : element.textContent) || '').replace(/\s+/g, ' ').trim().slice(0, 40) || label(element)
  const trail = why => why + '. The last ' + walk.trail.length + ' controls: ' + walk.trail.join(' > ')
  const advised = element => /\besc(ape)?\b/i.test((element.getAttribute('aria-description') ?? '')
    + (element.getAttribute('aria-describedby') ?? '').split(/\s+/).map(id => element.getRootNode().getElementById(id)?.textContent ?? '').join(' '))
  const looks = list => new Map(list.map(element => [element, look(element)]))
  // The open dialog, also one that leaves the page usable, such as Compose in Mail.
  const open = () => top() ?? [...all(document)].filter(element => element.matches('dialog[open], [role=dialog]') && visible(element)).at(-1)
  // Controls that look the same with and without the focus. This moves the focus around.
  const unshown = rule => {
    const list = controls(top() ?? document).filter(element => !exempted(element))
    focused()?.blur()
    const before = looks(list)
    const found = []
    for (const element of list) {
      if (!visible(element)) continue
      element.focus({focusVisible: true, preventScroll: true})
      if (focused() === element && look(element) === before.get(element) && !caret(element)) found.push(finding(rule, element))
      element.blur()
    }
    return found
  }
  let walk
  window.fpAccessibility = {
    async axe(scope) {
      const tags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa']
      // axe-core leaves some of these rules off by default (target-size), so turn on every one that is not experimental.
      const rules = Object.fromEntries(axe.getRules().filter(rule => rule.tags.some(tag => tags.includes(tag))
        && !rule.tags.includes('experimental') && !rule.tags.includes('deprecated')).map(rule => [rule.ruleId, {enabled: true}]))
      const result = await axe.run(scope ? top() ?? document : document,
        {runOnly: {type: 'rule', values: Object.keys(rules)}, elementRef: true, resultTypes: ['violations', 'incomplete']})
      const nodes = list => list.flatMap(rule => rule.nodes.map(node => ({...finding(rule.id, node.element, node.failureSummary), impact: rule.impact})))
      return {version: axe.version, rules: Object.keys(rules).length, violations: nodes(result.violations),
        review: nodes(result.incomplete)}
    },
    motion() {
      const moving = /^(all|transform|translate|scale|rotate|left|right|top|bottom|width|height|inset.*|margin.*|max-.*|min-.*|flex.*|grid.*)$/
      const long = text => text.split(',').map(value => parseFloat(value) * (value.trim().endsWith('ms') ? 1 : 1000)).map(value => value > 10)
      const found = []
      for (const element of all(document)) {
        if (!visible(element)) continue
        const style = getComputedStyle(element)
        const durations = long(style.transitionDuration)
        const property = style.transitionProperty.split(',').map(name => name.trim()).find((name, index) => moving.test(name) && durations[index % durations.length])
        if (property) found.push(finding('reduced-motion', element, 'transition of ' + property))
        else if (style.animationName !== 'none' && long(style.animationDuration).some(Boolean)) found.push(finding('reduced-motion', element, 'animation'))
      }
      return found
    },
    forced() {
      const found = [...all(document)].filter(element => visible(element) && !exempted(element)
        // The browser itself opts a color field out, so that it shows its value.
        && getComputedStyle(element).forcedColorAdjust === 'none' && !element.matches('input[type=color]') && !within(parent(element), at => getComputedStyle(at).forcedColorAdjust === 'none'))
        .map(element => finding('forced-colors-opt-out', element))
      return [...found, ...unshown('forced-colors-focus')]
    },
    focus: () => unshown('focus-visible'),
    reflow() {
      const root = document.documentElement
      const found = []
      const scrolls = element => within(parent(element), at => /auto|scroll/.test(getComputedStyle(at).overflowX) && at.scrollWidth > at.clientWidth)
      if (Math.max(root.scrollWidth, document.body.scrollWidth) > root.clientWidth) {
        const outside = [...all(document)].filter(element => visible(element) && !scrolls(element) && element.getBoundingClientRect().right > root.clientWidth + 1)
        // The innermost elements that stick out name the cause better than the containers they stretch.
        const inner = outside.filter(element => !outside.some(other => other !== element && element.contains(other)))
        const cause = inner[0] ?? document.body
        found.push(finding('reflow-page', cause, 'page is ' + root.scrollWidth + ' px wide at ' + root.clientWidth + ' px'))
      }
      const closed = new Set()
      for (const element of controls(top() ?? document)) {
        const box = element.getBoundingClientRect()
        // A closed drawer waits beside the page. That is no loss of content, but its controls must leave the tab order.
        let drawer
        within(element, at => { if (/fixed|absolute/.test(getComputedStyle(at).position)) { const edge = at.getBoundingClientRect(); if (edge.right <= 1 || edge.left >= root.clientWidth - 1) drawer = at } return false })
        if (drawer) { closed.add(drawer); continue }
        if ((box.right <= 1 || box.left >= root.clientWidth - 1) && !exempted(element) && !scrolls(element)) {
          found.push(finding('reflow-clipped', element, 'from ' + Math.round(box.left) + ' to ' + Math.round(box.right) + ' px'))
        }
      }
      for (const drawer of closed) found.push(finding('focus-offscreen', drawer, 'its controls take the focus while it is closed'))
      return found
    },
    // Keyboard walk: begin() focuses the first control, step() judges the element that Tab reached.
    // Of a dialog that is not modal, only its own controls must be reached: Tab may leave it.
    begin(dialog, modal = true) {
      const scope = dialog ? modal ? top() : open() : document
      if (!scope) return null
      if (!dialog) focused()?.blur()
      const list = controls(scope)
      // A dialog already holds the focus: compare with its control as it looks without it.
      const holder = dialog ? focused() : null
      holder?.blur()
      const before = looks(list)
      holder?.focus({focusVisible: true})
      walk = {scope, list, before, seen: new Set(), judged: new Set(), last: null, trail: []}
      if (!dialog) list[0]?.focus({focusVisible: true})
      return {controls: list.length, inside: !!focused() && within(focused(), at => at === scope)}
    },
    first() {
      walk.list.find(visible)?.focus({focusVisible: true})
    },
    step() {
      const element = focused()
      const found = []
      const known = element && walk.seen.has(element)
      const same = !!element && element === walk.last
      if (element && !known) {
        walk.seen.add(element)
        if (!exempted(element) && walk.before.has(element)) {
          if (look(element) === walk.before.get(element) && !caret(element)) found.push(finding('focus-visible', element))
          if (covered(element)) found.push(finding('focus-obscured', element))
        }
      }
      walk.last = element
      // Five more than a ring needs, so that the way into it shows too.
      walk.trail = [...walk.trail, element ? called(element) : 'the page itself'].slice(-20)
      const left = walk.list.filter(item => !walk.seen.has(item) && visible(item) && !item.matches(':disabled') && item.tabIndex >= 0
        && !within(item, at => at.inert))
      return {found, none: !element, known, same, left: left.length, inside: !element || walk.scope === document || within(element, at => at === walk.scope),
        at: element ? describe(element) : null,
        start: !!element && element === walk.list.find(visible),
        advised: !!element && advised(element),
        // These have several tab stops of their own: month, day and year, or play, volume and position.
        parts: !!element?.matches('input[type=date], input[type=time], input[type=datetime-local], input[type=month], input[type=week], audio, video'), exempt: !!element && exempted(element)}
    },
    // The element that kept the focus, and the focus moved on to the control after it.
    stuck(rule) {
      const element = walk.last
      const following = walk.list.filter(item => !walk.seen.has(item) && visible(item)
        && element.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING && !element.contains(item))
      following[0]?.focus({focusVisible: true})
      return {found: [finding(rule, element, trail('Tab, and Escape then Tab, left the focus on this control'))], moved: following.length > 0}
    },
    // The focus stayed here, or in a ring around here, and the element names no other way out. The reason goes to the evidence.
    held(why) {
      return [finding('keyboard-trap', walk.last, trail(why))]
    },
    end() {
      const last = walk.list.filter(visible).at(-1)
      if (!last) return false
      last.focus({focusVisible: true})
      return true
    },
    unreached() {
      return walk.list.filter(item => !walk.seen.has(item) && visible(item) && !item.matches(':disabled') && item.tabIndex >= 0
        && !within(item, at => at.inert)).map(item => finding('keyboard-unreachable', item))
    },
    remember() { window.fpOpener = focused(); return !!window.fpOpener },
    returned() {
      const element = focused()
      if (element && (element === window.fpOpener || !window.fpOpener || !visible(window.fpOpener))) return []
      const from = window.fpOpener ?? document.body
      return [finding('dialog-return', from, 'the focus went to ' + (element ? describe(element) : 'the page'))]
    },
    modal: () => !!top(),
    blame: rule => [finding(rule, open() ?? document.body)],
  }
}

// One audit: visit() inspects views, finish() writes the report and fails on anything unexpected.
export async function audit() {
  const engine = await readFile(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8')
  const findings = []
  const review = []
  const views = []
  const problems = []
  let version
  let rules

  // The engine is test tooling (MPL-2.0): no script that an installation serves may contain it.
  const scripts = new Map()
  const reading = new Set()
  const watch = page => page.on('response', response => {
    if (response.request().resourceType() !== 'script' || scripts.has(response.url())) return
    scripts.set(response.url(), '')
    const task = response.text().then(text => scripts.set(response.url(), /axe-core|dequeuniversity|dequelabs/i.test(text) ? 'engine' : 'read'), () => {})
      .finally(() => reading.delete(task))
    reading.add(task)
  })

  const settle = page => page.waitForTimeout(400)
  const inPage = async (page, application, method, ...values) => {
    await page.evaluate(install, canvases[application] ?? [])
    return page.evaluate(([name, args]) => window.fpAccessibility[name](...args), [method, values])
  }
  const setTheme = async (page, value) => {
    // Saved preferences that arrive after the choice put the earlier theme back, so choose again.
    for (let attempt = 0; attempt < 5; attempt++) {
      await page.getByRole('group', {name: 'Workspace appearance'}).getByLabel('Theme').selectOption(value)
      if (await page.locator('html[data-theme=' + value + ']').waitFor({timeout: 5000}).then(() => true, () => false)) break
    }
    await page.locator('html[data-theme=' + value + ']').waitFor()
    await page.waitForTimeout(800)
  }

  // A state is {view, open(page), opener?(page), dialog?(page), modal?}. With an opener the state is a dialog: open()
  // prepares the page and the opener is then used from the keyboard.
  async function inspect(page, application, state, value) {
    const {view} = state
    const add = list => { for (const item of list) findings.push({application, view, theme: value, ...item}) }
    const check = (method, ...values) => inPage(page, application, method, ...values)
    await state.open(page)
    if (await page.locator('html').getAttribute('data-theme') !== value) await setTheme(page, value)
    const enter = async () => {
      const opener = state.opener(page)
      await opener.waitFor()
      await page.evaluate(install, canvases[application] ?? [])
      await opener.focus()
      await page.evaluate(() => window.fpAccessibility.remember())
      await page.keyboard.press('Enter')
      if (!await state.dialog(page).waitFor({timeout: 5000}).then(() => true, () => false)) {
        add([{rule: 'dialog-open', element: String(await opener.evaluate(element => element.tagName.toLowerCase())), sample: view}])
        await opener.click()
        await state.dialog(page).waitFor()
      }
    }
    if (state.opener) await enter()
    await settle(page)
    assert.equal(await page.locator('html').getAttribute('data-theme'), value, 'the theme changed while the view opened')
    const result = await (async () => {
      await page.evaluate(engine)
      return check('axe', !!state.opener)
    })()
    version = result.version
    rules = result.rules
    add(result.violations)
    review.push(...result.review.map(item => ({application, view, theme: value, ...item})))
    await page.screenshot({path: '/evidence/accessibility-' + [application, view, value].join('-').replace(/[^A-Za-z]+/g, '-').toLowerCase() + '.png'})
    views.push({application, view, theme: value})
    if (value === 'dark') {
      // The colors of the focus depend on the theme. The other checks below do not and run once.
      add(await check('focus'))
      return
    }
    add(await check('motion'))
    await page.setViewportSize(narrow)
    await settle(page)
    add(await check('reflow'))
    await page.screenshot({path: '/evidence/accessibility-' + [application, view, 'narrow'].join('-').replace(/[^A-Za-z]+/g, '-').toLowerCase() + '.png'})
    await page.setViewportSize(wide)
    await settle(page)
    if (state.opener) {
      // A view that changes its layout with the width (Calendar) has replaced the opener meanwhile: open the dialog again.
      if (!await page.evaluate(() => window.fpOpener?.isConnected)) {
        await state.open(page)
        await enter()
      }
      await dialogKeyboard(page, application, state, add)
    }
    else await keyboard(page, application, add)
    // Forced colors last: it moves the focus around.
    await state.open(page)
    if (state.opener) {
      await state.opener(page).click()
      await state.dialog(page).waitFor()
    }
    await page.emulateMedia({forcedColors: 'active', reducedMotion: 'reduce'})
    await settle(page)
    try {
      add(await check('forced'))
      await page.screenshot({path: '/evidence/accessibility-' + [application, view, 'forced'].join('-').replace(/[^A-Za-z]+/g, '-').toLowerCase() + '.png'})
    } finally {
      await page.emulateMedia({forcedColors: 'none', reducedMotion: 'reduce'})
    }
  }

  const step = page => page.evaluate(() => window.fpAccessibility.step())
  async function keyboard(page, application, add, dialog = false) {
    await page.mouse.move(0, 0)
    if (!dialog) await page.evaluate(install, canvases[application] ?? [])
    const start = await page.evaluate(dialog => window.fpAccessibility.begin(dialog, false), dialog)
    if (dialog) {
      assert.ok(start, application + ': no dialog is open')
      if (!start.inside) add(await page.evaluate(() => window.fpAccessibility.blame('dialog-initial-focus')))
      await page.evaluate(() => window.fpAccessibility.first())
    }
    let state = await step(page)
    add(state.found)
    // Popups that open on focus add stops of their own, so only a longer row of known controls means a full circle.
    let circling = 0
    // After the last control the focus must leave: to the browser, out of the dialog or back to the first control.
    // Otherwise the last controls are a trap, alone or as a ring. A single control only gets the focus back.
    let left = start.controls < 2
    // Whether the walk went all the way round. If it only sees known controls without that, they are a ring.
    let round = false
    let trapped = false
    let more = start.controls + 20
    for (let press = 0; press < start.controls * 4 + 100 && (state.left ? circling < 15 : !left && more-- > 0); press++) {
      await page.keyboard.press('Tab')
      state = await step(page)
      add(state.found)
      if (state.none || state.start || !state.inside) { round = true; if (!state.left) { left = true; continue } }
      // A canvas moves its own selection with Tab, and may pass the focus on after the last object.
      for (let part = 0; state.same && (state.parts || state.exempt) && part < 40; part++) {
        await page.keyboard.press('Tab')
        state = await step(page)
        add(state.found)
      }
      if (!state.same) {
        circling = state.known ? circling + 1 : 0
        continue
      }
      const held = state
      await page.keyboard.press('Escape')
      await page.keyboard.press('Tab')
      state = await step(page)
      add(state.found)
      if (!state.same) {
        if (!held.advised) add([{rule: 'keyboard-escape', element: held.at, sample: 'Tab moved on after Escape, but the description of the control does not say so'}])
        continue
      }
      const stuck = await page.evaluate(() => window.fpAccessibility.stuck('keyboard-trap'))
      add(stuck.found)
      if (!stuck.moved) { trapped = true; break }
      state = await step(page)
      add(state.found)
    }
    if (!trapped && (state.left ? circling >= 15 && !round : !left)) add(await page.evaluate(why => window.fpAccessibility.held(why), state.left
      ? 'Ring: Tab reached ' + circling + ' known controls in a row and never came round, with ' + state.left + ' controls not yet reached'
      : 'No way out: every control was reached, but ' + (start.controls + 20) + ' more presses of Tab did not come back to the start'))
    // What lies after a trap can still be reached backwards, from the end of the page.
    if (state.left && await page.evaluate(() => window.fpAccessibility.end())) {
      state = await step(page)
      add(state.found)
      for (let press = 0; press < start.controls * 2 && state.left; press++) {
        await page.keyboard.press('Shift+Tab')
        state = await step(page)
        add(state.found)
        if (state.same) {
          if (!state.advised) { add(await page.evaluate(() => window.fpAccessibility.held('Backwards: Shift+Tab left the focus on this control'))); break }
          await page.keyboard.press('Escape')
          await page.keyboard.press('Shift+Tab')
          state = await step(page)
          add(state.found)
        }
        if (state.same || state.none) break
      }
    }
    add(await page.evaluate(() => window.fpAccessibility.unreached()))
  }

  async function dialogKeyboard(page, application, state, add) {
    if (state.modal === false) {
      await keyboard(page, application, add, true)
      await page.evaluate(() => window.fpAccessibility.first())
    } else {
      const start = await page.evaluate(() => window.fpAccessibility.begin(true))
      assert.ok(start, state.view + ': no modal dialog is open')
      if (!start.inside) add(await page.evaluate(() => window.fpAccessibility.blame('dialog-initial-focus')))
      let position = await step(page)
      let escaped = false
      // Once around, then on past the last control: three more presses show that the dialog holds the focus.
      for (let press = 0, more = 3; press < start.controls * 3 + 40 && more > 0; press++) {
        if (!position.left) more--
        await page.keyboard.press('Tab')
        position = await step(page)
        add(position.found)
        escaped ||= !position.inside
      }
      if (escaped) add(await page.evaluate(() => window.fpAccessibility.blame('dialog-trap')))
      else add(await page.evaluate(() => window.fpAccessibility.unreached()))
      if (escaped) await state.dialog(page).locator('button, input, select, textarea').first().focus()
    }
    await page.keyboard.press('Escape')
    const closed = await state.dialog(page).waitFor({state: 'hidden', timeout: 3000}).then(() => true, () => false)
    if (!closed) { add(await page.evaluate(() => window.fpAccessibility.blame('dialog-close'))); return }
    await settle(page)
    add(await page.evaluate(() => window.fpAccessibility.returned()))
  }

  async function visit(page, application, states) {
    for (const value of ['light', 'dark']) {
      try { await setTheme(page, value) } catch (error) {
        problems.push({application, view: 'theme', theme: value, error: String(error)})
        continue
      }
      for (const state of states) {
        try { await inspect(page, application, state, value) } catch (error) {
          problems.push({application, view: state.view, theme: value, error: String(error).slice(0, 1500)})
          await page.screenshot({path: '/evidence/accessibility-problem-' + problems.length + '.png'}).catch(() => {})
          await page.setViewportSize(wide)
        }
      }
    }
  }

  // The verdict.
  async function finish(pass, installed = 9) {
    await Promise.all(reading)
    if ([...scripts.values()].filter(state => state === 'read').length < installed) {
      problems.push({application: 'Suite', view: 'served scripts', error: 'too few scripts were read: ' + JSON.stringify([...scripts])})
    }
    assert.deepEqual([...scripts].filter(([, state]) => state === 'engine'), [], 'an installed script contains the accessibility engine')
    const key = item => [item.application, item.view, item.theme, item.rule, item.element].join(' | ')
    const known = JSON.parse(await readFile(new URL('./accessibility-known.json', import.meta.url), 'utf8')).findings
    for (const item of known) assert.ok(/^\d{4}-\d\d-\d\d$/.test(item.since) && item.repository && item.note, 'incomplete entry: ' + JSON.stringify(item))
    // {"elements": {"button.x": 2}}: at most two of these buttons per view and theme. A third one is a new finding.
    const listed = new Map(known.flatMap(item => item.views.flatMap(view => item.themes.flatMap(theme => Object.entries(item.elements).map(([element, most]) => {
      assert.ok(Number.isInteger(most) && most > 0, 'no number of elements: ' + JSON.stringify(item))
      return [key({...item, view, theme, element}), most]
    })))))
    const occurring = new Map()
    for (const item of findings) {
      const same = occurring.get(key(item))
      if (same) same.count++
      else occurring.set(key(item), {...item, count: 1})
    }
    const unlisted = [...occurring].filter(([name, item]) => item.count > (listed.get(name) ?? 0)).map(([, item]) => item)
    const gone = [...listed.keys()].filter(name => !occurring.has(name))
    await writeFile('/evidence/accessibility.json', JSON.stringify({engine: 'axe-core ' + version, axeRules: rules, views, problems,
      findings: [...occurring.values()], unlisted: unlisted.length, gone, review}, null, 1))
    console.log('MEASURE accessibility: ' + views.length + ' view and theme combinations, axe-core ' + version + ' with ' + rules + ' rules, '
      + occurring.size + ' findings, ' + (occurring.size - unlisted.length) + ' of them listed, ' + review.length + ' left by axe-core for manual review')
    for (const item of unlisted) console.log('VIOLATION ' + key(item) + ' | x' + item.count + (listed.has(key(item)) ? ', listed ' + listed.get(key(item)) : '') + ' | ' + item.sample + (item.detail ? ' | ' + item.detail.replace(/\s+/g, ' ').slice(0, item.rule === 'keyboard-trap' ? 900 : 300) : ''))
    for (const name of gone) console.log('GONE ' + name + ' (remove it from accessibility-known.json)')
    for (const item of problems) console.log('NOT CHECKED ' + JSON.stringify(item))
    assert.ok(!unlisted.length && !gone.length && !problems.length,
      unlisted.length + ' unlisted accessibility findings, ' + gone.length + ' listed findings that no longer occur, ' + problems.length + ' views not checked')
    pass('axe-core and the keyboard, reflow, forced-colors and reduced-motion checks found nothing in both Shells and all seven applications '
      + 'beyond the ' + listed.size + ' listed findings, and no installed script contains the engine')
  }
  // One part of the suite failing to start must not hide the findings of the others.
  async function part(application, page, run) {
    try { await run() } catch (error) {
      problems.push({application, view: 'preparation', error: String(error?.stack ?? error).slice(0, 1500)})
      await page?.screenshot({path: '/evidence/accessibility-problem-' + problems.length + '.png'}).catch(() => {})
    }
  }
  return {visit, watch, finish, setTheme, part, result: {findings, problems}}
}

// A page with one defect per rule. The checks must report every one of them before their silence about the suite counts.
export async function selfTest(browser) {
  const defects = ['color-contrast', 'target-size', 'reflow-page', 'reflow-clipped', 'focus-offscreen', 'keyboard-unreachable', 'keyboard-trap', 'keyboard-escape',
    'focus-visible', 'focus-obscured', 'forced-colors-focus', 'forced-colors-opt-out', 'reduced-motion', 'dialog-open',
    'dialog-initial-focus', 'dialog-trap', 'dialog-close', 'dialog-return']
  const document = `<!doctype html><html lang="en" data-theme="light"><title>Defects</title><style>
    .plain:focus-visible { outline: none } .shadow:focus-visible { outline: none; box-shadow: 0 0 0 3px blue }
    .tiny { width: 10px; height: 10px; padding: 0 } .modal { position: fixed; inset: 200px }</style>
    <div role="group" aria-label="Workspace appearance"><label>Theme <select onchange="document.documentElement.dataset.theme = value">
      <option>light</option><option>dark</option></select></label></div>
    <main><h1>Defects</h1><p style="color: #aaa">Pale text</p><button class="tiny" aria-label="One"></button><button class="tiny" aria-label="Two"></button>
    <button class="plain">No focus ring</button><button class="shadow">Shadow only</button><button style="forced-color-adjust: none">Own colors</button>
    <button style="transition: transform 1s">Moves</button><button onfocus="after.focus()">Skipped</button><button id="after">After</button>
    <textarea aria-label="Trap" onkeydown="if (event.key === 'Tab') event.preventDefault()"></textarea>
    <textarea aria-label="Escape" onkeydown="if (event.key === 'Escape') this.free = true; if (event.key === 'Tab' && !this.free) event.preventDefault()"></textarea>
    <div style="position: relative"><button>Covered</button><div style="position: absolute; inset: -9px; background: silver"></div></div>
    <button style="margin-left: 500px">Far</button><div style="position: fixed; left: -300px; width: 200px"><button>Drawer</button></div>
    <button id="mouse" onkeydown="event.preventDefault()" onclick="loose.hidden = false">Loose</button>
    <button id="native" onclick="lost.showModal()">Lost</button>
    <button id="beside-open" onclick="beside.hidden = false; aside.focus()">Beside</button>
    <div id="beside" role="dialog" aria-modal="false" aria-label="Beside dialog" onkeydown="if (event.key === 'Escape') this.hidden = true" hidden>
      <button id="aside">Inside</button><textarea aria-label="Trap beside" onkeydown="event.stopPropagation(); if (event.key === 'Tab') event.preventDefault()"></textarea></div>
    <div id="loose" class="modal" role="dialog" aria-modal="true" aria-label="Loose dialog" hidden><button>Inside</button></div>
    <dialog id="lost" aria-label="Lost dialog" onclose="setTimeout(() => document.activeElement.blur())"><button>Inside</button></dialog></main>`
  const context = await browser.newContext({viewport: wide, reducedMotion: 'reduce'})
  try {
    const page = await context.newPage()
    page.setDefaultTimeout(10000)
    const open = target => target.setContent(document)
    await open(page)
    const {visit, result} = await audit()
    await visit(page, 'Self test', [
      {view: 'page', open},
      {view: 'ring', open: target => target.setContent(document.replace(/<main>[^]*<\/main>/, '<main><h1>Ring</h1><button>One</button><button id="two">Two</button>'
        + '<button>Three</button><button onkeydown="if (event.key === \'Tab\' && !event.shiftKey) { event.preventDefault(); two.focus() }">Four</button></main>'))},
      {view: 'middle ring', open: target => target.setContent(document.replace(/<main>[^]*<\/main>/, '<main><h1>Ring</h1><button>One</button><button id="two">Two</button>'
        + '<button onkeydown="if (event.key === \'Tab\' && !event.shiftKey) { event.preventDefault(); two.focus() }">Three</button><button>Four</button><button>Five</button></main>'))},
      {view: 'loose', open, opener: target => target.locator('#mouse'), dialog: target => target.locator('#loose')},
      {view: 'lost', open, opener: target => target.locator('#native'), dialog: target => target.locator('#lost')},
      {view: 'beside', open, opener: target => target.locator('#beside-open'), dialog: target => target.locator('#beside'), modal: false},
    ])
    const found = new Set(result.findings.map(item => item.rule))
    assert.deepEqual(result.problems, [])
    assert.deepEqual(defects.filter(rule => !found.has(rule)), [], 'the checks missed defects made for them')
    assert.ok(result.findings.some(item => item.view === 'beside' && item.rule === 'keyboard-trap'), 'the walk of a dialog that is not modal missed its trap')
    // The evidence names the reason and the way there.
    const traps = view => result.findings.filter(item => item.view === view && item.rule === 'keyboard-trap').map(item => item.detail)
    assert.ok(traps('page').some(detail => /^Tab, and Escape then Tab, left .* > Trap$/.test(detail)), 'no reason for the trap: ' + traps('page'))
    assert.ok(traps('ring').some(detail => /^No way out: .* > Two > Three > Four > Two/.test(detail)), 'no reason for the ring: ' + traps('ring'))
    assert.ok(traps('middle ring').some(detail => /^Ring: .* with 2 controls .* > Two > Three > Two/.test(detail)), 'no reason for the middle ring: ' + traps('middle ring'))
    for (const view of ['ring', 'middle ring']) assert.ok(result.findings.some(item => item.view === view && item.rule === 'keyboard-trap'), 'the walk missed the trap of the ' + view)
    assert.ok(result.findings.some(item => item.theme === 'dark' && item.rule === 'focus-visible'), 'the focus was not checked in the dark theme')
  } finally {
    await context.close()
  }
}

export async function accessibility({browser, context, tab, signIn, api, origin, admin, organization, pass}) {
  await selfTest(browser)
  pass('the accessibility checks reported every defect of their test page')
  const {visit, watch, finish, setTheme, part} = await audit()

  // ---- Seeded data. Fixed names, so that findings do not depend on the run. ----
  const plugin = name => 'org.fuzzypeanut.' + name
  const base = name => origin + '/apps/' + encodeURIComponent(organization) + '/' + plugin(name)
  const title = 'Accessibility check'
  await api('POST', plugin('contacts'), '/contacts', {name: title, email: 'accessibility@example.invalid', telephone: '+1 555 0161'}, [201])
  const content = Buffer.from('Synthetic text for the accessibility check.\n')
  const {createHash, randomUUID} = await import('node:crypto')
  const upload = await api('POST', plugin('files'), '/uploads', {parent: 'root', name: 'accessibility.txt', size: content.length}, [200, 201])
  const stored = await context.request.fetch(origin + '/api/v1/plugins/' + plugin('files') + '/upload?id=' + upload.id + '&offset=0&sha256='
    + createHash('sha256').update(content).digest('hex'), {method: 'PUT', data: content, headers: {'X-FP-Organization': organization,
      Origin: origin, 'Idempotency-Key': randomUUID(), 'Content-Type': 'application/octet-stream'}})
  assert.ok(stored.ok(), 'chunk upload: ' + stored.status())
  await api('POST', plugin('files'), '/upload/complete?id=' + upload.id, undefined, [200, 201])
  for (const name of ['documents', 'spreadsheets', 'presentations']) await api('POST', plugin(name), '/resources', {title}, [200, 201])

  watch(tab)
  await tab.setViewportSize(wide)
  const library = (name, button) => async page => {
    await page.goto(base(name))
    await button(page).first().waitFor({timeout: 60000})
  }
  const button = (page, name) => page.getByRole('button', {name, exact: true})
  const dialog = (page, name) => page.getByRole('dialog', {name, exact: true})

  // ---- The workspace Shell ----
  const signedOut = await browser.newContext({ignoreHTTPSErrors: true, viewport: wide, reducedMotion: 'reduce'})
  try {
    const page = await signedOut.newPage()
    page.setDefaultTimeout(30000)
    watch(page)
    await page.goto(origin)
    await visit(page, 'Shell', [{view: 'sign in', open: async page => {
      await page.goto(origin)
      await page.getByRole('heading', {name: 'Sign in', exact: true}).waitFor()
    }}])
  } finally {
    await signedOut.close()
  }
  const account = async page => {
    await page.goto(origin)
    await page.getByRole('navigation', {name: 'Workspace'}).getByRole('button', {name: 'Account', exact: true}).click()
    await page.getByRole('heading', {name: 'Account', exact: true}).waitFor()
    await button(page, 'Replace authenticator').waitFor()
  }
  await tab.goto(origin)
  await visit(tab, 'Shell', [
    {view: 'applications', open: async page => {
      await page.goto(origin)
      await page.getByRole('table', {name: 'Available applications'}).waitFor()
    }},
    {view: 'account', open: account},
    {view: 'component catalog', open: async page => {
      await account(page)
      await page.getByText('Developer tools', {exact: true}).click()
      await button(page, 'Component catalog').click()
      await button(page, 'Open example dialog').waitFor()
    }},
    {view: 'authenticator dialog', open: account, opener: page => button(page, 'Replace authenticator'),
      dialog: page => page.getByRole('dialog')},
  ])

  // ---- The seven applications ----
  const contact = page => page.locator('.contact-row').filter({hasText: title}).first()
  await visit(tab, 'Contacts', [
    {view: 'contact list', open: library('contacts', contact)},
    {view: 'contact', open: async page => {
      await library('contacts', contact)(page)
      await contact(page).click()
      await page.getByRole('heading', {name: title, exact: true}).waitFor()
    }},
    {view: 'contact editor', open: async page => {
      await library('contacts', contact)(page)
      await contact(page).click()
      await button(page, 'Edit contact').click()
      await page.getByLabel('Display name', {exact: true}).waitFor()
    }},
    {view: 'delete dialog', open: async page => {
      await library('contacts', contact)(page)
      await contact(page).click()
    }, opener: page => button(page, 'Delete contact'), dialog: page => dialog(page, 'Delete contact')},
  ])

  await part('Calendar', tab, async () => {
    const event = page => page.locator('.calendar button.event').filter({hasText: title}).first()
    await tab.goto(base('calendar'))
    await button(tab, 'New event').first().click()
    const editor = tab.getByRole('dialog', {name: 'Quick event'})
    await editor.getByLabel('Title').fill(title)
    // The actions phase saved a meeting at the default time. Two events side by side can leave a gap of 1/64 pixel over
    // the time slot below them, depending on the weekday's column, and axe-core then measures that gap as the target.
    for (const [label, time] of [['End', '13:00'], ['Start', '12:00']]) {
      const field = editor.getByLabel(label, {exact: true})
      await field.fill((await field.inputValue()).slice(0, 11) + time)
    }
    // A reload of the page closes the editor too, so only the answer shows that the event is stored.
    const [saved] = await Promise.all([
      tab.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith(plugin('calendar') + '/events')),
      editor.getByRole('button', {name: 'Save', exact: true}).click(),
    ])
    assert.ok(saved.ok(), 'Calendar event: ' + saved.status())
    await editor.waitFor({state: 'hidden'})
    await visit(tab, 'Calendar', [
      {view: 'calendar', open: library('calendar', event)},
      {view: 'event editor', open: library('calendar', event), opener: event, dialog: page => dialog(page, 'Edit event')},
      {view: 'new calendar dialog', open: library('calendar', event), opener: page => button(page, 'New calendar'),
        dialog: page => dialog(page, 'New calendar')},
    ])
  })

  await part('Mail', tab, async () => {
    // The mailbox that the members phase connected receives a message from itself.
    const message = page => page.locator('.mail-row').filter({hasText: title}).first()
    const newMessage = page => button(page, 'New message')
    await library('mail', newMessage)(tab)
    if (!await message(tab).isVisible()) {
      await newMessage(tab).click()
      const compose = dialog(tab, 'New message')
      await compose.getByLabel('To', {exact: true}).fill('alice@example.test')
      await compose.getByLabel('To', {exact: true}).press('Enter')
      await compose.getByPlaceholder('Subject').fill(title)
      await compose.getByRole('textbox', {name: 'Message body'}).fill('Synthetic message for the accessibility check.')
      await compose.getByText(/^Saved /).waitFor()
      await compose.getByRole('button', {name: 'Send', exact: true}).click()
      for (let attempt = 0; attempt < 40 && !await message(tab).isVisible(); attempt++) {
        await tab.waitForTimeout(3000)
        await button(tab, 'Check for new mail').click()
      }
    }
    await visit(tab, 'Mail', [
      {view: 'message list', open: library('mail', message)},
      {view: 'message', open: async page => {
        await library('mail', message)(page)
        await message(page).click()
        await page.getByRole('heading', {name: title, exact: true}).waitFor()
        await page.locator('.mail-body').first().waitFor({timeout: 60000}).catch(async error => {
          throw Error('the message did not open: ' + (await page.locator('.mail-reader').innerText().catch(() => 'no reader')).slice(0, 600) + '\n' + error)
        })
      }},
      {view: 'compose', open: library('mail', message), opener: newMessage, dialog: page => dialog(page, 'New message'), modal: false},
      {view: 'shortcuts dialog', open: library('mail', message), opener: page => button(page, 'Keyboard shortcuts'),
        dialog: page => dialog(page, 'Keyboard shortcuts')},
    ])
  })

  const file = page => page.locator('.files-open').filter({hasText: 'accessibility.txt'}).first()
  await visit(tab, 'Files', [
    {view: 'my files', open: library('files', file)},
    {view: 'preview', open: library('files', file), opener: file, dialog: page => dialog(page, 'Preview of accessibility.txt')},
    {view: 'new folder dialog', open: library('files', file), opener: page => page.locator('.files-header-actions').getByRole('button', {name: 'New folder'}),
      dialog: page => page.getByRole('dialog')},
  ])

  // The editors: the library, an opened item, a dialog of the library and a dialog of the editor.
  const entry = page => page.getByRole('link', {name: new RegExp(title)}).first()
  const office = (name, ready) => async page => {
    await library(name, entry)(page)
    await entry(page).click()
    await ready(page).waitFor({timeout: 60000})
    await page.waitForTimeout(1500)
  }
  const rename = name => async page => {
    await library(name, entry)(page)
    await page.locator('[aria-label="Actions for ' + title + '"]').first().click()
  }
  const renameOpener = page => page.locator('button, [role=menuitem]').filter({hasText: /^\s*Rename\s*$/}).filter({visible: true}).first()
  const openDocument = office('documents', page => page.locator('.fp-editor').first())
  // The keyboard walk types tabs into the document. Leaving before they are saved makes Documents offer the unsent draft
  // on the next visit, and that dialog would cover the view to check.
  const documents = async page => {
    if (page.url().startsWith(base('documents') + '/')) await page.getByText('Saved', {exact: true}).first().waitFor()
    await openDocument(page)
    assert.equal(await page.getByRole('dialog').count(), 0, 'Documents opened with a dialog over the editor')
  }
  await visit(tab, 'Documents', [
    {view: 'library', open: library('documents', entry)},
    {view: 'rename dialog', open: rename('documents'), opener: renameOpener, dialog: page => page.getByRole('dialog')},
    {view: 'editor', open: documents},
    {view: 'share dialog', open: documents, opener: page => button(page, 'Share'), dialog: page => page.getByRole('dialog')},
  ])
  const spreadsheets = office('spreadsheets', page => page.getByTestId('grid-canvas'))
  await visit(tab, 'Spreadsheets', [
    {view: 'library', open: library('spreadsheets', entry)},
    {view: 'rename dialog', open: rename('spreadsheets'), opener: renameOpener, dialog: page => page.getByRole('dialog')},
    {view: 'editor', open: spreadsheets},
    {view: 'editor dialog', open: async page => {
      await spreadsheets(page)
      await page.getByTestId('menu-file').click()
    }, opener: page => page.getByRole('menuitem', {name: 'Rename'}), dialog: page => dialog(page, 'Rename spreadsheet')},
  ])
  const presentations = office('presentations', page => page.getByTestId('slide-host'))
  await visit(tab, 'Presentations', [
    {view: 'library', open: library('presentations', entry)},
    {view: 'rename dialog', open: rename('presentations'), opener: renameOpener, dialog: page => page.getByRole('dialog')},
    {view: 'editor', open: presentations},
    {view: 'page setup dialog', open: async page => {
      await presentations(page)
      await page.getByTestId('menu-file').click()
    }, opener: page => page.locator('.menubar-pop button, [role=menuitem]').filter({hasText: 'Page setup'}).first(),
      dialog: page => dialog(page, 'Page setup')},
  ])
  await setTheme(tab, 'system')

  // ---- The Administrative Shell ----
  await part('Administrative Shell', null, async () => {
    const administrator = JSON.parse(await readFile('/state/account.json', 'utf8'))
    const shellContext = await browser.newContext({ignoreHTTPSErrors: true, viewport: wide, reducedMotion: 'reduce'})
    try {
      const shell = await shellContext.newPage()
      shell.setDefaultTimeout(30000)
      watch(shell)
      await shell.goto(admin)
      await signIn(shell, administrator.login, administrator.password, administrator.key)
      const nav = shell.getByRole('navigation', {name: 'Workspace'})
      await nav.waitFor()
      const organizations = nav.getByRole('combobox', {name: 'Organization'})
      const open = name => async page => {
        await page.goto(admin)
        if (await organizations.count()) await organizations.selectOption(organization)
        await nav.getByRole('button', {name, exact: true}).click()
        await page.waitForLoadState('networkidle')
        await page.locator('#content h1').first().waitFor()
      }
      await nav.getByRole('button', {name: 'Audit', exact: true}).waitFor()
      const pages = (await nav.getByRole('button').allTextContents()).map(text => text.replace(/^[^A-Za-z]+/, '').trim())
        .filter(name => name && name !== 'Sign out')
      for (const name of ['Overview', 'Server settings', 'Membership', 'Manage plugins', 'Audit']) assert.ok(pages.includes(name), 'the Administrative Shell offers no ' + name)
      await visit(shell, 'Administrative Shell', [
        ...pages.map(name => ({view: name.toLowerCase(), open: open(name)})),
        {view: 'disable plugin dialog', open: open('Manage plugins'), opener: page => button(page, 'Disable Contacts'),
          dialog: page => dialog(page, 'Disable plugin')},
      ])
    } finally {
      await shellContext.close()
    }
  })

  await finish(pass)
}
