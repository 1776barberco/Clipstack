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

const subscription = (id: string, status: string, created = 1_780_000_000) => ({
  id, object: 'subscription', status, created, customer: `cus_of_${id}`, metadata: { user_id: ANN },
  trial_end: null, cancel_at_period_end: false,
  items: { data: [{ current_period_start: 1_790_000_000, current_period_end: 1_792_000_000 }] },
})

// What Stripe itself currently holds. An event can describe an older state than this.
let atStripe: Record<string, ReturnType<typeof subscription>>

async function deliver(type: string, object: unknown) {
  const payload = JSON.stringify({ id: 'evt_1', object: 'event', type, data: { object } })
  const response = await POST(new NextRequest('https://tipjars.test/api/stripe/webhook', {
    method: 'POST',
    body: payload,
    headers: { 'stripe-signature': stripe.webhooks.generateTestHeaderString({ payload, secret: SIGNING_SECRET }) },
  }))
  expect(response.status).toBe(200)
}

const checkoutCompleted = (id: string) =>
  deliver('checkout.session.completed', { id: 'cs_1', customer: `cus_of_${id}`, subscription: id, metadata: { user_id: ANN } })

const stored = async () =>
  (await db.query('SELECT status, stripe_subscription_id, stripe_customer_id FROM subscriptions WHERE user_id = $1', [ANN])).rows[0]

beforeEach(async () => {
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', SIGNING_SECRET)
  vi.spyOn(stripe.subscriptions, 'retrieve').mockImplementation((async (id: string) => {
    if (!atStripe[id]) throw new Stripe.errors.StripeInvalidRequestError({ code: 'resource_missing', message: `No such subscription: ${id}` } as never)
    return atStripe[id]
  }) as never)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  db = await createDatabase()
})

it('keeps the new subscription when the old one ends', async () => {
  atStripe = { sub_old: subscription('sub_old', 'canceled'), sub_new: subscription('sub_new', 'active') }
  await checkoutCompleted('sub_new')
  await deliver('customer.subscription.deleted', atStripe.sub_old)

  expect(await stored()).toEqual({ status: 'active', stripe_subscription_id: 'sub_new', stripe_customer_id: 'cus_of_sub_new' })
})

it('does not reopen access when an older event arrives after the cancellation', async () => {
  atStripe = { sub_1: subscription('sub_1', 'canceled') }
  await deliver('customer.subscription.deleted', atStripe.sub_1)
  await deliver('customer.subscription.updated', subscription('sub_1', 'active'))

  expect(await stored()).toMatchObject({ status: 'canceled' })
})

it('does not reopen access when a checkout event is replayed after the cancellation', async () => {
  atStripe = { sub_1: subscription('sub_1', 'canceled') }
  await checkoutCompleted('sub_1')

  expect(await stored()).toMatchObject({ status: 'canceled' })
})

