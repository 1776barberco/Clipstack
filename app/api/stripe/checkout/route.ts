import { createHash } from 'node:crypto'
import { NextResponse, type NextRequest } from 'next/server'
import { createServerClient } from '@supabase/ssr'
import type Stripe from 'stripe'
import { getStripe, isTestMode } from '@/lib/stripe'

export const dynamic = 'force-dynamic'

const PRICE_LOOKUP_KEY = 'ai_coach_pro_monthly'

async function getOrCreatePrice(): Promise<string> {
  if (process.env.STRIPE_PRICE_ID) {
    console.log('[Checkout] Using STRIPE_PRICE_ID from env:', process.env.STRIPE_PRICE_ID)
    return process.env.STRIPE_PRICE_ID
  }

  const stripe = await getStripe()
  if (!stripe) throw new Error('Stripe not initialized')

  // Check if price already exists
  const prices = await stripe.prices.list({ lookup_keys: [PRICE_LOOKUP_KEY], limit: 1 })
  if (prices.data.length > 0) return prices.data[0].id

  // Create product and price
  const product = await stripe.products.create({
    name: 'AI Coach Pro',
    description: 'Personal AI financial coach for barbers, stylists, and independent contractors',
    metadata: { app: 'tipjars' },
  })

  const price = await stripe.prices.create({
    product: product.id,
    unit_amount: 999, // $9.99
    currency: 'usd',
    recurring: { interval: 'month' },
    lookup_key: PRICE_LOOKUP_KEY,
    metadata: { app: 'tipjars' },
  })

  return price.id
}

// A subscription in one of these states is still being billed, or will be once the card works again.
const BILLED_STATUSES = ['active', 'trialing', 'past_due', 'unpaid']

// Stripe is asked, not the database: the database only knows about a new subscription after its
// webhook has arrived, and it can still hold one that was bought in test mode.
async function findBilledSubscription(stripe: Stripe, userId: string, email?: string, storedId?: string | null) {
  if (storedId) {
    const stored = await stripe.subscriptions.retrieve(storedId).catch((error: Stripe.errors.StripeError) => {
      if (error.code === 'resource_missing') return null
      throw error
    })
    if (stored && BILLED_STATUSES.includes(stored.status)) return stored
  }
  if (!email) return null

  const customers = await stripe.customers.list({ email, limit: 100 })
  for (const customer of customers.data) {
    const subscriptions = await stripe.subscriptions.list({ customer: customer.id, status: 'all', limit: 100 })
    const billed = subscriptions.data.find((sub) => sub.metadata?.user_id === userId && BILLED_STATUSES.includes(sub.status))
    if (billed) return billed
  }
  return null
}

async function openBillingPage(stripe: Stripe, subscription: Stripe.Subscription, returnUrl: string) {
  try {
    const customer = typeof subscription.customer === 'string' ? subscription.customer : subscription.customer.id
    return (await stripe.billingPortal.sessions.create({ customer, return_url: returnUrl })).url
  } catch (error) {
    console.error('[Checkout] Could not open the billing page:', error)
    return undefined
  }
}

// Checkout runs on the user's own Stripe customer, so that Stripe can list the open checkouts of
// this user alone.
async function findCustomer(stripe: Stripe, userId: string, email?: string) {
  if (!email) return undefined
  const customers = await stripe.customers.list({ email, limit: 100 })
  return customers.data.find((customer) => customer.metadata?.user_id === userId)?.id
}

// The key makes two checkouts that start together share one new customer.
async function createCustomer(stripe: Stripe, userId: string, email?: string) {
  const key = createHash('sha256').update(`${userId} ${email ?? ''}`).digest('hex')
  const customer = await stripe.customers.create({ email, metadata: { user_id: userId } }, { idempotencyKey: `customer-${key}` })
  return customer.id
}

async function closeCheckout(stripe: Stripe, sessionId: string) {
  try {
    await stripe.checkout.sessions.expire(sessionId)
  } catch (error) {
    // It can have expired or been paid since it was listed
    if ((await stripe.checkout.sessions.retrieve(sessionId)).status === 'open') throw error
  }
}

