import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { createBezzie, providers, cloudflareKVAdapter, cloudflareRateLimitStore, buildCsp, DiscoveryError } from 'bezzie'
import type { Bezzie, CloudflareRateLimitBinding, CspPolicy, Variables } from 'bezzie'

type Env = {
  AUTH0_DOMAIN: string
  AUTH0_CLIENT_ID: string
  AUTH0_CLIENT_SECRET: string
  AUTH0_AUDIENCE: string
  APP_BASE_URL: string
  UPSTREAM_URL: string
  SESSION_KV: KVNamespace
  AUTH_RATE_LIMITER: CloudflareRateLimitBinding
  API_RATE_LIMITER: CloudflareRateLimitBinding
  ASSETS: Fetcher
}

// Module-scope singleton so bezzie's internal discovery cache actually
// persists across requests on a warm isolate, instead of every request
// paying for a fresh OIDC discovery fetch — which matters now that
// cspContributions() below calls it on every request too.
// What the app keeps about the signed-in user. Without mapClaims, bezzie
// stores every ID token claim (iss, aud, nonce, iat, exp, ...) as the user,
// and /api/user would hand them all to the browser. Keep only what the UI
// shows: the session holds less, and the frontend sees nothing it shouldn't
// rely on.
type DemoUser = { sub: string; email?: string; name?: string }

function mapClaims(claims: unknown): DemoUser {
  const c = (claims ?? {}) as Record<string, unknown>
  // Throwing aborts the login with a 500, which is right for a token with
  // no subject.
  if (typeof c.sub !== 'string' || c.sub === '') throw new Error('ID token has no sub claim')
  return {
    sub: c.sub,
    ...(typeof c.email === 'string' ? { email: c.email } : {}),
    ...(typeof c.name === 'string' ? { name: c.name } : {}),
  }
}

let auth: Bezzie<DemoUser> | undefined

function getAuth(env: Env): Bezzie<DemoUser> {
  if (!auth) {
    auth = createBezzie<DemoUser>({
      ...providers.auth0(env.AUTH0_DOMAIN),
      clientId: env.AUTH0_CLIENT_ID,
      clientSecret: env.AUTH0_CLIENT_SECRET,
      audience: env.AUTH0_AUDIENCE,
      adapter: cloudflareKVAdapter(env.SESSION_KV),
      baseUrl: env.APP_BASE_URL,
      defaultReturnTo: '/dashboard',
      // A sign-in that fails (cancelled, expired, Auth0 down) comes back to the
      // app as ?auth_error=<code> instead of ending on a plain error page.
      // App.tsx shows the message, and doesn't start another login.
      redirectOnCallbackError: true,
      mapClaims,
      // __Host- cookies need HTTPS; production always uses it, but local
      // dev runs on plain http://localhost. Without this, the CSRF/session
      // cookies get the __Host- prefix anyway and become unreliable
      // (browser-dependent) over HTTP.
      secureCookies: env.APP_BASE_URL.startsWith('https://'),
      // Count /login and /callback attempts in a Cloudflare Rate Limiting
      // binding (limit 5 per 60s, set in wrangler config) rather than KV.
      // bezzie's own limit is deliberately higher than the binding's, so its
      // in-memory pre-filter never trips first — a 429 here means the binding
      // did the rejecting. windowSeconds matches the binding's period so
      // Retry-After is honest.
      rateLimit: {
        store: cloudflareRateLimitStore(env.AUTH_RATE_LIMITER),
        limit: 10,
        windowSeconds: 60,
      },
    })
  }
  return auth
}

const CSP_POLICY: CspPolicy = {
  'default-src': ["'self'"],
  'script-src': ["'self'", 'https://static.cloudflareinsights.com'],
  'style-src': ["'self'"],
  'img-src': ["'self'"],
  'connect-src': ["'self'"],
  'form-action': ["'self'"],
  // Not covered by default-src: without these the pages could be framed
  // (clickjacking the Logout button), and plugins or a <base> tag allowed.
  'frame-ancestors': ["'none'"],
  'object-src': ["'none'"],
  'base-uri': ["'none'"],
}

// Set on every response, including the raw ones ASSETS.fetch() returns.
// Referrer-Policy keeps the full URL (e.g. /auth/callback?code=...) out of
// the Referer header sent to other origins, as bezzie's README advises.
const SECURITY_HEADERS: Record<string, string> = {
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
}

// Logged once per isolate: during an outage every request would log it.
let warnedNoCspContributions = false

