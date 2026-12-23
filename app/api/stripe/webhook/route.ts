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

async function upsertSubscription(
  userId: string,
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
  const supabase = getAdminSupabase()

  // Check if subscription exists
  const { data: existing } = await supabase
    .from('subscriptions')
    .select('id')
    .eq('user_id', userId)
    .maybeSingle()

  if (existing) {
    await supabase
      .from('subscriptions')
      .update({ ...data, updated_at: new Date().toISOString() })
      .eq('user_id', userId)
  } else {
    await supabase
      .from('subscriptions')
      .insert({ user_id: userId, ...data })
  }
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

async function getStoredSubscriptionId(userId: string) {
  const { data, error } = await getAdminSupabase()
    .from('subscriptions')
    .select('stripe_subscription_id')
    .eq('user_id', userId)
    .maybeSingle()

  if (error) throw new Error(`Could not read the subscription: ${error.message}`)
  return data?.stripe_subscription_id as string | null | undefined
}

// Stripe does not deliver events in order and can deliver them again days later, so an event
// only says which subscription changed. What gets saved is what Stripe holds right now.
async function syncSubscription(stripe: Stripe, subscriptionId: string, checkoutUserId?: string) {
  const sub = await stripe.subscriptions.retrieve(subscriptionId) as SubscriptionWithPeriods
  const userId = sub.metadata?.user_id ?? checkoutUserId
  if (!userId) return

  const status = toStoredStatus(sub.status)

  // There is one row per user. A subscription that gives no access must not replace another one.
  if (status !== 'active' && status !== 'trialing') {
    const storedId = await getStoredSubscriptionId(userId)
    if (storedId && storedId !== sub.id) return
  }

  const { periodStart, periodEnd } = getSubscriptionPeriod(sub)

  await upsertSubscription(userId, {
    stripe_customer_id: typeof sub.customer === 'string' ? sub.customer : sub.customer.id,
    stripe_subscription_id: sub.id,
    status,
    current_period_start: periodStart ? new Date(periodStart * 1000).toISOString() : new Date().toISOString(),
    current_period_end: periodEnd ? new Date(periodEnd * 1000).toISOString() : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    trial_end: sub.trial_end ? new Date(sub.trial_end * 1000).toISOString() : null,
    cancel_at_period_end: sub.cancel_at_period_end ?? false,
  })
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
