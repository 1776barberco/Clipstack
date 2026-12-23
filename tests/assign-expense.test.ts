import type { PGlite } from '@electric-sql/pglite'
import { NextRequest } from 'next/server'
import { beforeEach, expect, it, vi } from 'vitest'
import { ANN, BOB, addJar, createDatabase } from './helpers/db'
import { fakeSupabase } from './helpers/supabase'

let db: PGlite
let jar: string
let transactionId: string

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fakeSupabase(db, { role: 'authenticated', userId: ANN }) }))
vi.mock('@supabase/supabase-js', () => ({ createClient: () => fakeSupabase(db, { role: 'service_role' }) }))

const { POST } = await import('@/app/api/plaid/assign-expense/route')

const assign = (body: object = {}) =>
  POST(new NextRequest('https://tipjars.test/api/plaid/assign-expense', {
    method: 'POST',
    body: JSON.stringify({ transactionId, bucketId: jar, amount: 25, ...body }),
  }))
const expenses = async () => (await db.query('SELECT bucket_id, amount FROM expenses')).rows

beforeEach(async () => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://supabase.test')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-key')
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  db = await createDatabase()
  jar = await addJar(db, ANN, 'Supplies', 100)
  const { rows } = await db.query<{ id: string }>(`
    WITH item AS (INSERT INTO plaid_items (user_id, plaid_item_id, access_token) VALUES ($1, 'item', 'fake') RETURNING id),
    account AS (INSERT INTO plaid_accounts (user_id, plaid_item_id, plaid_account_id, name) SELECT $1, id, 'account', 'Checking' FROM item RETURNING id, plaid_item_id)
    INSERT INTO plaid_transactions (user_id, plaid_item_id, plaid_account_id, plaid_transaction_id, name, amount, date, transaction_type)
    SELECT $1, plaid_item_id, id, 'purchase', 'Supplies', 25, '2026-12-01', 'expense' FROM account RETURNING id`, [ANN])
  transactionId = rows[0].id
})

it('takes the money out of the jar once when the button is pressed twice', async () => {
  const responses = await Promise.all([assign(), assign()])

  expect(responses.map((response) => response.status).sort()).toEqual([200, 409])
  expect(await responses.find((response) => response.ok)!.json()).toMatchObject({ amount: 25 })
  expect(await expenses()).toEqual([{ bucket_id: jar, amount: 25 }])
})

it('leaves nothing behind when the assignment fails halfway', async () => {
  await db.exec('ALTER TABLE plaid_transaction_allocations RENAME TO allocations_offline')
  expect((await assign()).status).toBe(500)
  await db.exec('ALTER TABLE allocations_offline RENAME TO plaid_transaction_allocations')
  expect((await assign()).status).toBe(200)

  expect(await expenses()).toEqual([{ bucket_id: jar, amount: 25 }])
})

it("refuses another user's jar", async () => {
  const response = await assign({ bucketId: await addJar(db, BOB, 'Rent', 100) })

  expect(response.status).toBe(404)
  expect(await expenses()).toEqual([])
})

it('refuses more than the transaction amount', async () => {
  expect((await assign({ amount: 26 })).status).toBe(400)
  expect(await expenses()).toEqual([])
})
