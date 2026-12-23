import { NextResponse, type NextRequest } from 'next/server'
import { createServerClient } from '@supabase/ssr'
import { createClient } from '@supabase/supabase-js'
import { isAdmin } from '@/lib/admin'
import { getStripe, isTestMode } from '@/lib/stripe'
import { findSubscriptions, isBilled } from '@/lib/subscriptions'

export const dynamic = 'force-dynamic'

export async function POST(request: NextRequest) {
  try {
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
    if (!isAdmin(user)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }

    const { user_id } = await request.json()
    if (!user_id) {
      return NextResponse.json({ error: 'user_id required' }, { status: 400 })
    }

    const adminSupabase = createClient(supabaseUrl, process.env.SUPABASE_SERVICE_ROLE_KEY!)

    // Grant access — upsert subscription with active status
    const { data: existing } = await adminSupabase
      .from('subscriptions')
      .select('id')
      .eq('user_id', user_id)
      .maybeSingle()

    if (existing) {
      await adminSupabase
        .from('subscriptions')
        .update({ status: 'active', updated_at: new Date().toISOString() })
        .eq('user_id', user_id)
    } else {
      await adminSupabase
        .from('subscriptions')
        .insert({ user_id, status: 'active' })
    }

    return NextResponse.json({ granted: true })
  } catch (error) {
    console.error('Grant access error:', error)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

export async function DELETE(request: NextRequest) {
  try {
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
    if (!isAdmin(user)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }

    const { user_id } = await request.json()
    if (!user_id) {
      return NextResponse.json({ error: 'user_id required' }, { status: 400 })
    }

    const adminSupabase = createClient(supabaseUrl, process.env.SUPABASE_SERVICE_ROLE_KEY!)

    const stripe = await getStripe()
    if (!stripe) {
      return NextResponse.json({ error: 'Stripe not configured' }, { status: 503 })
    }

    const [{ data: account, error: accountError }, { data: stored, error: storedError }] = await Promise.all([
      adminSupabase.auth.admin.getUserById(user_id),
      adminSupabase.from('subscriptions').select('stripe_subscription_id').eq('user_id', user_id).maybeSingle(),
    ])
    if (accountError || storedError) throw accountError ?? storedError

    const storedId = stored?.stripe_subscription_id
    const subscriptions = await findSubscriptions(stripe, user_id, account.user?.email, storedId)
    if (storedId && !subscriptions.some((sub) => sub.id === storedId) && await isTestMode()) {
      return NextResponse.json({ error: 'This subscription is not in test mode. Switch Stripe to live mode first.' }, { status: 409 })
    }

    // Finds the subscriptions under an earlier email address too. The search can be a minute behind, so the lists above win.
    const tagged = await stripe.subscriptions.search({ query: `metadata['user_id']:'${user_id}'`, limit: 100 })
    const all = new Map([...tagged.data, ...subscriptions].map((sub) => [sub.id, sub]))

    // Stripe goes first, because the webhook saves what Stripe holds.
    for (const subscription of [...all.values()].filter(isBilled)) await stripe.subscriptions.cancel(subscription.id)

    const { error } = await adminSupabase
      .from('subscriptions')
      .update({ status: 'canceled', updated_at: new Date().toISOString() })
      .eq('user_id', user_id)
    if (error) throw error

    return NextResponse.json({ revoked: true })
  } catch (error) {
    console.error('Revoke access error:', error)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}
