import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'

export const dynamic = 'force-dynamic'

const STATUS_BY_MESSAGE: Record<string, number> = {
  'Plaid transaction not found': 404,
  'Plaid transaction is already assigned': 409,
  'Plaid transaction is not an expense': 400,
  'Invalid expense amount': 400,
}

export async function POST(request: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const { transactionId, bucketId, amount, note } = await request.json()

  if (!transactionId || !bucketId) {
    return NextResponse.json({ error: 'Missing transaction or jar' }, { status: 400 })
  }

  if (amount != null && !Number.isFinite(Number(amount))) {
    return NextResponse.json({ error: 'Invalid expense amount' }, { status: 400 })
  }

  const { data: bucket, error: bucketError } = await supabase
    .from('bucket_configs')
    .select('id')
    .eq('id', bucketId)
    .eq('user_id', user.id)
    .maybeSingle()

  if (bucketError) {
    console.error('Jar lookup failed:', bucketError)
    return NextResponse.json({ error: 'Could not create expense' }, { status: 500 })
  }

  if (!bucket) {
    return NextResponse.json({ error: 'Jar not found' }, { status: 404 })
  }

  // The function locks the transaction and saves everything or nothing, so a second click
  // or a failure halfway cannot take the money out of the jar twice.
  const { data, error } = await supabase.rpc('assign_plaid_expense_to_bucket', {
    p_user_id: user.id,
    p_transaction_id: transactionId,
    p_bucket_id: bucketId,
    p_amount: amount != null ? Number(amount) : undefined,
    p_note: note ?? undefined,
  })

  if (error) {
    const status = STATUS_BY_MESSAGE[error.message]
    if (status) return NextResponse.json({ error: error.message }, { status })

    console.error('Plaid expense assignment failed:', error)
    return NextResponse.json({ error: 'Could not create expense' }, { status: 500 })
  }

  return NextResponse.json(data)
}
