import type { PGlite } from '@electric-sql/pglite'
import { NextRequest } from 'next/server'
import Stripe from 'stripe'
import { beforeEach, expect, it, vi } from 'vitest'
import { ANN, createDatabase } from './helpers/db'
import { fakeSupabase } from './helpers/supabase'

const SIGNING_SECRET = 'test-signing-secret'
const stripe = new Stripe('test-key')
let db: PGlite

vi.mock('@/lib/stripe', () => ({ getStripe: async () => stripe }))
vi.mock('@supabase/supabase-js', () => ({ createClient: () => fakeSupabase(db, { role: 'service_role' }) }))

const { POST } = await import('@/app/api/stripe/webhook/route')

const subscription = {
  id: 'sub_1', object: 'subscription', status: 'active', customer: 'cus_1', metadata: { user_id: ANN },
  trial_end: null, cancel_at_period_end: false,
  items: { data: [{ current_period_start: 1_790_000_000, current_period_end: 1_792_000_000 }] },
}

function deliver(type: string, object: unknown) {
  const payload = JSON.stringify({ id: 'evt_1', object: 'event', type, data: { object } })
  return POST(new NextRequest('https://tipjars.test/api/stripe/webhook', {
    method: 'POST',
    body: payload,
    headers: { 'stripe-signature': stripe.webhooks.generateTestHeaderString({ payload, secret: SIGNING_SECRET }) },
  }))
}

const checkoutCompleted = () =>
  deliver('checkout.session.completed', { id: 'cs_1', customer: 'cus_1', subscription: 'sub_1', metadata: { user_id: ANN } })

beforeEach(async () => {
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', SIGNING_SECRET)
  vi.spyOn(stripe.subscriptions, 'retrieve').mockResolvedValue(subscription as never)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  db = await createDatabase()
})

it('asks Stripe to retry when a paid checkout could not be saved', async () => {
  await db.exec('ALTER TABLE subscriptions RENAME TO subscriptions_offline')
  expect((await checkoutCompleted()).status).toBe(500)

  await db.exec('ALTER TABLE subscriptions_offline RENAME TO subscriptions')
  expect((await checkoutCompleted()).status).toBe(200)
  expect((await db.query('SELECT user_id, status, stripe_subscription_id FROM subscriptions')).rows).toEqual([
    { user_id: ANN, status: 'active', stripe_subscription_id: 'sub_1' },
  ])
})

it('keeps one row per user when an event is delivered twice', async () => {
  await checkoutCompleted()
  await checkoutCompleted()
  expect((await db.query('SELECT count(*)::int AS rows FROM subscriptions')).rows).toEqual([{ rows: 1 }])
})

it('rejects a payload with a wrong signature', async () => {
  const response = await POST(new NextRequest('https://tipjars.test/api/stripe/webhook', {
    method: 'POST', body: '{}', headers: { 'stripe-signature': 't=1,v1=00' },
  }))
  expect(response.status).toBe(400)
})