it('keeps the trial when its $0 invoice is paid', async () => {
  atStripe = { sub_1: subscription('sub_1', 'trialing') }
  await deliver('invoice.paid', { id: 'in_1', parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_1' } } })

  expect(await stored()).toMatchObject({ status: 'trialing', stripe_subscription_id: 'sub_1' })
})

it('records a failed renewal', async () => {
  atStripe = { sub_1: subscription('sub_1', 'active') }
  await checkoutCompleted('sub_1')
  atStripe.sub_1 = subscription('sub_1', 'past_due')
  await deliver('invoice.payment_failed', { id: 'in_1', subscription: 'sub_1' })

  expect(await stored()).toMatchObject({ status: 'past_due' })
})

it('moves to a second subscription once that one is active', async () => {
  atStripe = { sub_old: subscription('sub_old', 'canceled'), sub_new: subscription('sub_new', 'active') }
  await checkoutCompleted('sub_old')
  await deliver('customer.subscription.updated', atStripe.sub_new)

  expect(await stored()).toMatchObject({ status: 'active', stripe_subscription_id: 'sub_new' })
})

it('keeps the newer of two active subscriptions when an event for the older one arrives late', async () => {
  atStripe = { sub_old: subscription('sub_old', 'active', 1_780_000_000), sub_new: subscription('sub_new', 'active', 1_790_000_000) }
  await checkoutCompleted('sub_old')
  await checkoutCompleted('sub_new')
  await deliver('invoice.paid', { id: 'in_1', subscription: 'sub_old' })

  expect(await stored()).toMatchObject({ stripe_subscription_id: 'sub_new', stripe_customer_id: 'cus_of_sub_new' })
})

it('records a newer subscription with a failed payment over a canceled one', async () => {
  atStripe = { sub_old: subscription('sub_old', 'canceled', 1_780_000_000), sub_new: subscription('sub_new', 'past_due', 1_790_000_000) }
  await checkoutCompleted('sub_old')
  await checkoutCompleted('sub_new')

  expect(await stored()).toEqual({ status: 'past_due', stripe_subscription_id: 'sub_new', stripe_customer_id: 'cus_of_sub_new' })
})

it('keeps an active subscription when a newer one fails', async () => {
  atStripe = { sub_old: subscription('sub_old', 'active', 1_780_000_000), sub_new: subscription('sub_new', 'past_due', 1_790_000_000) }
  await checkoutCompleted('sub_old')
  await checkoutCompleted('sub_new')

  expect(await stored()).toMatchObject({ status: 'active', stripe_subscription_id: 'sub_old' })
})

it('replaces a stored subscription that Stripe does not know', async () => {
  await db.query(`INSERT INTO subscriptions (user_id, status, stripe_customer_id, stripe_subscription_id, updated_at) VALUES ($1, 'active', 'cus_test', 'sub_test_mode', '2026-12-01')`, [ANN])
  atStripe = { sub_1: subscription('sub_1', 'past_due') }
  await checkoutCompleted('sub_1')

  expect(await stored()).toMatchObject({ status: 'past_due', stripe_subscription_id: 'sub_1' })
})

it('keeps a new subscription that is saved while an event for an older one is being handled', async () => {
  atStripe = {
    sub_oldest: subscription('sub_oldest', 'canceled', 1_770_000_000),
    sub_old: subscription('sub_old', 'canceled', 1_780_000_000),
    sub_new: subscription('sub_new', 'active', 1_790_000_000),
  }
  await checkoutCompleted('sub_oldest')

  const retrieve = vi.mocked(stripe.subscriptions.retrieve)
  const answer = retrieve.getMockImplementation()!
  let overlapped = false
  retrieve.mockImplementation((async (id: string) => {
    if (id === 'sub_oldest' && !overlapped) {
      overlapped = true
      await checkoutCompleted('sub_new')
    }
    return answer(id)
  }) as never)
  await deliver('invoice.paid', { id: 'in_1', subscription: 'sub_old' })

  expect(overlapped).toBe(true)
  expect(await stored()).toMatchObject({ status: 'active', stripe_subscription_id: 'sub_new' })
})

it('saves the first subscription when two events for it overlap', async () => {
  atStripe = { sub_1: subscription('sub_1', 'active') }
  await Promise.all([checkoutCompleted('sub_1'), deliver('invoice.paid', { id: 'in_1', subscription: 'sub_1' })])

  expect(await stored()).toMatchObject({ status: 'active', stripe_subscription_id: 'sub_1' })
})

it.each([['sub_a', 'sub_b'], ['sub_b', 'sub_a']])('picks the same one of two subscriptions from the same second: %s, then %s', async (first, second) => {
  atStripe = { sub_a: subscription('sub_a', 'active'), sub_b: subscription('sub_b', 'active') }
  await checkoutCompleted(first)
  await checkoutCompleted(second)

  expect(await stored()).toMatchObject({ stripe_subscription_id: 'sub_b' })
})

it('uses the older active subscription when the newer one is canceled while its event is being handled', async () => {
  atStripe = { sub_old: subscription('sub_old', 'active', 1_780_000_000), sub_new: subscription('sub_new', 'active', 1_790_000_000) }
  await checkoutCompleted('sub_new')

  const retrieve = vi.mocked(stripe.subscriptions.retrieve)
  const answer = retrieve.getMockImplementation()!
  let overlapped = false
  retrieve.mockImplementation((async (id: string) => {
    const before = await answer(id)
    if (id === 'sub_new' && !overlapped) {
      overlapped = true
      atStripe.sub_new = subscription('sub_new', 'canceled', 1_790_000_000)
      await deliver('customer.subscription.deleted', atStripe.sub_new)
    }
    return before
  }) as never)
  await deliver('invoice.paid', { id: 'in_1', subscription: 'sub_old' })

  expect(overlapped).toBe(true)
  expect(await stored()).toMatchObject({ status: 'active', stripe_subscription_id: 'sub_old' })
})
