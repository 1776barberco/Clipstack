import { NextResponse, type NextRequest } from 'next/server'
import { getStripe } from '@/lib/stripe'
import { createClient } from '@supabase/supabase-js'
import Stripe from 'stripe'

export const dynamic = 'force-dynamic'

type SubscriptionWithPeriods = Stripe.Subscription & {
  current_period_start?: number
  current_period_end?: number
  items?: {
    data?: Array<{
      current_period_start?: number
      current_period_end?: number
    }>
  }
}

// Older API versions put the subscription on the invoice itself
type InvoiceWithSubscription = Stripe.Invoice & {
  subscription?: string | Stripe.Subscription | null
}

function getSubscriptionPeriod(subscription: SubscriptionWithPeriods) {
  return {
    periodStart: subscription.current_period_start ?? subscription.items?.data?.[0]?.current_period_start,
    periodEnd: subscription.current_period_end ?? subscription.items?.data?.[0]?.current_period_end,
  }
}

function getSubscriptionId(invoice: InvoiceWithSubscription) {
  const subscription = invoice.parent?.subscription_details?.subscription ?? invoice.subscription
  return typeof subscription === 'string' ? subscription : subscription?.id
}

// Use service_role to bypass RLS — only webhooks can write to subscriptions
function getAdminSupabase() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY!
  return createClient(url, serviceKey)
}

type StoredSubscription = { stripe_subscription_id: string | null; updated_at: string }

const UNIQUE_VIOLATION = '23505'

// Two events can be handled at the same time. This saves nothing and answers false when the row
// is no longer the one that was seen.
async function saveSubscription(
  userId: string,
  seen: StoredSubscription | null,
  data: {
    stripe_customer_id?: string
    stripe_subscription_id?: string
    status: string
    current_period_start?: string
    current_period_end?: string
    trial_end?: string | null
    cancel_at_period_end?: boolean
  }
) {
  const table = getAdminSupabase().from('subscriptions')
  const values = { ...data, updated_at: new Date().toISOString() }
  const { data: saved, error } = seen
    ? await table.update(values).eq('user_id', userId).eq('updated_at', seen.updated_at).select('id')
    : await table.insert({ user_id: userId, ...values }).select('id')

  if (!seen && error?.code === UNIQUE_VIOLATION) return false

  // supabase-js reports a failure instead of throwing. Without this the webhook answers 200
  // and Stripe never sends the event again.
  if (error) throw new Error(`Could not save the subscription: ${error.message}`)
  return saved.length > 0
}

function toStoredStatus(status: Stripe.Subscription.Status) {
  switch (status) {
    case 'active':
    case 'trialing':
    case 'past_due':
      return status
    case 'canceled':
    case 'unpaid':
      return 'canceled'
    default:
      return 'inactive'
  }
}

async function getStoredSubscription(userId: string) {
  const { data, error } = await getAdminSupabase()
    .from('subscriptions')
    .select('stripe_subscription_id, updated_at')
    .eq('user_id', userId)
    .maybeSingle<StoredSubscription>()

  if (error) throw new Error(`Could not read the subscription: ${error.message}`)
  return data
}

async function isStillStored(userId: string, seen: StoredSubscription) {
  const { data, error } = await getAdminSupabase()
    .from('subscriptions')
    .select('id')
    .eq('user_id', userId)
    .eq('updated_at', seen.updated_at)

  if (error) throw new Error(`Could not read the subscription: ${error.message}`)
  return data.length > 0
}

async function retrieveIfKnown(stripe: Stripe, subscriptionId: string) {
  try {
    return await stripe.subscriptions.retrieve(subscriptionId)
  } catch (error) {
    // For example a test mode subscription after the switch to live mode
    if ((error as Stripe.errors.StripeError).code === 'resource_missing') return null
    throw error
  }
}

const PRECEDENCE = { active: 2, trialing: 2, past_due: 1, canceled: 0, inactive: 0 }

