import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import type { PGlite } from '@electric-sql/pglite'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ANN, createDatabase } from './helpers/db'
import { fakeSupabase } from './helpers/supabase'

const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const stranger = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const getKey = vi.fn(async ({ key_id }: { key_id: string }) => {
  if (key_id !== 'key-1') throw new Error('INVALID_WEBHOOK_VERIFICATION_KEY_ID')
  return { data: { key: { ...publicKey.export({ format: 'jwk' }), alg: 'ES256', kid: 'key-1', use: 'sig' } } }
})
let db: PGlite

vi.mock('@/lib/plaid', () => ({ plaidClient: { webhookVerificationKeyGet: getKey } }))
vi.mock('@supabase/supabase-js', () => ({ createClient: () => fakeSupabase(db, { role: 'service_role' }) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fakeSupabase(db, { role: 'anon' }) }))
vi.mock('@supabase/ssr', () => ({ createServerClient: () => fakeSupabase(db, { role: 'anon' }) }))

const { proxy } = await import('@/proxy')
const webhook = await import('@/app/api/plaid/webhook/route')
const reminders = await import('@/app/api/cron/daily-reminders/route')

const BANK_ERROR = JSON.stringify({
  webhook_type: 'ITEM', webhook_code: 'ERROR', item_id: 'item-1',
  error: { error_code: 'ITEM_LOGIN_REQUIRED', error_message: 'the login details have changed' },
}, null, 2)

const now = () => Math.floor(Date.now() / 1000)
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

function token({ body = BANK_ERROR, iat = now(), key = privateKey, alg = 'ES256', kid = 'key-1' } = {}) {
  const signed = `${encode({ alg, kid, typ: 'JWT' })}.${encode({ iat, request_body_sha256: createHash('sha256').update(body).digest('hex') })}`
  return `${signed}.${sign('sha256', Buffer.from(signed), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
}

/** Sends a request without a session through proxy.ts, and on to the route when the proxy lets it pass. */
async function signedOut(path: string, init: { method?: string; body?: string; headers?: Record<string, string> }, route: (request: NextRequest) => Promise<Response>) {
  const request = () => new NextRequest(`https://tipjars.test${path}`, init)
  const response = await proxy(request())
  return response.headers.get('x-middleware-next') ? route(request()) : response
}

const deliver = (verification?: string, body = BANK_ERROR) => signedOut('/api/plaid/webhook', {
  method: 'POST', body, headers: verification === undefined ? {} : { 'plaid-verification': verification },
}, webhook.POST)
const runReminders = (authorization?: string) =>
  signedOut('/api/cron/daily-reminders', { headers: authorization ? { authorization } : {} }, reminders.GET)
const bank = async () => (await db.query('SELECT status, error_code FROM plaid_items')).rows

beforeEach(async () => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://supabase.test')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'test-anon-key')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-key')
  vi.stubEnv('CRON_SECRET', 'test-cron-secret')
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true })))
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  db = await createDatabase()
  await db.query(`INSERT INTO plaid_items (user_id, plaid_item_id, access_token) VALUES ($1, 'item-1', 'test-access-token')`, [ANN])
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

it('marks the bank as failed when Plaid signed the webhook', async () => {
  expect((await deliver(token())).status).toBe(200)
  expect(await bank()).toEqual([{ status: 'error', error_code: 'ITEM_LOGIN_REQUIRED' }])
})

it.each([
  ['no signature', () => deliver()],
  ['a malformed signature', () => deliver('not-a-token')],
  ['a signature by another key', () => deliver(token({ key: stranger.privateKey }))],
  ['an unknown key', () => deliver(token({ kid: 'key-2' }))],
  ['another algorithm', () => deliver(token({ alg: 'none' }))],
  ['a signature older than five minutes', () => deliver(token({ iat: now() - 301 }))],
  ['a body that was changed', () => deliver(token(), BANK_ERROR.replace('ERROR', 'USER_PERMISSION_REVOKED'))],
])('refuses a webhook with %s', async (_, send) => {
  expect((await send()).status).toBe(401)
  expect(await bank()).toEqual([{ status: 'active', error_code: null }])
})

it('does not confirm a webhook that could not be saved', async () => {
  await db.exec('ALTER TABLE plaid_items RENAME TO plaid_items_offline')
  expect((await deliver(token())).status).toBe(500)
})

it('runs the daily reminders with the secret', async () => {
  expect((await runReminders('Bearer test-cron-secret')).status).toBe(200)
  expect(fetch).toHaveBeenCalledOnce()
})

it('refuses the daily reminders without the secret', async () => {
  expect((await runReminders()).status).toBe(401)
  expect((await runReminders('Bearer wrong')).status).toBe(401)
  vi.stubEnv('CRON_SECRET', '')
  expect((await runReminders()).status).toBe(401)
  expect(fetch).not.toHaveBeenCalled()
})

it('still sends other signed-out requests to the sign-in page', async () => {
  const response = await proxy(new NextRequest('https://tipjars.test/api/plaid/sync', { method: 'POST' }))
  expect(new URL(response.headers.get('location')!).pathname).toBe('/login')
})
