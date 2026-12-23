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

// Like Stripe: awaiting gives the first page, iterating gives everything
const list = (data: unknown[]) =>
  Object.assign(Promise.resolve({ data: data.slice(0, 100), has_more: data.length > 100 }), { async *[Symbol.asyncIterator]() { yield* data } }) as never
const startCheckout = () => POST(new NextRequest('https://tipjars.test/api/stripe/checkout', { method: 'POST', body: '{}' }))

let create: ReturnType<typeof vi.spyOn>
let expire: ReturnType<typeof vi.spyOn>
let createCustomer: ReturnType<typeof vi.spyOn>

// The subscriptions Stripe holds in the current mode, by id
let atStripe: Record<string, { id: string; status: string; customer: string; trial_start?: number }>

// The checkouts Stripe holds, oldest first
type Session = { id: string; status: 'open' | 'expired' | 'complete'; customer: string; created: number; url: string; metadata: Stripe.Metadata }
let sessions: Session[]
const openSessions = () => sessions.filter((session) => session.status === 'open').map((session) => session.id)
const addSession = (id: string, customer: string, created = 1_790_000_000, metadata: Stripe.Metadata = {}) => {
  sessions.push({ id, status: 'open', customer, created, url: `https://checkout.test/${id}`, metadata })
  return sessions[sessions.length - 1]
}
const annAtStripe = () => vi.spyOn(stripe.customers, 'list').mockImplementation(() => list([{ id: 'cus_family', metadata: {} }, { id: 'cus_ann', metadata: { user_id: ANN } }]))
const paid = (id: string) => {
  sessions.find((session) => session.id === id)!.status = 'complete'
  vi.spyOn(stripe.subscriptions, 'list').mockImplementation(() => list([{ id: 'sub_1', status: 'active', customer: 'cus_ann', metadata: { user_id: ANN } }]))
}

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
  sessions = []
  vi.spyOn(stripe.checkout.sessions, 'list').mockImplementation(((params: Stripe.Checkout.SessionListParams) => {
    if (!params.customer) throw new Error('This would read the checkouts of all users')
    return list(sessions.filter((session) => session.status === params.status && session.customer === params.customer).map((session) => ({ ...session })))
  }) as never)
  vi.spyOn(stripe.checkout.sessions, 'retrieve').mockImplementation((async (id: string) => sessions.find((session) => session.id === id)) as never)
  expire = vi.spyOn(stripe.checkout.sessions, 'expire').mockImplementation((async (id: string) => {
    const session = sessions.find((candidate) => candidate.id === id)!
    if (session.status !== 'open') throw new Error('Only Checkout Sessions with a status in ["open"] can be expired.')
    session.status = 'expired'
  }) as never)
  create = vi.spyOn(stripe.checkout.sessions, 'create').mockImplementation((async ({ customer, metadata }: { customer: string; metadata: Stripe.Metadata }) =>
    addSession(`cs_${sessions.length + 1}`, customer, 1_800_000_000, metadata)) as never)
  createCustomer = vi.spyOn(stripe.customers, 'create').mockResolvedValue({ id: 'cus_new' } as never)
  createCustomer.mockClear()
  create.mockClear()
  expire.mockClear()
  db = await createDatabase()
})

