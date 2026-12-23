import type Stripe from 'stripe'

// A subscription in one of these states is still being billed, or will be once the card works again.
const BILLED_STATUSES = ['active', 'trialing', 'past_due', 'unpaid']

export const isBilled = (subscription: Stripe.Subscription) => BILLED_STATUSES.includes(subscription.status)

// Stripe is asked, not the database: the database only knows about a new subscription after its
// webhook has arrived, and it can still hold one that was bought in test mode.
export async function findSubscriptions(stripe: Stripe, userId: string, email?: string, storedId?: string | null) {
  const found: Stripe.Subscription[] = []
  if (storedId) {
    const stored = await stripe.subscriptions.retrieve(storedId).catch((error: Stripe.errors.StripeError) => {
      if (error.code === 'resource_missing') return null
      throw error
    })
    if (stored) found.push(stored)
  }
  if (!email) return found

  const customers = await stripe.customers.list({ email, limit: 100 })
  for (const customer of customers.data) {
    const subscriptions = await stripe.subscriptions.list({ customer: customer.id, status: 'all', limit: 100 })
    found.push(...subscriptions.data.filter((sub) => sub.metadata?.user_id === userId && sub.id !== storedId))
  }
  return found
}
