import type { PGlite } from '@electric-sql/pglite'
import { NextRequest } from 'next/server'
import Stripe from 'stripe'
import { beforeEach, expect, it, vi } from 'vitest'
import { ANN, createDatabase } from './helpers/db'
import { fakeSupabase } from './helpers/supabase'

const SIGNING_SECRET = 'test-signing-secret'
const stripe = new Stripe('test-key')
let db: PGlite
let testMode: boolean
let atStripe: Record<string, { id: string; status: string; created: number; customer: string; metadata: Stripe.Metadata }>

vi.mock('@/lib/stripe', () => ({ getStripe: async () => stripe, isTestMode: async () => testMode }))
vi.mock('@supabase/ssr', () => ({ createServerClient: () => ({
  auth: { getUser: async () => ({ data: { user: { email: 'apeltekci@gmail.com', email_confirmed_at: '2026-01-01T00:00:00Z' } } }) },
}) }))
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({
  ...fakeSupabase(db, { role: 'service_role' }),
  auth: { admin: { getUserById: async () => ({ data: { user: { email: 'ann@example.test' } }, error: null }) } },
}) }))

const { DELETE } = await import('@/app/api/admin/grant-access/route')
const webhook = await import('@/app/api/stripe/webhook/route')

const revoke = () => DELETE(new NextRequest('https://tipjars.test/api/admin/grant-access', { method: 'DELETE', body: JSON.stringify({ user_id: ANN }) }))
const addSubscription = (id: string, status: string, userId = ANN, customer = 'cus_ann') => {
  atStripe[id] = { id, status, created: 1_780_000_000, customer, metadata: { user_id: userId } }
}
const store = (id: string | null) =>
  db.query(`INSERT INTO subscriptions (user_id, status, stripe_subscription_id) VALUES ($1, 'active', $2)`, [ANN, id])
const status = async () => (await db.query<{ status: string }>('SELECT status FROM subscriptions')).rows[0].status

async function deliver(id: string) {
  const payload = JSON.stringify({ id: 'evt_1', object: 'event', type: 'customer.subscription.updated', data: { object: { id } } })
  const response = await webhook.POST(new NextRequest('https://tipjars.test/api/stripe/webhook', {
    method: 'POST', body: payload,
    headers: { 'stripe-signature': stripe.webhooks.generateTestHeaderString({ payload, secret: SIGNING_SECRET }) },
  }))
  expect(response.status).toBe(200)
}

beforeEach(async () => {
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', SIGNING_SECRET)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  testMode = false
  atStripe = {}
  vi.spyOn(stripe.customers, 'list').mockResolvedValue({ data: [{ id: 'cus_ann' }] } as never)
  vi.spyOn(stripe.subscriptions, 'list').mockImplementation((async ({ customer }: { customer: string }) =>
    ({ data: Object.values(atStripe).filter((sub) => sub.customer === customer).map((sub) => ({ ...sub })) })) as never)
  vi.spyOn(stripe.subscriptions, 'search').mockImplementation((async ({ query }: { query: string }) =>
    ({ data: Object.values(atStripe).filter((sub) => query === `metadata['user_id']:'${sub.metadata.user_id}'`).map((sub) => ({ ...sub })) })) as never)
  vi.spyOn(stripe.subscriptions, 'retrieve').mockImplementation((async (id: string) => {
    if (!atStripe[id]) throw new Stripe.errors.StripeInvalidRequestError({ code: 'resource_missing', message: `No such subscription: ${id}` } as never)
    return { ...atStripe[id] }
  }) as never)
  vi.spyOn(stripe.subscriptions, 'cancel').mockImplementation((async (id: string) => {
    if (atStripe[id].status === 'canceled') throw new Error(`No such subscription: ${id}`)
    atStripe[id].status = 'canceled'
  }) as never)
  db = await createDatabase()
})

it.each(['active', 'trialing', 'past_due'])('cancels a subscription that is %s, and the next event keeps it canceled', async (before) => {
  addSubscription('sub_1', before)
  await store('sub_1')

  expect((await revoke()).status).toBe(200)
  expect(atStripe.sub_1.status).toBe('canceled')
  await deliver('sub_1')
  expect(await status()).toBe('canceled')
})

it('cancels every subscription of this user and leaves those of others', async () => {
  addSubscription('sub_1', 'active')
  addSubscription('sub_2', 'active')
  addSubscription('sub_family', 'active', 'someone-else')
  await store('sub_1')

  expect((await revoke()).status).toBe(200)
  await deliver('sub_2')
  expect(await status()).toBe('canceled')
  expect(atStripe.sub_family.status).toBe('active')
})

it('cancels the subscriptions of both customers of a user who changed the email address', async () => {
  addSubscription('sub_1', 'active')
  addSubscription('sub_earlier', 'active', ANN, 'cus_earlier')
  await store('sub_1')

  expect((await revoke()).status).toBe(200)
  expect(atStripe.sub_1.status).toBe('canceled')
  expect(atStripe.sub_earlier.status).toBe('canceled')
  await deliver('sub_earlier')
  expect(await status()).toBe('canceled')
})

it('ends access that was granted without a subscription', async () => {
  await store(null)
  expect((await revoke()).status).toBe(200)
  expect(await status()).toBe('canceled')
})

it('keeps the access and reports an error when Stripe cannot cancel', async () => {
  addSubscription('sub_1', 'active')
  await store('sub_1')
  vi.spyOn(stripe.subscriptions, 'cancel').mockRejectedValue(new Error('Stripe is not available'))

  expect((await revoke()).status).toBe(500)
  expect(await status()).toBe('active')
})

it('asks for live mode when the subscription is not in test mode', async () => {
  testMode = true
  await store('sub_live')

  expect((await revoke()).status).toBe(409)
  expect(await status()).toBe('active')
})

it('revokes in live mode when the stored subscription was bought in test mode', async () => {
  await store('sub_test_mode')
  expect((await revoke()).status).toBe(200)
  expect(await status()).toBe('canceled')
})
