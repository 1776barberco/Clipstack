import type { PGlite } from '@electric-sql/pglite'
import { NextRequest } from 'next/server'
import Stripe from 'stripe'
import { beforeEach, expect, it, vi } from 'vitest'
import { ANN, createDatabase } from './helpers/db'
import { fakeSupabase } from './helpers/supabase'

const stripe = new Stripe('test-key')
let db: PGlite

vi.mock('@/lib/stripe', () => ({ getStripe: async () => stripe, isTestMode: async () => true }))
vi.mock('@supabase/ssr', () => ({ createServerClient: () => fakeSupabase(db, { role: 'authenticated', userId: ANN }) }))

const { POST } = await import('@/app/api/stripe/checkout/route')

const list = (data: unknown[]) => Promise.resolve({ data, has_more: false }) as never
const startCheckout = () => POST(new NextRequest('https://tipjars.test/api/stripe/checkout', { method: 'POST', body: '{}' }))

let create: ReturnType<typeof vi.spyOn>
let expire: ReturnType<typeof vi.spyOn>

beforeEach(async () => {
  vi.stubEnv('STRIPE_PRICE_ID', 'price_1')
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(stripe.customers, 'list').mockImplementation(() => list([]))
  vi.spyOn(stripe.subscriptions, 'list').mockImplementation(() => list([]))
  vi.spyOn(stripe.checkout.sessions, 'list').mockImplementation(() => list([]))
  expire = vi.spyOn(stripe.checkout.sessions, 'expire').mockResolvedValue({} as never)
  create = vi.spyOn(stripe.checkout.sessions, 'create').mockResolvedValue({ url: 'https://checkout.test/1' } as never)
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

  expect((await startCheckout()).status).toBe(409)
  expect(create).not.toHaveBeenCalled()
})

it('does not sell a second subscription while the webhook for the first one is still missing', async () => {
  vi.spyOn(stripe.customers, 'list').mockImplementation(() => list([{ id: 'cus_1' }]))
  vi.spyOn(stripe.subscriptions, 'list').mockImplementation(() => list([{ id: 'sub_1', status: 'active', metadata: { user_id: ANN } }]))

  expect((await startCheckout()).status).toBe(409)
  expect(create).not.toHaveBeenCalled()
})

it('lets a user come back after a cancellation', async () => {
  await db.query(`INSERT INTO subscriptions (user_id, status, stripe_customer_id, stripe_subscription_id) VALUES ($1, 'canceled', 'cus_1', 'sub_1')`, [ANN])
  vi.spyOn(stripe.customers, 'list').mockImplementation(() => list([{ id: 'cus_1' }]))
  vi.spyOn(stripe.subscriptions, 'list').mockImplementation(() => list([{ id: 'sub_1', status: 'canceled', metadata: { user_id: ANN } }]))

  expect((await startCheckout()).status).toBe(200)
})

it('closes an earlier unpaid checkout so that only one can be paid', async () => {
  vi.spyOn(stripe.checkout.sessions, 'list').mockImplementation(() => list([
    { id: 'cs_mine', metadata: { user_id: ANN } },
    { id: 'cs_other_app', metadata: {} },
  ]))
  await startCheckout()

  expect(expire.mock.calls).toEqual([['cs_mine']])
})
