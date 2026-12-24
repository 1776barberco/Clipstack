import { NextResponse, type NextRequest } from 'next/server'
import { RemovedTransaction, Transaction } from 'plaid'
import { createClient as createAdminClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/server'
import type { Database, Json } from '@/types/supabase'

type SupabaseClient = Awaited<ReturnType<typeof createClient>>
type PlaidTransactionInsert = Database['public']['Tables']['plaid_transactions']['Insert']
import { assertPlaidConfigured, plaidClient } from '@/lib/plaid'

export const dynamic = 'force-dynamic'

async function refreshAccountBalances(supabase: SupabaseClient, userId: string, item: { id: string; access_token: string }) {
  const accountsResponse = await plaidClient.accountsBalanceGet({ access_token: item.access_token })
  const accounts = accountsResponse.data.accounts

  if (!accounts.length) return 0

  const { error: accountsError } = await supabase
    .from('plaid_accounts')
    .upsert(accounts.map((account) => ({
      user_id: userId,
      plaid_item_id: item.id,
      plaid_account_id: account.account_id,
      name: account.name,
      official_name: account.official_name ?? null,
      mask: account.mask ?? null,
      type: account.type,
      subtype: account.subtype ?? null,
      verification_status: account.verification_status ?? null,
      current_balance: account.balances.current ?? null,
      available_balance: account.balances.available ?? null,
      iso_currency_code: account.balances.iso_currency_code ?? 'USD',
      unofficial_currency_code: account.balances.unofficial_currency_code ?? null,
      is_active: true,
    })), { onConflict: 'plaid_account_id' })

  if (accountsError) throw accountsError

  return accounts.length
}

const FOREIGN_KEY_VIOLATION = '23503'

// The ids of a filter are sent in the address of the request, which has a length limit
function inBatches(ids: string[]) {
  return Array.from({ length: Math.ceil(ids.length / 200) }, (_, index) => ids.slice(index * 200, (index + 1) * 200))
}

async function deleteEntry(supabase: SupabaseClient, userId: string, table: 'expenses' | 'income_entries', id: string) {
  const { error } = table === 'expenses'
    ? await supabase.rpc('delete_expense_entry' as never, { p_expense_id: id, p_user_id: userId } as never)
    : await supabase.rpc('delete_income_entry' as never, { p_income_entry_id: id, p_user_id: userId } as never)
  if (!error) return

  // Another sync that runs at the same time can have deleted it first
  const { data: entry, error: entryError } = await supabase.from(table).select('id').eq('id', id).maybeSingle()
  if (entryError || entry) throw error
}

// Everything goes by the id of the old entry. The user can assign the transaction again while a slower
// sync is still here, and that new assignment has to stay. The entry is deleted last, because that also
// clears its id from the rows: after a failure, the next sync still finds it. The new amount is saved
// together with the status, so that an assignment made from here on uses it.
async function undoAssignment(supabase: SupabaseClient, userId: string, review: { expense_id: string | null; income_entry_id: string | null }, amount: number) {
  for (const [column, table] of [['expense_id', 'expenses'], ['income_entry_id', 'income_entries']] as const) {
    const entryId = review[column]
    if (!entryId) continue

    const { error: reviewError } = await supabase
      .from('plaid_transactions')
      .update({ amount, review_status: 'needs_review', matched_bucket_id: null, assignment_note: null, assigned_at: null })
      .eq(column, entryId)
    if (reviewError) throw reviewError

    const { error: allocationsError } = await supabase.from('plaid_transaction_allocations').delete().eq(column, entryId)
    if (allocationsError) throw allocationsError

    await deleteEntry(supabase, userId, table, entryId)
  }
}

// The amount can change after a transaction was assigned, for example when a tip is added to a card
// payment. The old amount is taken back out of the jars, and the user reviews the new one.
async function reopenChangedAmounts(supabase: SupabaseClient, userId: string, transactions: Transaction[]) {
  const amounts = new Map(transactions.map((transaction) => [transaction.transaction_id, transaction.amount]))
  for (const { pending_transaction_id: pendingId, amount } of transactions) if (pendingId) amounts.set(pendingId, amount)

  for (const plaidIds of inBatches(Array.from(amounts.keys()))) {
    const { data: reviews, error } = await supabase
      .from('plaid_transactions')
      .select('plaid_transaction_id, amount, review_status, expense_id, income_entry_id')
      .in('plaid_transaction_id', plaidIds)

    if (error) throw error
    for (const review of reviews) {
      const amount = amounts.get(review.plaid_transaction_id)!
      if (review.review_status === 'ignored' && Number(review.amount) !== amount) {
        const { error } = await supabase.from('plaid_transactions')
          .update({ review_status: 'needs_review' })
          .eq('user_id', userId).eq('plaid_transaction_id', review.plaid_transaction_id)
          .eq('review_status', 'ignored').eq('amount', review.amount)
        if (error) throw error
      } else if (Number(review.amount) !== amount || review.review_status === 'needs_review') {
        await undoAssignment(supabase, userId, review, amount)
      }
    }
  }
}

// When a pending transaction posts, Plaid removes it and sends a new one with a new id. The review
// moves to the new one, or the user would be asked again and the money would be counted twice.
async function carryOverReviews(supabase: SupabaseClient, transactions: Transaction[]) {
  const postedByPendingId = new Map(transactions.flatMap((transaction) =>
    transaction.pending_transaction_id ? [[transaction.pending_transaction_id, transaction.transaction_id] as const] : []))
  for (const pendingIds of inBatches(Array.from(postedByPendingId.keys()))) {
    const { data: reviewed, error: reviewedError } = await supabase
      .from('plaid_transactions')
      .select('id, plaid_transaction_id, transaction_type, review_status, income_entry_id, expense_id, matched_bucket_id, assignment_note, assigned_at')
      .in('plaid_transaction_id', pendingIds)
      .neq('review_status', 'needs_review')

    if (reviewedError) throw reviewedError

    for (const { id: pendingId, plaid_transaction_id: pendingPlaidId, ...review } of reviewed ?? []) {
      const { data: posted, error: postedError } = await supabase
        .from('plaid_transactions')
        .select('id')
        .eq('plaid_transaction_id', postedByPendingId.get(pendingPlaidId)!)
        .single()

      if (postedError) throw postedError

      const { error: allocationsError } = await supabase
        .from('plaid_transaction_allocations')
        .update({ plaid_transaction_id: posted.id })
        .eq('plaid_transaction_id', pendingId)

      if (allocationsError) throw allocationsError

      const { error: reviewError } = await supabase
        .from('plaid_transactions')
        .update(review)
        .eq('id', posted.id)
        .eq('review_status', 'needs_review')

      if (reviewError?.code === FOREIGN_KEY_VIOLATION) {
        // Another sync has just taken the entry back, so there is nothing left to move
        const { error: leftoverError } = await supabase.from('plaid_transaction_allocations').delete().eq('plaid_transaction_id', posted.id)
        if (leftoverError) throw leftoverError
      } else if (reviewError) {
        throw reviewError
      }
    }
  }
}

async function syncItem(supabase: SupabaseClient, userId: string, item: { id: string; access_token: string; transactions_cursor: string | null }) {
  let cursor = item.transactions_cursor ?? undefined
  let hasMore = true
  const added: Transaction[] = []
  const modified: Transaction[] = []
  const removed: RemovedTransaction[] = []

  while (hasMore) {
    const response = await plaidClient.transactionsSync({
      access_token: item.access_token,
      cursor,
      count: 500,
    })

    added.push(...response.data.added)
    modified.push(...response.data.modified)
    removed.push(...response.data.removed)
    hasMore = response.data.has_more
    cursor = response.data.next_cursor
  }

  // Saves accounts opened since the last sync, so that their transactions are not skipped below.
  const refreshedAccounts = await refreshAccountBalances(supabase, userId, item)

  const allTransactions = [...added, ...modified]
  const plaidAccountIds = Array.from(new Set(allTransactions.map((transaction) => transaction.account_id)))

  const { data: accounts, error: accountsError } = await supabase
    .from('plaid_accounts')
    .select('id, plaid_account_id')
    .in('plaid_account_id', plaidAccountIds.length ? plaidAccountIds : ['__none__'])

  if (accountsError) throw accountsError

  const accountIdByPlaidId = new Map((accounts ?? []).map((account: { plaid_account_id: string; id: string }) => [account.plaid_account_id, account.id]))

  if (allTransactions.length) {
    const transactionRows: PlaidTransactionInsert[] = allTransactions.flatMap((transaction) => {
      const plaidAccountId = accountIdByPlaidId.get(transaction.account_id)
      if (!plaidAccountId) return []

      const transactionType: PlaidTransactionInsert['transaction_type'] = transaction.amount < 0
        ? 'income'
        : (transaction.personal_finance_category?.primary === 'TRANSFER_IN' ? 'transfer' : 'expense')

      return [{
        user_id: userId,
        plaid_item_id: item.id,
        plaid_account_id: plaidAccountId,
        plaid_transaction_id: transaction.transaction_id,
        name: transaction.name,
        merchant_name: transaction.merchant_name ?? null,
        amount: transaction.amount,
        iso_currency_code: transaction.iso_currency_code ?? 'USD',
        unofficial_currency_code: transaction.unofficial_currency_code ?? null,
        date: transaction.date,
        authorized_date: transaction.authorized_date ?? null,
        pending: transaction.pending,
        pending_transaction_id: transaction.pending_transaction_id ?? null,
        payment_channel: transaction.payment_channel ?? null,
        category: transaction.category ?? [],
        category_id: transaction.category_id ?? null,
        primary_category: transaction.personal_finance_category?.primary ?? transaction.category?.[0] ?? null,
        detailed_category: transaction.personal_finance_category?.detailed ?? transaction.category?.[1] ?? null,
        transaction_type: transactionType,
        personal_finance_category: transaction.personal_finance_category as unknown as Json,
        location: transaction.location as unknown as Json,
        raw: transaction as unknown as Json,
      }]
    })

    await reopenChangedAmounts(supabase, userId, allTransactions)

    const { error: upsertError } = await supabase
      .from('plaid_transactions')
      .upsert(transactionRows, { onConflict: 'plaid_transaction_id' })

    if (upsertError) throw upsertError

    await carryOverReviews(supabase, allTransactions)
  }

  if (removed.length) {
    const { error: deleteError } = await supabase
      .from('plaid_transactions')
      .delete()
      .in('plaid_transaction_id', removed.map((transaction) => transaction.transaction_id))

    if (deleteError) throw deleteError
  }

  const { error: itemError } = await supabase
    .from('plaid_items')
    .update({
      transactions_cursor: cursor ?? null,
      last_synced_at: new Date().toISOString(),
      status: 'active',
      error_code: null,
      error_message: null,
    })
    .eq('id', item.id)

  if (itemError) throw itemError

  return { added: added.length, modified: modified.length, removed: removed.length, refreshed_accounts: refreshedAccounts }
}

export async function POST(request: NextRequest) {
  try {
    assertPlaidConfigured()

    const supabase = await createClient() as SupabaseClient
    const { data: { user }, error: userError } = await supabase.auth.getUser()

    if (userError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const body = await request.json().catch(() => ({}))
    // Only the service role can read the access token
    const admin = createAdminClient<Database>(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
    let query = admin
      .from('plaid_items')
      .select('id, access_token, transactions_cursor')
      .eq('user_id', user.id)
      .in('status', ['active', 'error'])

    if (body.item_id) query = query.eq('id', body.item_id)

    const { data: items, error: itemsError } = await query
    if (itemsError) throw itemsError

    const results = []
    let firstError: unknown = null
    for (const item of items ?? []) {
      try {
        results.push({ item_id: item.id, ...(await syncItem(supabase, user.id, item)) })
      } catch (syncError) {
        await supabase
          .from('plaid_items')
          .update({ status: 'error', error_message: syncError instanceof Error ? syncError.message : 'Plaid sync failed' })
          .eq('id', item.id)
        firstError ??= syncError
      }
    }

    if (firstError) throw firstError

    return NextResponse.json({ success: true, results })
  } catch (error) {
    console.error('Plaid sync error:', error)
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Failed to sync transactions' }, { status: 500 })
  }
}