// Every open checkout page can be paid, so only the newest one stays open. This runs after a new one
// is made: of two that start together, the later one always sees both, and both pick the same one.
async function keepNewestCheckout(stripe: Stripe, customer: string) {
  const open: Stripe.Checkout.Session[] = []
  for await (const session of stripe.checkout.sessions.list({ customer, status: 'open', limit: 100 })) open.push(session)

  // `created` only has seconds
  const startedAt = (session: Stripe.Checkout.Session) => Number(session.metadata?.started_at ?? 0)
  const [newest, ...others] = open.sort((a, b) =>
    b.created - a.created || startedAt(b) - startedAt(a) || (a.id < b.id ? 1 : -1))
  for (const session of others) await closeCheckout(stripe, session.id)
  return newest?.url
}

async function answerAlreadyBilled(stripe: Stripe, billed: Stripe.Subscription, origin: string) {
  // The page follows the url, so the user lands where the card and the subscription can be changed.
  return NextResponse.json(
    {
      error: 'You already have AI Coach Pro, but the billing page could not be opened. Please try again.',
      url: await openBillingPage(stripe, billed, `${origin}/coach`),
    },
    { status: 409 }
  )
}

export async function POST(request: NextRequest) {
  let mode = 'UNKNOWN'
  try {
    const stripe = await getStripe()
    if (!stripe) {
      return NextResponse.json({ error: 'Stripe not configured' }, { status: 503 })
    }
    mode = await isTestMode() ? 'TEST' : 'LIVE'

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!
    const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!

    const supabase = createServerClient(supabaseUrl, supabaseAnonKey, {
      cookies: {
        get(name: string) { return request.cookies.get(name)?.value },
        set() {},
        remove() {},
      },
    })

    const { data: { user } } = await supabase.auth.getUser()
    if (!user) {
      return NextResponse.json({ error: 'Not authenticated' }, { status: 401 })
    }

    const { data: existing, error: existingError } = await supabase
      .from('subscriptions')
      .select('stripe_subscription_id')
      .eq('user_id', user.id)
      .maybeSingle()
    if (existingError) throw new Error(existingError.message)

    const origin = request.nextUrl.origin
    const billed = await findBilledSubscription(stripe, user.id, user.email, existing?.stripe_subscription_id)
    if (billed) return await answerAlreadyBilled(stripe, billed, origin)

    const body = await request.json().catch(() => ({})) as { promoCode?: string }
    const promoCode = body.promoCode?.trim() || ''

    let promotionCodeId: string | undefined
    if (promoCode) {
      const promotionCodes = await stripe.promotionCodes.list({
        code: promoCode,
        active: true,
        limit: 1,
      })

      const promo = promotionCodes.data[0]
      if (!promo) {
        return NextResponse.json({ error: 'Invalid or inactive promo code' }, { status: 400 })
      }

      if (promo.max_redemptions && (promo.times_redeemed ?? 0) >= promo.max_redemptions) {
        return NextResponse.json({ error: 'That promo code has reached its redemption limit' }, { status: 400 })
      }

      promotionCodeId = promo.id
    }

    const priceId = await getOrCreatePrice()
    const customer = await findCustomer(stripe, user.id, user.email) ?? await createCustomer(stripe, user.id, user.email)


    const session = await stripe.checkout.sessions.create({
      customer,
      mode: 'subscription',
      payment_method_types: ['card'],
      line_items: [{ price: priceId, quantity: 1 }],
      subscription_data: {
        ...(promotionCodeId ? {} : { trial_period_days: 7 }),
        metadata: { user_id: user.id },
      },
      metadata: {
        user_id: user.id,
        started_at: String(Date.now()),
        ...(promoCode ? { promo_code: promoCode } : {}),
      },
      success_url: `${origin}/coach?success=true`,
      cancel_url: `${origin}/coach`,
      allow_promotion_codes: !promotionCodeId,
      ...(promotionCodeId ? { discounts: [{ promotion_code: promotionCodeId }] } : {}),
    })

    const url = await keepNewestCheckout(stripe, customer)

    // An earlier checkout can have been paid since the first check
    const billedMeanwhile = await findBilledSubscription(stripe, user.id, user.email)
    if (billedMeanwhile) {
      await closeCheckout(stripe, session.id)
      return await answerAlreadyBilled(stripe, billedMeanwhile, origin)
    }

    if (!url) throw new Error('The checkout was closed by another one')
    return NextResponse.json({ url })
  } catch (error: unknown) {
    const errMsg = error instanceof Error ? error.message : String(error)
    console.error('[Checkout] ERROR — mode:', mode, '| priceIdEnv:', process.env.STRIPE_PRICE_ID || 'NOT SET', '| error:', errMsg)
    return NextResponse.json(
      { error: `Failed to create checkout session: ${errMsg}` },
      { status: 500 }
    )
  }
}
