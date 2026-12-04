// Sign-in with your own TickTick app (developer.ticktick.com): OAuth 2 with a local redirect. The
// worker listens on localhost for the browser to come back; when it cannot, the panel takes the
// address the browser landed on. TickTick matches the redirect address exactly, port included.
import { randomBytes } from 'node:crypto'

export const AUTH_URL = 'https://ticktick.com/oauth/authorize'
export const TOKEN_URL = 'https://ticktick.com/oauth/token'
export const SCOPES = 'tasks:read tasks:write'
/** The port the app registers in its redirect URL, and the worker listens on. */
export const PORT = 47914
export const REDIRECT = `http://localhost:${PORT}/`

type Fail = Error & { code?: string; status?: number }
function fail(code: string, message: string, status?: number): Fail {
  const error: Fail = new Error(message)
  error.code = code
  if (status !== undefined) error.status = status
  return error
}

const b64url = (buf: Buffer) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

export type App = { clientId: string; clientSecret: string }
export type Flow = { id: string; state: string; url: string }

/** The browser address for a sign-in. */
export function makeFlow(app: App): Flow {
  const state = b64url(randomBytes(16))
  const params = new URLSearchParams({ client_id: app.clientId, scope: SCOPES, state, redirect_uri: REDIRECT, response_type: 'code' })
  return { id: b64url(randomBytes(9)), state, url: `${AUTH_URL}?${params}` }
}

/** The code from the address the browser landed on, checked against the flow's state. */
export function codeFrom(flow: Flow, redirect: string): string {
  let url: URL
  try {
    url = new URL(redirect.trim())
  } catch {
    throw fail('invalid_params', 'Paste the whole address from the browser bar (it starts with http://localhost).')
  }
  if (url.searchParams.get('state') !== flow.state) throw fail('invalid_params', 'This address is from another sign-in. Start again.')
  const error = url.searchParams.get('error')
  if (error) throw fail('not_permitted', `Sign-in refused: ${url.searchParams.get('error_description') ?? error}`)
  const code = url.searchParams.get('code')
  if (!code) throw fail('invalid_params', 'The address has no code. Paste the address the browser shows after you allow access.')
  return code
}

/** The code for an access token (TickTick wants the app's ID and secret as Basic auth). */
export async function exchange(app: App, code: string): Promise<string> {
  let response: Response
  try {
    response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`, 'utf8').toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, scope: SCOPES }),
      // A panel request ends after 30 s.
      signal: AbortSignal.timeout(10_000)
    })
  } catch (error) {
    throw fail('unavailable', `Cannot reach TickTick: ${(error as Error).message}`)
  }
  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>
  if (!response.ok || typeof json.access_token !== 'string') {
    const why = String(json.error_description ?? json.error ?? response.status).slice(0, 300)
    if (json.error === 'invalid_client' || response.status === 401)
      throw fail('not_permitted', 'TickTick refused the client ID or secret. Check them (Use another app), then sign in again.', response.status)
    throw fail('action_failed', `Sign-in failed: ${why}`, response.status)
  }
  return json.access_token
}

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const PAGE = (title: string, line: string) =>
  `<!doctype html><meta charset="utf-8"><title>${escape(title)}</title>` +
  `<body style="font:16px system-ui;background:#1b1b1b;color:#e8e8e8;display:grid;place-items:center;height:90vh">` +
  `<div><h2>${escape(title)}</h2><p>${escape(line)}</p></div>`

export type Listener = { close(): void }

/**
 * A server on 127.0.0.1 and ::1 (PORT) that hands this sign-in's return to `onRedirect` until one
 * succeeds, then closes; 10 minutes at most. Null when the port is taken: the panel pastes.
 */
export async function listen(
  onRedirect: (url: string) => Promise<string | null>,
  accepts: (params: URLSearchParams) => boolean,
  log: (m: string) => void
): Promise<Listener | null> {
  let http: typeof import('node:http')
  try {
    http = await import('node:http')
  } catch {
    return null
  }
  const servers: import('node:http').Server[] = []
  let done = false
  const close = () => {
    for (const s of servers) s.close()
  }
  const handler = (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
    const url = `http://localhost${req.url ?? '/'}`
    let params: URLSearchParams
    try {
      params = new URL(url).searchParams
    } catch {
      // A throw here would be uncaught and stop the worker.
      res.writeHead(400).end()
      return
    }
    if (done || (!params.has('code') && !params.has('error')) || !accepts(params)) {
      res.writeHead(404).end()
      return
    }
    onRedirect(url)
      .then((problem) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        if (problem) {
          res.end(PAGE('Not connected', problem))
          return
        }
        done = true
        res.end(PAGE('TickTick connected', 'You can close this tab and go back to Orca.'))
        setTimeout(close, 500)
      })
      .catch((e: Error) => {
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(PAGE('Not connected', e.message))
      })
  }
  const start = (host: string) =>
    new Promise<void>((resolve, reject) => {
      const server = http.createServer(handler)
      server.once('error', reject)
      server.listen(PORT, host, () => {
        // The port alone must not keep the worker alive.
        server.unref()
        servers.push(server)
        resolve()
      })
    })
  try {
    // The port may still be held a moment by the sign-in just closed: one more try.
    await start('127.0.0.1').catch(async () => {
      await new Promise((r) => setTimeout(r, 400))
      await start('127.0.0.1')
    })
    await start('::1').catch((e: Error) => log(`no ::1 listener: ${e.message}`))
    const timer = setTimeout(close, 10 * 60_000) as unknown as { unref?: () => void }
    timer.unref?.()
    return { close }
  } catch (e) {
    log(`sign-in server failed: ${(e as Error).message}`)
    close()
    return null
  }
}