it('starts a checkout for a user without a subscription', async () => {
  const response = await startCheckout()

  expect(await response.json()).toEqual({ url: 'https://checkout.test/cs_1' })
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

const trialDays = () => (create.mock.calls[0][0] as Stripe.Checkout.SessionCreateParams).subscription_data?.trial_period_days

it('gives a trial to a user who has not had one', async () => {
  annAtStripe()
  vi.spyOn(stripe.subscriptions, 'list').mockImplementation(() => list([
    { id: 'sub_promo', status: 'canceled', trial_start: null, metadata: { user_id: ANN } },
    { id: 'sub_family', status: 'canceled', trial_start: 1_780_000_000, metadata: { user_id: 'someone-else' } },
  ]))

  expect((await startCheckout()).status).toBe(200)
  expect(trialDays()).toBe(7)
})

it('gives one trial per user', async () => {
  annAtStripe()
  vi.spyOn(stripe.subscriptions, 'list').mockImplementation(() => list([{ id: 'sub_1', status: 'canceled', trial_start: 1_780_000_000, metadata: { user_id: ANN } }]))

  expect((await startCheckout()).status).toBe(200)
  expect(trialDays()).toBeUndefined()
})

it('remembers the trial after the user changed the email address', async () => {
  await db.query(`INSERT INTO subscriptions (user_id, status, stripe_customer_id, stripe_subscription_id) VALUES ($1, 'canceled', 'cus_1', 'sub_1')`, [ANN])
  atStripe.sub_1 = { id: 'sub_1', status: 'canceled', customer: 'cus_1', trial_start: 1_780_000_000 }

  expect((await startCheckout()).status).toBe(200)
  expect(trialDays()).toBeUndefined()
})

it('closes an earlier unpaid checkout of the same user so that only one can be paid', async () => {
  annAtStripe()
  addSession('cs_mine', 'cus_ann')
  addSession('cs_someone_else', 'cus_other')
  const response = await startCheckout()

  expect(await response.json()).toEqual({ url: 'https://checkout.test/cs_3' })
  expect(openSessions()).toEqual(['cs_someone_else', 'cs_3'])
  expect(createCustomer).not.toHaveBeenCalled()
})

it('leaves one checkout that can be paid when two start at the same moment', async () => {
  const urls = await Promise.all([startCheckout(), startCheckout()].map(async (response) => (await (await response).json()).url))

  const open = openSessions()
  expect(open).toHaveLength(1)
  expect(urls).toContain(`https://checkout.test/${open[0]}`)
})

it('does not sell a second subscription when an earlier checkout is paid while the new one is made', async () => {
  annAtStripe()
  addSession('cs_mine', 'cus_ann')
  const makeSession = create.getMockImplementation()!
  create.mockImplementation(async (params: unknown) => {
    paid('cs_mine')
    return makeSession(params)
  })

  const response = await startCheckout()
  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({ url: 'https://billing.test/cus_ann' })
  expect(openSessions()).toEqual([])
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

it('starts a checkout when the earlier one expires at this moment', async () => {
  annAtStripe()
  addSession('cs_mine', 'cus_ann')
  expire.mockImplementationOnce((async () => {
    sessions[0].status = 'expired'
    throw new Error('Only Checkout Sessions with a status in ["open"] can be expired.')
  }) as never)

  expect((await startCheckout()).status).toBe(200)
  expect(openSessions()).toEqual(['cs_2'])
})

it('does not sell a second subscription when the earlier checkout is paid just before it is closed', async () => {
  annAtStripe()
  addSession('cs_mine', 'cus_ann')
  expire.mockImplementationOnce((async () => {
    paid('cs_mine')
    throw new Error('Only Checkout Sessions with a status in ["open"] can be expired.')
  }) as never)

  expect((await startCheckout()).status).toBe(409)
  expect(openSessions()).toEqual([])
})

it('does not hand out a second checkout while the earlier one cannot be closed', async () => {
  annAtStripe()
  addSession('cs_mine', 'cus_ann')
  expire.mockRejectedValue(new Error('Stripe is not available'))

  expect((await startCheckout()).status).toBe(500)
})

it('keeps the later of two checkouts from the same second', async () => {
  annAtStripe()
  await startCheckout()
  sessions[0].id = 'cs_9'
  await new Promise((resolve) => setTimeout(resolve, 5))

  expect(await (await startCheckout()).json()).toEqual({ url: 'https://checkout.test/cs_2' })
  expect(openSessions()).toEqual(['cs_2'])
})

it('closes earlier checkouts beyond the first page of results', async () => {
  annAtStripe()
  for (let index = 0; index < 120; index++) addSession(`cs_old_${index}`, 'cus_ann')

  expect((await startCheckout()).status).toBe(200)
  expect(openSessions()).toEqual(['cs_121'])
})
