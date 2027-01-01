/**
 * What an agent's browser tools do to a page, for both browsers that have them:
 * the desktop's (BrowserSessionService) and the one of a runner session
 * (packages/runner-host). Scripts to run in the page, and input for the
 * DevTools protocol.
 */

/**
 * The page-info serializer, injected into an agent-driven page.
 *
 * It lives here as a standalone string rather than inline in the service so the
 * exact source that runs in the page is the source the unit tests evaluate. A
 * hand-copied equivalent in a test would silently drift from the copy that
 * ships.
 *
 * Security invariant (#1212): this script must never read a form control's
 * `value` into its output. A password input has no `innerText`, so an
 * `innerText || value` label chain hands the live credential straight to the
 * agent and into the session transcript. Rather than classify which fields are
 * sensitive -- a `type === 'password'` test is defeated by a show-password
 * toggle that flips the type to `text`, and an ordinary text input can still
 * hold a recovery phrase -- no control value is serialized at all. Agents get
 * `filled` / `checked` instead, which is enough to confirm that typing landed
 * without the content leaving the page.
 *
 * A textarea is covered by the same rule for a less obvious reason: its
 * *content* is its default value, so `innerText` on a textarea is a value read.
 *
 * The single exception is a push-button input (`submit` / `button` / `reset`),
 * whose `value` is the author-written caption and the only label it has. A user
 * cannot type into one, so it cannot carry user-entered content.
 */
export const PAGE_INFO_SCRIPT = `(() => {
  const sel = 'a[href], button, input, textarea, select, [role=button], [role=link], [onclick], [contenteditable=""], [contenteditable="true"]';
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none';
  };
  /** Input types whose value is an author-written caption, not user input. */
  const CAPTION_TYPES = ['submit', 'button', 'reset'];
  const attr = (el, name) => el.getAttribute(name) || '';
  const isCaptionInput = (tag, type) =>
    tag === 'input' && CAPTION_TYPES.indexOf(type) !== -1;
  /**
   * A label for the element -- never its value. Form controls skip the
   * innerText branch entirely: an input has none, and a textarea's innerText is
   * its default value.
   */
  const labelFor = (el, tag, type) => {
    if (tag === 'select') {
      const opt = el.options ? el.options[el.selectedIndex] : null;
      const optText = opt ? (opt.textContent || '').trim() : '';
      if (optText) return optText;
    } else if (isCaptionInput(tag, type)) {
      const caption = (el.value || '').trim();
      if (caption) return caption;
    } else if (tag !== 'input' && tag !== 'textarea') {
      const own = (el.innerText || '').trim();
      if (own) return own;
    }
    const labelled = el.labels && el.labels[0];
    const labelText = labelled ? (labelled.innerText || labelled.textContent || '').trim() : '';
    if (labelText) return labelText;
    return (
      attr(el, 'aria-label') ||
      attr(el, 'title') ||
      attr(el, 'placeholder') ||
      attr(el, 'name')
    ).trim();
  };
  const els = [...document.querySelectorAll(sel)].filter(isVisible);
  const interactive = els.slice(0, 200).map((el, i) => {
    el.setAttribute('data-nim-idx', String(i));
    const r = el.getBoundingClientRect();
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    const entry = {
      index: i,
      tag: tag,
      type: el.getAttribute('type') || undefined,
      role: el.getAttribute('role') || undefined,
      text: labelFor(el, tag, type).slice(0, 120),
      href: el.getAttribute('href') || undefined,
      rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
    };
    if (type === 'checkbox' || type === 'radio') {
      entry.checked = el.checked === true;
    } else if (tag === 'textarea' || (tag === 'input' && !isCaptionInput(tag, type))) {
      entry.filled = typeof el.value === 'string' && el.value.length > 0;
    }
    return entry;
  });
  return {
    url: location.href,
    title: document.title,
    text: (document.body ? document.body.innerText : '').trim().slice(0, 5000),
    interactive: interactive,
    truncated: els.length > 200,
  };
})()`;

/** An element: a CSS selector, or an index from the page info's `interactive` list. */
export interface PageTarget {
  selector?: string;
  index?: number;
}

function locator({ selector, index }: PageTarget): string {
  const query = typeof index === 'number' ? `[data-nim-idx="${index}"]` : selector ?? '';
  return `document.querySelector(${JSON.stringify(query)})`;
}

/** Scrolls the target into view. Its middle as `{x, y}` in CSS pixels of the viewport, or null when there is none. */
export function targetPointScript(target: PageTarget): string {
  return `(() => {
    const el = ${locator(target)};
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`;
}

/** Focuses the target and empties it with `clear`. False when there is none. */
export function focusScript(target: PageTarget, clear = false): string {
  return `(() => { const el = ${locator(target)}; if (!el) return false; el.focus(); ${
    clear ? "if ('value' in el) el.value = ''; else el.textContent = '';" : ''
  } return true; })()`;
}

export type CdpParams = Record<string, unknown>;

/** `Input.dispatchKeyEvent` params that type `text`; `\n` (or `\r\n`) becomes Enter. */
export function keyEventsForText(text: string): CdpParams[] {
  const events: CdpParams[] = [];
  for (const ch of text.replace(/\r\n?/g, '\n')) {
    if (ch === '\n') {
      const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
      events.push({ type: 'keyDown', ...enter, text: '\r', unmodifiedText: '\r' }, { type: 'keyUp', ...enter });
    } else {
      events.push({ type: 'keyDown', key: ch, text: ch, unmodifiedText: ch }, { type: 'keyUp', key: ch });
    }
  }
  return events;
}

/**
 * Select-all + Delete for the focused field. macOS performs editing through
 * commands rather than key bindings, so they are passed explicitly there.
 */
export function clearEventsFor(platform: string): CdpParams[] {
  const mac = platform === 'darwin';
  const a = { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: mac ? 4 : 2 };
  const del = { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 };
  return [
    { type: 'rawKeyDown', ...a, ...(mac ? { commands: ['selectAll'] } : {}) },
    { type: 'keyUp', ...a },
    { type: 'rawKeyDown', ...del, ...(mac ? { commands: ['deleteForward'] } : {}) },
    { type: 'keyUp', ...del },
  ];
}

/** `Input.dispatchMouseEvent` params for a left click at CSS pixel (x, y). */
export function clickEvents(x: number, y: number): CdpParams[] {
  return [
    { type: 'mouseMoved', x, y },
    { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 },
    { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 },
  ];
}
