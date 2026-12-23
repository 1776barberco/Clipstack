import type { PGlite } from '@electric-sql/pglite'
import { NextRequest } from 'next/server'
import { beforeEach, expect, it, vi } from 'vitest'
import { ANN, BOB, createDatabase, queryAs, type Caller } from './helpers/db'
import { fakeSupabase } from './helpers/supabase'

let db: PGlite
const ann: Caller = { role: 'authenticated', userId: ANN }
const plaid = vi.hoisted(() => ({ itemRemove: vi.fn(), itemPublicTokenExchange: vi.fn(), itemGet: vi.fn(), accountsGet: vi.fn() }))

vi.mock('@/lib/plaid', () => ({ assertPlaidConfigured: () => undefined, plaidClient: plaid }))
vi.mock('@supabase/supabase-js', () => ({ createClient: () => fakeSupabase(db, { role: 'service_role' }) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fakeSupabase(db, ann) }))

const remove = await import('@/app/api/plaid/remove/route')
const exchange = await import('@/app/api/plaid/exchange/route')

const post = (body: unknown) => new NextRequest('https://tipjars.test/api/plaid', { method: 'POST', body: JSON.stringify(body) })
const connectBank = async (userId: string) => (await db.query<{ id: string }>(
  `INSERT INTO plaid_items (user_id, plaid_item_id, access_token, institution_name) VALUES ($1, $2, 'fake-token', 'Bank') RETURNING id`, [userId, `item-${userId}`])).rows[0].id
const count = async () => (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM plaid_items')).rows[0].n

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  plaid.itemRemove.mockReset()
  plaid.itemPublicTokenExchange.mockResolvedValue({ data: { access_token: 'new-token', item_id: 'item-new' } })
  plaid.itemGet.mockResolvedValue({ data: { item: { institution_name: 'New Bank' } } })
  plaid.accountsGet.mockResolvedValue({ data: { accounts: [{ account_id: 'account-new', name: 'Checking', type: 'depository', balances: { current: 10 } }] } })
  db = await createDatabase()
})

it.each<Caller>([ann, { role: 'anon' }])('keeps the access token on the server: $role', async (caller) => {
  await connectBank(ANN)
  await expect(queryAs(db, caller, 'SELECT access_token FROM plaid_items')).rejects.toThrow('permission denied')
  await expect(queryAs(db, caller, 'SELECT * FROM plaid_items')).rejects.toThrow('permission denied')
})

it('shows signed-in users every other column of their own banks', async () => {
  await connectBank(ANN)
  await connectBank(BOB)
  const { rows } = await db.query<{ name: string }>(
    `SELECT quote_ident(column_name) AS name FROM information_schema.columns WHERE table_name = 'plaid_items' AND column_name <> 'access_token'`)
  const banks = await queryAs(db, ann, `SELECT ${rows.map((row) => row.name).join(', ')} FROM plaid_items`)
  expect(banks).toMatchObject([{ user_id: ANN, institution_name: 'Bank' }])
})

it('connects a bank, also a second time', async () => {
  expect((await exchange.POST(post({ public_token: 'public' }))).status).toBe(200)
  expect((await exchange.POST(post({ public_token: 'public' }))).status).toBe(200)
  expect((await db.query('SELECT user_id, access_token FROM plaid_items')).rows).toEqual([{ user_id: ANN, access_token: 'new-token' }])
  expect((await db.query('SELECT user_id, name FROM plaid_accounts')).rows).toEqual([{ user_id: ANN, name: 'Checking' }])
})

it('disconnects a bank of the user', async () => {
  const id = await connectBank(ANN)
  expect((await remove.POST(post({ item_id: id }))).status).toBe(200)
  expect(plaid.itemRemove).toHaveBeenCalledWith({ access_token: 'fake-token' })
  expect(await count()).toBe(0)
})

it('does not find a bank of another user', async () => {
  const id = await connectBank(BOB)
  expect((await remove.POST(post({ item_id: id }))).status).toBe(404)
  expect(plaid.itemRemove).not.toHaveBeenCalled()
  expect(await count()).toBe(1)
})
