import type { PGlite } from '@electric-sql/pglite'
import { NextRequest } from 'next/server'
import Stripe from 'stripe'
import { beforeEach, expect, it, vi } from 'vitest'
import { ANN, createDatabase } from './helpers/db'
import { fakeSupabase } from './helpers/supabase'

const stripe = new Stripe('test-key')
let db: PGlite
let email: string

vi.mock('@/lib/stripe', () => ({ getStripe: async () => stripe, isTestMode: async () => true }))
vi.mock('@supabase/ssr', () => ({ createServerClient: () => ({
  ...fakeSupabase(db, { role: 'authenticated', userId: ANN }),
  auth: { getUser: async () => ({ data: { user: { id: ANN, email } } }) },
}) }))

const { POST } = await import('@/app/api/stripe/checkout/route')

const list = (data: unknown[]) =>
  Object.assign(Promise.resolve({ data, has_more: false }), { async *[Symbol.asyncIterator]() { yield* data } }) as never
const startCheckout = () => POST(new NextRequest('https://tipjars.test/api/stripe/checkout', { method: 'POST', body: '{}' }))

let create: ReturnType<typeof vi.spyOn>
let expire: ReturnType<typeof vi.spyOn>
let createCustomer: ReturnType<typeof vi.spyOn>

// The subscriptions Stripe holds in the current mode, by id
let atStripe: Record<string, { id: string; status: string; customer: string }>

beforeEach(async () => {
  vi.stubEnv('STRIPE_PRICE_ID', 'price_1')
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  atStripe = {}
  email = 'ann@example.test'
  vi.spyOn(stripe.customers, 'list').mockImplementation(() => list([]))
  vi.spyOn(stripe.subscriptions, 'list').mockImplementation(() => list([]))
  vi.spyOn(stripe.subscriptions, 'retrieve').mockImplementation((async (id: string) => {
    if (!atStripe[id]) throw new Stripe.errors.StripeInvalidRequestError({ code: 'resource_missing', message: `No such subscription: ${id}` } as never)
    return atStripe[id]
  }) as never)
  vi.spyOn(stripe.billingPortal.sessions, 'create').mockImplementation((async ({ customer }: { customer: string }) => ({ url: `https://billing.test/${customer}` })) as never)
  vi.spyOn(stripe.checkout.sessions, 'list').mockImplementation(() => list([]))
  expire = vi.spyOn(stripe.checkout.sessions, 'expire').mockResolvedValue({} as never)
  create = vi.spyOn(stripe.checkout.sessions, 'create').mockResolvedValue({ url: 'https://checkout.test/1' } as never)
  createCustomer = vi.spyOn(stripe.customers, 'create').mockResolvedValue({ id: 'cus_new' } as never)
  createCustomer.mockClear()
  create.mockClear()
  expire.mockClear()
  db = await createDatabase()
})

it('starts a checkout for a user without a subscription', async () => {
  const response = await startCheckout()

  expect(await response.json()).toEqual({ url: 'https://checkout.test/1' })
  expect(create).toHaveBeenCalledTimes(1)
})

it.each(['active', 'trialing', 'past_due'])('does not sell a second subscription to a user whose first one is %s', async (status) => {
  await db.query(`INSERT INTO subscriptions (user_id, status, stripe_customer_id, stripe_subscription_id) VALUES ($1, $2, 'cus_1', 'sub_1')`, [ANN, status])
  atStripe.sub_1 = { id: 'sub_1', status, customer: 'cus_1' }

  const response = await startCheckout()
  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({ url: 'https://billing.test/cus_1' })
  expect(create).not.toHaveBeenCalled()
})

it('does not sell a second subscription while the webhook for the first one is still missing', async () => {
  vi.spyOn(stripe.customers, 'list').mockImplementation(() => list([{ id: 'cus_1' }]))
  vi.spyOn(stripe.subscriptions, 'list').mockImplementation(() => list([{ id: 'sub_1', status: 'active', customer: 'cus_1', metadata: { user_id: ANN } }]))

  expect((await startCheckout()).status).toBe(409)
  expect(create).not.toHaveBeenCalled()
})

it('lets a user come back after a cancellation', async () => {
  await db.query(`INSERT INTO subscriptions (user_id, status, stripe_customer_id, stripe_subscription_id) VALUES ($1, 'canceled', 'cus_1', 'sub_1')`, [ANN])
  vi.spyOn(stripe.customers, 'list').mockImplementation(() => list([{ id: 'cus_1' }]))
  vi.spyOn(stripe.subscriptions, 'list').mockImplementation(() => list([{ id: 'sub_1', status: 'canceled', metadata: { user_id: ANN } }]))

  expect((await startCheckout()).status).toBe(200)
})

