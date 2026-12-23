import type { PGlite } from '@electric-sql/pglite'
import { NextRequest } from 'next/server'
import { beforeEach, expect, it, vi } from 'vitest'
import { ANN, createDatabase } from './helpers/db'
import { fakeSupabase } from './helpers/supabase'

let db: PGlite
const plaid = vi.hoisted(() => ({ transactionsSync: vi.fn(), accountsBalanceGet: vi.fn() }))

vi.mock('@/lib/plaid', () => ({ assertPlaidConfigured: () => undefined, plaidClient: plaid }))
vi.mock('@supabase/supabase-js', () => ({ createClient: () => fakeSupabase(db, { role: 'service_role' }) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fakeSupabase(db, { role: 'authenticated', userId: ANN }) }))

const { POST } = await import('@/app/api/plaid/sync/route')

const sync = () => POST(new NextRequest('https://tipjars.test/api/plaid/sync', { method: 'POST', body: '{}' }))

const account = (id: string) => ({ account_id: id, name: id, type: 'depository', balances: { current: 10, available: 10 } })

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  db = await createDatabase()
  await db.query(`
    WITH item AS (INSERT INTO plaid_items (user_id, plaid_item_id, access_token) VALUES ($1, 'item', 'fake') RETURNING id)
    INSERT INTO plaid_accounts (user_id, plaid_item_id, plaid_account_id, name) SELECT $1, id, 'first-account', 'Checking' FROM item`, [ANN])
})

it('imports transactions of an account that was opened after the bank was connected', async () => {
  plaid.accountsBalanceGet.mockResolvedValue({ data: { accounts: [account('first-account'), account('new-account')] } })
  plaid.transactionsSync.mockResolvedValue({
    data: {
      added: ['first-account', 'new-account'].map((account_id) => (
        { transaction_id: `tip-${account_id}`, account_id, amount: -40, date: '2026-12-01', name: 'Tips', pending: false }
      )),
      modified: [], removed: [], has_more: false, next_cursor: 'next',
    },
  })

  expect((await sync()).status).toBe(200)
  const { rows } = await db.query<{ id: string }>('SELECT plaid_transaction_id AS id FROM plaid_transactions ORDER BY 1')
  expect(rows.map((row) => row.id)).toEqual(['tip-first-account', 'tip-new-account'])
})
