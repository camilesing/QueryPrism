/** The two message types of the embed ↔ host handshake. */
export const EMBED_READY = 'queryprism_embed:ready'
export const EMBED_PARENT = 'queryprism_embed:parent'

/** How often the ready message is re-announced until the host answers. */
export const EMBED_ANNOUNCE_INTERVAL_MS = 500

/**
 * Proves which page embedded us. A server never learns who framed a document
 * (a Referer can be suppressed), but the browser does: the `origin` of a
 * postMessage event is set by the browser and cannot be forged. The embed page
 * announces itself with a one-time nonce and withholds everything until the
 * parent answers from a whitelisted origin.
 *
 * Rejects with 'not_embedded' when opened top-level, 'origin_not_allowed' when
 * the parent is not on the list, 'timeout' when nobody answers. The ready
 * message is re-announced until then: a host page registers its listener only
 * once its own scripts run, which can be after this page has loaded — a
 * single message would be missed and the link would read as a timeout. The
 * host side is embedHostCode() below.
 *
 * Known limitation: this stops third-party pages from re-embedding a link, not
 * a host that proxies both the page and the API (it would need the password).
 */
export function verifyParentOrigin(allowed: string[], timeoutMs = 4000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (window.parent === window) {
      reject(new Error('not_embedded'))
      return
    }
    const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36)
    const allowedLower = allowed.map((o) => o.toLowerCase())
    let timer = 0
    let retryTimer = 0
    const cleanup = () => {
      window.removeEventListener('message', onMessage)
      window.clearTimeout(timer)
      window.clearInterval(retryTimer)
    }
    const onMessage = (event: MessageEvent) => {
      // only the framing window may answer; a sibling frame cannot
      if (event.source !== window.parent) return
      const data = event.data as { type?: string; nonce?: string } | null
      if (!data || data.type !== EMBED_PARENT || data.nonce !== nonce) return
      cleanup()
      if (allowedLower.includes(String(event.origin).toLowerCase())) resolve()
      else reject(new Error('origin_not_allowed'))
    }
    window.addEventListener('message', onMessage)
    timer = window.setTimeout(() => {
      cleanup()
      reject(new Error('timeout'))
    }, timeoutMs)
    // '*' carries no secret: the payload is the one-time nonce only, and the
    // host chooses the reply target. Re-announced until the host answers (the
    // first valid reply cleans up; later ones find no listener).
    const announce = () => window.parent.postMessage({ type: EMBED_READY, nonce }, '*')
    announce()
    retryTimer = window.setInterval(announce, EMBED_ANNOUNCE_INTERVAL_MS)
  })
}

/** The URL of an embed link on this deployment. */
export function embedPageUrl(token: string): string {
  return window.location.origin + '/#/embed/dashboard/' + token
}

/** The iframe tag for a link. */
export function embedIframeCode(token: string): string {
  return (
    `<iframe src="${embedPageUrl(token)}" width="100%" height="600" ` +
    'frameborder="0" allowfullscreen></iframe>'
  )
}

/** The snippet the host page needs when the link restricts its origins. */
export function embedHostCode(): string {
  const lines = [
    '<scr' + 'ipt>',
    'var QUERYPRISM_ORIGIN = ' + JSON.stringify(window.location.origin) + ';',
    "window.addEventListener('message', function (e) {",
    '  if (e.origin !== QUERYPRISM_ORIGIN) return;',
    "  if (e.data && e.data.type === '" + EMBED_READY + "') {",
    "    e.source.postMessage({ type: '" + EMBED_PARENT + "', nonce: e.data.nonce }, e.origin);",
    '  }',
    '});',
    '</scr' + 'ipt>',
  ]
  return lines.join('\n')
}
