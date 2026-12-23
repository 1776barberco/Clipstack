import { NextResponse } from 'next/server'

// Vercel Cron handler — invokes the Supabase edge function hourly
// Protected by CRON_SECRET to prevent unauthorized calls
export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  // Verify cron secret
  const authHeader = request.headers.get('authorization')
  const cronSecret = process.env.CRON_SECRET
  if (!cronSecret || authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY

  if (!supabaseUrl || !supabaseServiceKey) {
    return NextResponse.json({ error: 'Missing Supabase config' }, { status: 500 })
  }

  // The secret API keys go on apikey only. The legacy service_role key is a JWT and is also
  // sent as a bearer token, which the function's verify_jwt check needs until it is redeployed.
  const isLegacyJwt = supabaseServiceKey.split('.').length === 3

  try {
    const response = await fetch(`${supabaseUrl}/functions/v1/daily-tracking-reminder`, {
      method: 'POST',
      headers: {
        'apikey': supabaseServiceKey,
        ...(isLegacyJwt && { 'Authorization': `Bearer ${supabaseServiceKey}` }),
        'Content-Type': 'application/json',
      },
    })

    const data = await response.json()

    if (!response.ok) {
      return NextResponse.json(
        { error: 'Reminder function failed', status: response.status, result: data },
        { status: 502 }
      )
    }

    return NextResponse.json({
      ok: true,
      triggered_at: new Date().toISOString(),
      result: data,
    })
  } catch (error) {
    return NextResponse.json(
      { error: (error as Error).message },
      { status: 500 }
    )
  }
}
