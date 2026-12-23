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

const page = (transactionId: string, accountId: string) => ({
  data: {
    added: [{ transaction_id: transactionId, account_id: accountId, amount: -40, date: '2026-12-01', name: 'Tips', pending: false }],
    modified: [], removed: [], has_more: false, next_cursor: `after-${transactionId}`,
  },
})

const imported = async () =>
  (await db.query<{ id: string }>('SELECT plaid_transaction_id AS id FROM plaid_transactions ORDER BY 1')).rows.map((row) => row.id)
const statuses = async () =>
  (await db.query<{ status: string }>('SELECT status FROM plaid_items ORDER BY plaid_item_id')).rows.map((row) => row.status)

async function connectBank(name: string) {
  await db.query(`
    WITH item AS (INSERT INTO plaid_items (user_id, plaid_item_id, access_token) VALUES ($1, $2, $2) RETURNING id)
    INSERT INTO plaid_accounts (user_id, plaid_item_id, plaid_account_id, name) SELECT $1, id, 'account-' || $2, 'Checking' FROM item`, [ANN, name])
}

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  plaid.transactionsSync.mockReset()
  plaid.accountsBalanceGet.mockReset().mockImplementation(async ({ access_token }) => ({ data: { accounts: [account(`account-${access_token}`)] } }))
  db = await createDatabase()
})

it('imports again after a sync that failed once', async () => {
  await connectBank('a')
  plaid.transactionsSync.mockRejectedValueOnce(new Error('Plaid is down'))
  expect((await sync()).status).toBe(500)

  plaid.transactionsSync.mockResolvedValue(page('tip-1', 'account-a'))
  expect((await sync()).status).toBe(200)
  expect(await imported()).toEqual(['tip-1'])
  expect(await statuses()).toEqual(['active'])
})

it('still imports the other banks when one bank fails, and says so', async () => {
  await connectBank('a')
  await connectBank('b')
  plaid.transactionsSync.mockImplementation(async ({ access_token }) => {
    if (access_token === 'a') throw new Error('Bank a is down')
    return page('tip-b', 'account-b')
  })

  const response = await sync()
  expect(response.status).toBe(500)
  expect(await response.json()).toMatchObject({ error: 'Bank a is down' })
  expect(await imported()).toEqual(['tip-b'])
  expect(await statuses()).toEqual(['error', 'active'])
})

it('does not contact a bank whose access was revoked', async () => {
  await connectBank('a')
  await db.exec(`UPDATE plaid_items SET status = 'revoked'`)

  expect((await sync()).status).toBe(200)
  expect(plaid.transactionsSync).not.toHaveBeenCalled()
})