// noinspection JSUnusedGlobalSymbols
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const auth = getAuth(env)

    const app = new Hono<{ Bindings: Env; Variables: Variables<DemoUser> }>()

    // App-wide CSP, merged with the origins bezzie's OIDC discovery says the
    // login flow needs (auth.routes() below merges its own frame-ancestors
    // requirement into this rather than replacing it — see bezzie's README
    // Security section).
    app.use('*', async (c, next) => {
      // buildCsp() unions each directive rather than letting one side
      // overwrite the other: bezzie's empty connect-src/frame-src mean "the
      // login flow doesn't need this," not "the app doesn't need this." The
      // app's own connect-src 'self' (for its same-origin /api/* fetches) must
      // survive regardless of what bezzie contributes. The same goes for
      // form-action: bezzie contributes only the IdP origin, but the Logout
      // button is a same-origin form POST to /auth/logout, so 'self' has to be
      // there too or the browser blocks the submission.
      //
      // script-src also allows Cloudflare's Web Analytics beacon. Cloudflare
      // injects it into the HTML at the edge (it reports back through this
      // site's own /cdn-cgi/rum, which connect-src 'self' already covers).
      // Without this the browser blocks it and page views stop being counted;
      // it is the one non-'self' script origin the demo allows.
      //
      // If OIDC discovery is down, cspContributions() throws. Serve the app's
      // own policy rather than fail every page: the static pages and signed-in
      // API calls still work, and only starting a login (which needs the IdP
      // anyway) is affected.
      let header: string
      try {
        header = buildCsp(CSP_POLICY, await auth.cspContributions())
      } catch (err) {
        if (!(err instanceof DiscoveryError)) throw err
        if (!warnedNoCspContributions) {
          warnedNoCspContributions = true
          console.warn('CSP: OIDC discovery failed, serving the app policy without bezzie contributions:', err.message)
        }
        header = buildCsp(CSP_POLICY)
      }
      c.header('Content-Security-Policy', header)
      await next()
      // c.header() only reaches responses Hono builds itself (JSON, redirects).
      // The pages, scripts and styles come back from ASSETS.fetch as a raw
      // Response with immutable headers, which drops it, so the HTML would be
      // served with no CSP at all. Copy such a response, then apply the policy
      // where it still has none, and the other headers everywhere.
      try {
        c.res.headers.set('X-Content-Type-Options', 'nosniff')
      } catch {
        c.res = new Response(c.res.body, c.res)
      }
      if (!c.res.headers.has('Content-Security-Policy')) {
        c.res.headers.set('Content-Security-Policy', header)
      }
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        c.res.headers.set(name, value)
      }
    })

    // API responses are per-user: never let a browser or a cache keep them.
    app.use('/api/*', async (c, next) => {
      await next()
      c.res.headers.set('Cache-Control', 'no-store')
    })

    app.route('/auth', auth.routes())
    // Anything else under /auth (e.g. GET /auth/logout, which is POST-only)
    // would otherwise fall through to the SPA fallback below and come back as
    // index.html. bezzie's router would already have stamped it with
    // frame-ancestors 'none', so the app's CSP would not be added. A plain 404.
    app.all('/auth/*', (c) => c.text('Not Found', 404))

    app.get('/api/user', auth.optionalMiddleware(), (c) => {
      return c.json({ user: c.var.user ?? null })
    })

    // Rate-limited on top of auth.middleware() — this route makes a real
    // request to the upstream on every call, keyed on the authenticated
    // user rather than IP (auth.rateLimiter() defaults to c.var.user.sub).
    // Counted in its own Rate Limiting binding (30 per 60 s, in wrangler
    // config), not the session KV, which would cost a KV write per call.
    app.get(
      '/api/me',
      auth.middleware(),
      auth.rateLimiter({ limit: 30, windowSeconds: 60, store: cloudflareRateLimitStore(env.API_RATE_LIMITER) }),
      async (c) => {
        // Only the access token goes upstream: never the browser's cookie or
        // other headers. A slow, down or non-JSON upstream is a 502, not a 500.
        let res: Response
        try {
          res = await fetch(`${env.UPSTREAM_URL}/api/me`, {
            headers: { Authorization: `Bearer ${c.var.accessToken}` },
            signal: AbortSignal.timeout(5000),
          })
        } catch (err) {
          console.error('Upstream request failed:', err instanceof Error ? err.message : String(err))
          return c.json({ error: 'upstream_unavailable' }, 502)
        }
        if (!res.headers.get('Content-Type')?.includes('application/json')) {
          return c.json({ error: 'upstream_bad_response', status: res.status }, 502)
        }
        try {
          return c.json(await res.json(), res.status as ContentfulStatusCode)
        } catch {
          return c.json({ error: 'upstream_bad_response', status: res.status }, 502)
        }
      }
    )
    app.all('/api/*', (c) => c.json({ error: 'not_found' }, 404))

    app.all('*', (c) => c.env.ASSETS.fetch(c.req.raw))

    return app.fetch(request, env, ctx)
  }
} satisfies ExportedHandler<Env>
