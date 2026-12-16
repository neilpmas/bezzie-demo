import { createRemoteJWKSet, jwtVerify } from 'jose'

type Env = {
  AUTH0_DOMAIN: string
  AUTH0_AUDIENCE: string
  WORKER_ORIGIN: string
}

// One JWKS client per isolate. jose caches the keys and rate-limits refetches
// inside the object createRemoteJWKSet() returns, so creating it per request
// would fetch Auth0's keys on every call, even for a forged token.
let jwks: { domain: string; keys: ReturnType<typeof createRemoteJWKSet> } | undefined

function getJwks(domain: string): ReturnType<typeof createRemoteJWKSet> {
  if (jwks?.domain !== domain) {
    jwks = { domain, keys: createRemoteJWKSet(new URL(`https://${domain}/.well-known/jwks.json`)) }
  }
  return jwks.keys
}

function corsHeaders(origin: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization',
  }
}

// noinspection JSUnusedGlobalSymbols
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const cors = corsHeaders(env.WORKER_ORIGIN)

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors })
    }

    if (url.pathname === '/api/me' && request.method === 'GET') {
      const authHeader = request.headers.get('Authorization')

      if (!authHeader?.startsWith('Bearer ')) {
        return new Response(JSON.stringify({ error: 'unauthorized' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json', ...cors },
        })
      }

      const token = authHeader.slice(7)
      const JWKS = getJwks(env.AUTH0_DOMAIN)

      try {
        await jwtVerify(token, JWKS, {
          issuer: `https://${env.AUTH0_DOMAIN}/`,
          audience: env.AUTH0_AUDIENCE,
        })
      } catch {
        return new Response(JSON.stringify({ error: 'forbidden' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json', ...cors },
        })
      }

      return new Response(
        JSON.stringify({
          message: 'Hello from the upstream API',
          timestamp: new Date().toISOString(),
          receivedAuthorization: true,
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json', ...cors },
        }
      )
    }

    return new Response('Not Found', { status: 404 })
  },
} satisfies ExportedHandler<Env>
