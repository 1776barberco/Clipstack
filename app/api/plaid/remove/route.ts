import { NextResponse, type NextRequest } from 'next/server'
import { createClient as createAdminClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/server'
import { assertPlaidConfigured, plaidClient } from '@/lib/plaid'
import type { Database } from '@/types/supabase'

export const dynamic = 'force-dynamic'

export async function POST(request: NextRequest) {
  try {
    assertPlaidConfigured()

    const { item_id } = await request.json()
    if (!item_id) {
      return NextResponse.json({ error: 'Missing Plaid item id' }, { status: 400 })
    }

    const supabase = await createClient()
    const { data: { user }, error: userError } = await supabase.auth.getUser()

    if (userError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    // Only the service role can read the access token
    const admin = createAdminClient<Database>(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
    const { data: item, error: itemError } = await admin
      .from('plaid_items')
      .select('id, access_token, institution_name')
      .eq('id', item_id)
      .eq('user_id', user.id)
      .single()

    if (itemError || !item) {
      return NextResponse.json({ error: 'Connected bank not found' }, { status: 404 })
    }

    await plaidClient.itemRemove({ access_token: item.access_token })

    const { error: deleteError } = await supabase
      .from('plaid_items')
      .delete()
      .eq('id', item.id)
      .eq('user_id', user.id)

    if (deleteError) throw deleteError

    return NextResponse.json({ success: true, institution_name: item.institution_name })
  } catch (error) {
    console.error('Plaid disconnect error:', error)
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to disconnect bank' },
      { status: 500 }
    )
  }
}
