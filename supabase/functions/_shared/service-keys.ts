import { timingSafeEqual } from 'node:crypto'

interface Env {
  get(name: string): string | undefined
}

// Supabase injects SUPABASE_SECRET_KEYS as a JSON object of key name to key.
function readSecretKeys(env: Env): Record<string, unknown> {
  const raw = env.get('SUPABASE_SECRET_KEYS')
  if (!raw) return {}

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // The parser's own message quotes the input, which is a secret.
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('SUPABASE_SECRET_KEYS is not a JSON object of named keys')
  }
  return parsed as Record<string, unknown>
}

// Preferred key first: "default", then any other secret key, then the legacy service_role key.
function getServiceKeys(env: Env): string[] {
  const { default: defaultKey, ...otherKeys } = readSecretKeys(env)
  const keys = [defaultKey, ...Object.values(otherKeys), env.get('SUPABASE_SERVICE_ROLE_KEY')]
    .filter((key): key is string => typeof key === 'string' && key !== '')

  if (keys.length === 0) {
    throw new Error('No Supabase admin key: SUPABASE_SECRET_KEYS and SUPABASE_SERVICE_ROLE_KEY are both empty')
  }
  return keys
}

export function getAdminKey(env: Env = Deno.env): string {
  return getServiceKeys(env)[0]
}

// Secret keys are not JWTs, so the platform's verify_jwt check cannot authenticate them.
// Functions that run with verify_jwt = false must call this before doing any work.
export function isServiceCaller(req: Request, env: Env = Deno.env): boolean {
  const encoder = new TextEncoder()
  const accepted = getServiceKeys(env).map((key) => encoder.encode(key))
  const presented = [
    req.headers.get('apikey'),
    req.headers.get('authorization')?.replace(/^Bearer\s+/i, ''),
  ]

  return presented.some((value) => {
    if (!value) return false
    const bytes = encoder.encode(value)
    return accepted.some((key) => key.byteLength === bytes.byteLength && timingSafeEqual(key, bytes))
  })
}
