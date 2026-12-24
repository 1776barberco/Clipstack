import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PlaidReviewInbox } from '@/components/PlaidReviewInbox'
import { POST } from '@/app/api/plaid/assign-expense/route'
import type { PlaidTransaction } from '@/hooks/usePlaidConnections'
import { ANN, addJar, createDatabase, jarBalances } from './helpers/db'
import { fakeSupabase } from './helpers/supabase'

let db: Awaited<ReturnType<typeof createDatabase>>
let jar: string
let row: PlaidTransaction
const client = () => fakeSupabase(db, { role: 'authenticated', userId: ANN })
const actions = new Map<string, () => Promise<void>>()
const states: unknown[] = []
let cursor = 0
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => client() }))
vi.mock('@/lib/supabase/client', () => ({
  supabase: {
    from: (name: string) => client().from(name),
    rpc: (name: string, args: Record<string, unknown>) => client().rpc(name, args),
  },
}))
vi.mock('@/providers/AuthProvider', () => ({ useAuthContext: () => ({ user: { id: ANN } }) }))
vi.mock('@/hooks/useBuckets', () => ({ useBuckets: () => ({ buckets: [] }) }))
vi.mock('@/hooks/usePlaidConnections', () => ({
  usePlaidConnections: () => ({ transactions: [row], reload: refresh }),
}))
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => {
    const index = cursor++
    if (!(index in states)) states[index] = initial
    return [states[index], (next: unknown) => { states[index] = next }]
  },
}))
vi.mock('@/components/ui/tabs', () => {
  const show = ({ children }: { children: ReactNode }) => children
  return { Tabs: show, TabsTrigger: show, TabsList: show, TabsContent: show }
})
vi.mock('@/components/ui/button', () => ({
  Button: ({ children, onClick }: { children: ReactNode; onClick: () => Promise<void> }) => {
    const label = renderToStaticMarkup(createElement('span', {}, children)).replace(/<[^>]+>/g, '').trim()
    actions.set(label, onClick)
    return null
  },
}))

async function refresh() {
  row = (await db.query<PlaidTransaction>('SELECT id, user_id, amount, name, date, transaction_type, review_status FROM plaid_transactions')).rows[0]
}
async function click(label: string) {
  actions.clear()
  cursor = 0
  renderToStaticMarkup(createElement(PlaidReviewInbox))
  expect(actions.has(label), label).toBe(true)
  await actions.get(label)!()
}
async function deposit(id: string, income: boolean) {
  await db.query(`
    WITH item AS (INSERT INTO plaid_items (user_id, plaid_item_id, access_token) VALUES ($1, $2, 'fixture') RETURNING id),
    account AS (INSERT INTO plaid_accounts (user_id, plaid_item_id, plaid_account_id, name) SELECT $1, id, $2, 'Checking' FROM item RETURNING id, plaid_item_id)
    INSERT INTO plaid_transactions (user_id, plaid_item_id, plaid_account_id, plaid_transaction_id, name, amount, date, transaction_type)
    SELECT $1, plaid_item_id, id, $2, 'Shop', $3, '2026-12-01', $4 FROM account`,
  [ANN, id, income ? -25 : 25, income ? 'income' : 'expense'])
  await refresh()
  states.length = 0
  states.push(null, { [row.id]: jar }, { [row.id]: { [jar]: '25' } })
}
beforeEach(async () => {
  db = await createDatabase()
  jar = await addJar(db, ANN, 'Tips', 100)
  vi.stubGlobal('window', { dispatchEvent: vi.fn() })
  vi.stubGlobal('fetch', (path: string, init: RequestInit) => POST(new NextRequest('https://tipjars.test' + path, { method: 'POST', body: String(init.body) })))
})
afterEach(async () => { vi.unstubAllGlobals(); await db.close() })

it.each([true, false])('requires a separate decision for a possible repeat after reconnect (income %s)', async income => {
  const button = income ? 'Assign income' : 'Subtract from jar'
  const amount = income ? 25 : -25
  await deposit('first', income)
  await click(button)
  expect(await jarBalances(db, ANN)).toEqual({ Tips: amount })
  await db.exec('DELETE FROM plaid_items')
  await deposit('second', income)
  await click(button)
  expect(await jarBalances(db, ANN)).toEqual({ Tips: amount })
  await click('Ignore')
  expect(row.review_status).toBe('ignored')
  await click('Undo')
  await click(button)
  await click('Record separately')
  expect(await jarBalances(db, ANN)).toEqual({ Tips: amount * 2 })
})

it('can ignore and undo without moving money or overwriting a later assignment', async () => {
  await deposit('ordinary', true)
  await click('Ignore')
  expect(row.review_status).toBe('ignored')
  await click('Undo')
  expect(row.review_status).toBe('needs_review')
  expect(await jarBalances(db, ANN)).toEqual({ Tips: 0 })
  await client().rpc('assign_plaid_income_to_buckets', { p_user_id: ANN, p_transaction_id: row.id, p_allocations: { [jar]: 25 } })
  await click('Ignore')
  await refresh()
  expect(row.review_status).toBe('assigned')
})
