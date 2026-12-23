import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { PlaidTransactionReview } from '@/components/PlaidTransactionReview'
import type { PlaidTransaction } from '@/hooks/usePlaidConnections'
import { ANN, addJar, createDatabase, jarBalances, queryAs } from './helpers/db'

const apply = vi.fn()
const setState = vi.fn()
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => [initial, setState],
}))
vi.mock('@/lib/supabase/client', () => ({ supabase: {} }))
vi.mock('@/components/ui/button', () => ({
  Button: ({ children, onClick }: { children: unknown; onClick: () => void }) => {
    if (children === 'Use jar percentages') apply.mockImplementation(onClick)
    return null
  },
}))

it.each([
  { amount: 20, percentage: 33.33, outer: 6.67, middle: 6.66 },
  { amount: 100, percentage: 33.33, outer: 33.33, middle: 33.34 },
  { amount: 300, percentage: 33.3, outer: 100, middle: 100 },
])('assigns the full $amount deposit using jar percentages', async ({ amount, percentage, outer, middle }) => {
  apply.mockReset()
  setState.mockClear()
  const db = await createDatabase()
  const buckets = []
  for (const [priority, name] of ['Rent', 'Supplies', 'Taxes'].entries()) {
    const id = await addJar(db, ANN, name, percentage, priority)
    buckets.push({ id, name, percentage, priority, created_at: '2026-12-01', target_amount: null })
  }
  const { rows: [tx] } = await db.query<{ id: string }>(`
    WITH item AS (INSERT INTO plaid_items (user_id, plaid_item_id, access_token) VALUES ($1, 'item', 'fake') RETURNING id),
    account AS (INSERT INTO plaid_accounts (user_id, plaid_item_id, plaid_account_id, name) SELECT $1, id, 'account', 'Checking' FROM item RETURNING id, plaid_item_id)
    INSERT INTO plaid_transactions (user_id, plaid_item_id, plaid_account_id, plaid_transaction_id, name, amount, date, transaction_type)
    SELECT $1, plaid_item_id, id, 'payout', 'Payout', $2, '2026-12-01', 'income' FROM account RETURNING id`, [ANN, -amount])
  const transaction = { id: tx.id, amount: -amount, transaction_type: 'income', review_status: 'needs_review' } as PlaidTransaction
  renderToStaticMarkup(createElement(PlaidTransactionReview, { userId: ANN, buckets, transactions: [transaction] }))
  apply()
  const split = setState.mock.lastCall![0]({})[tx.id]
  await queryAs(db, { role: 'authenticated', userId: ANN }, 'SELECT assign_plaid_income_to_buckets($1, $2, $3)', [ANN, tx.id, split])
  expect((await db.query('SELECT amount FROM income_entries')).rows).toEqual([{ amount }])
  expect(await jarBalances(db, ANN)).toEqual({ Rent: outer, Supplies: middle, Taxes: outer })
  await db.close()
})