// There is one row per user. When a user has had several subscriptions, the row follows the one that
// gives access, then the one that can still be paid, then the newest, whatever order the events come in.
async function replacesStoredSubscription(stripe: Stripe, storedId: string | null, sub: Stripe.Subscription) {
  if (!storedId || storedId === sub.id) return true

  const stored = await retrieveIfKnown(stripe, storedId)
  if (!stored) return true

  const difference = PRECEDENCE[toStoredStatus(sub.status)] - PRECEDENCE[toStoredStatus(stored.status)]
  if (difference !== 0) return difference > 0
  return sub.created === stored.created ? sub.id > stored.id : sub.created > stored.created
}

// Stripe does not deliver events in order and can deliver them again days later, so an event
// only says which subscription changed. What gets saved is what Stripe holds right now.
async function syncSubscription(stripe: Stripe, subscriptionId: string, checkoutUserId?: string) {
  const { metadata } = await stripe.subscriptions.retrieve(subscriptionId)
  const userId = metadata?.user_id ?? checkoutUserId
  if (!userId) return

  for (let attempt = 0; attempt < 3; attempt++) {
    // The row is read before Stripe is asked, so that an older answer can never replace a newer one.
    const stored = await getStoredSubscription(userId)
    const sub = await stripe.subscriptions.retrieve(subscriptionId) as SubscriptionWithPeriods
    if (stored && !await replacesStoredSubscription(stripe, stored.stripe_subscription_id, sub)) {
      if (await isStillStored(userId, stored)) return
      continue
    }

    const { periodStart, periodEnd } = getSubscriptionPeriod(sub)
    const saved = await saveSubscription(userId, stored, {
      stripe_customer_id: typeof sub.customer === 'string' ? sub.customer : sub.customer.id,
      stripe_subscription_id: sub.id,
      status: toStoredStatus(sub.status),
      current_period_start: periodStart ? new Date(periodStart * 1000).toISOString() : new Date().toISOString(),
      current_period_end: periodEnd ? new Date(periodEnd * 1000).toISOString() : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      trial_end: sub.trial_end ? new Date(sub.trial_end * 1000).toISOString() : null,
      cancel_at_period_end: sub.cancel_at_period_end ?? false,
    })
    if (saved) return
  }

  // Answers 500, so Stripe sends the event again later
  throw new Error('The subscription kept changing while it was being saved')
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.text()
    const stripe = await getStripe()
    if (!stripe) {
      return NextResponse.json({ error: 'Stripe not configured' }, { status: 503 })
    }

    const sig = request.headers.get('stripe-signature')

    if (!sig) {
      return NextResponse.json({ error: 'Missing signature' }, { status: 400 })
    }

    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET
    if (!webhookSecret) {
      console.error('STRIPE_WEBHOOK_SECRET not set')
      return NextResponse.json({ error: 'Webhook not configured' }, { status: 503 })
    }

    let event: Stripe.Event
    try {
      event = stripe.webhooks.constructEvent(body, sig, webhookSecret)
    } catch (err) {
      console.error('Webhook signature verification failed:', err)
      return NextResponse.json({ error: 'Invalid signature' }, { status: 400 })
    }

    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session
        const subscriptionId = typeof session.subscription === 'string' ? session.subscription : session.subscription?.id
        if (subscriptionId) await syncSubscription(stripe, subscriptionId, session.metadata?.user_id)
        break
      }

      case 'invoice.paid':
      case 'invoice.payment_failed': {
        const subscriptionId = getSubscriptionId(event.data.object as InvoiceWithSubscription)
        if (subscriptionId) await syncSubscription(stripe, subscriptionId)
        break
      }

      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        await syncSubscription(stripe, (event.data.object as Stripe.Subscription).id)
        break
      }
    }

    return NextResponse.json({ received: true })
  } catch (error: unknown) {
    const errMsg = error instanceof Error ? error.message : String(error)
    console.error('[Webhook] Handler error:', errMsg)
    return NextResponse.json({ error: `Webhook handler failed: ${errMsg}` }, { status: 500 })
  }
}