it('closes an earlier unpaid checkout of the same user so that only one can be paid', async () => {
  vi.spyOn(stripe.customers, 'list').mockImplementation(() => list([{ id: 'cus_family', metadata: {} }, { id: 'cus_ann', metadata: { user_id: ANN } }]))
  const listSessions = vi.spyOn(stripe.checkout.sessions, 'list').mockImplementation((params) => list(
    (params as Stripe.Checkout.SessionListParams).customer === 'cus_ann' ? [{ id: 'cs_mine', metadata: { user_id: ANN } }] : []))
  listSessions.mockClear()
  await startCheckout()

  expect(expire.mock.calls).toEqual([['cs_mine']])
  expect(createCustomer).not.toHaveBeenCalled()
  // Never reads the open checkouts of all users
  expect(listSessions.mock.calls.every(([params]) => (params as Stripe.Checkout.SessionListParams).customer)).toBe(true)
  expect(create.mock.calls[0][0]).toMatchObject({ customer: 'cus_ann' })
})

it('keeps the key for a new customer within the 255 characters that Stripe allows', async () => {
  email = `${'a'.repeat(64)}@${'b'.repeat(180)}.test`
  await startCheckout()

  expect((createCustomer.mock.calls[0][1] as Stripe.RequestOptions).idempotencyKey!.length).toBeLessThanOrEqual(255)
})

it('gives a new user one Stripe customer, also when two checkouts start at once', async () => {
  await Promise.all([startCheckout(), startCheckout()])

  expect(createCustomer.mock.calls[0][0]).toEqual({ email: 'ann@example.test', metadata: { user_id: ANN } })
  const keys = createCustomer.mock.calls.map((call: unknown[]) => (call[1] as Stripe.RequestOptions).idempotencyKey)
  expect(new Set(keys).size).toBe(1)
  expect(create.mock.calls[0][0]).toMatchObject({ customer: 'cus_new' })
})

it('sells a live subscription to a user whose stored one was bought in test mode', async () => {
  await db.query(`INSERT INTO subscriptions (user_id, status, stripe_customer_id, stripe_subscription_id) VALUES ($1, 'active', 'cus_test', 'sub_test_mode')`, [ANN])

  expect((await startCheckout()).status).toBe(200)
  expect(create).toHaveBeenCalledTimes(1)
})

it('still refuses when the billing page cannot be opened', async () => {
  atStripe.sub_1 = { id: 'sub_1', status: 'past_due', customer: 'cus_1' }
  await db.query(`INSERT INTO subscriptions (user_id, status, stripe_customer_id, stripe_subscription_id) VALUES ($1, 'past_due', 'cus_1', 'sub_1')`, [ANN])
  vi.spyOn(stripe.billingPortal.sessions, 'create').mockRejectedValue(new Error('portal is not configured'))

  const response = await startCheckout()
  expect(response.status).toBe(409)
  expect((await response.json()).error).toContain('already have AI Coach Pro')
  expect(create).not.toHaveBeenCalled()
})

const withOpenCheckout = (statusNow: string) => {
  vi.spyOn(stripe.customers, 'list').mockImplementation(() => list([{ id: 'cus_ann', metadata: { user_id: ANN } }]))
  vi.spyOn(stripe.checkout.sessions, 'list').mockImplementation(() => list([{ id: 'cs_mine' }]))
  vi.spyOn(stripe.checkout.sessions, 'retrieve').mockImplementation((async () => ({ id: 'cs_mine', status: statusNow })) as never)
  expire.mockRejectedValue(new Error('Only Checkout Sessions with a status in ["open"] can be expired.'))
}

it('starts a checkout when the earlier one has just expired', async () => {
  withOpenCheckout('expired')

  expect((await startCheckout()).status).toBe(200)
})

it('does not sell a second subscription when the earlier checkout is paid at this moment', async () => {
  withOpenCheckout('complete')
  vi.spyOn(stripe.subscriptions, 'list').mockImplementation(() => list(
    expire.mock.calls.length ? [{ id: 'sub_1', status: 'active', customer: 'cus_ann', metadata: { user_id: ANN } }] : []))

  expect((await startCheckout()).status).toBe(409)
  expect(create).not.toHaveBeenCalled()
})

it('does not start a second checkout while the earlier one cannot be closed', async () => {
  withOpenCheckout('open')

  expect((await startCheckout()).status).toBe(500)
  expect(create).not.toHaveBeenCalled()
})
