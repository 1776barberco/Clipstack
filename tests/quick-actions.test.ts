import type { PGlite } from '@electric-sql/pglite'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ANN, BOB, addJar, createDatabase, jarBalances, queryAs } from './helpers/db'
import { fakeSupabase } from './helpers/supabase'
import { POST } from '@/app/api/jars/mark-paid/route'
import { useUpcomingBills } from '@/hooks/useUpcomingBills'

let db: PGlite
let jar: string
const user = { role: 'authenticated', userId: ANN } as const
const query = (sql: string, ...args: unknown[]) => queryAs<{ id: string; linked_bucket_id: string }>(db, user, sql, args)
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fakeSupabase(db, user) }))
vi.mock('@/lib/supabase/client', () => ({
  DEMO_MODE: false, DEMO_USER: { id: 'demo' },
  supabase: { rpc: (name: string, args: Record<string, unknown>) => fakeSupabase(db, user).rpc(name, args) },
}))
vi.mock('react', async (orig) => ({
  ...await orig<typeof import('react')>(), useState: (v: unknown) => [v, () => {}],
  useEffect: () => {}, useCallback: (fn: unknown) => fn,
}))
vi.mock('sonner', () => ({ toast: { success: () => {}, error: () => {} } }))

beforeEach(async () => {
  db = await createDatabase()
  jar = await addJar(db, ANN, 'Tips', 100)
})
afterEach(async () => { await db.close() })

const tip = async (account: string | null = null) =>
  (await query('INSERT INTO income_entries(user_id, amount, account_id) VALUES ($1, 100, $2) RETURNING id', ANN, account))[0].id

it('keeps savings out of fixed and percentage jars even from an older split screen', async () => {
  const fixed = await addJar(db, ANN, 'Goal', 0)
  await query('UPDATE bucket_configs SET target_amount = 50 WHERE id = $1', fixed)
  const [account] = await query("INSERT INTO bank_accounts(user_id, name, type) VALUES ($1, 'Saved', 'savings') RETURNING id", ANN)
  await query('SELECT split_income_entry($1, $2)', await tip(account.id), { [fixed]: 50 })
  expect(await jarBalances(db, ANN)).toEqual({ Tips: 0, Goal: 0 })
  expect(await query('SELECT current_balance FROM bank_accounts')).toEqual([{ current_balance: 100 }])
  await query('SELECT split_income_entry($1, $2)', await tip(), { [fixed]: 50 })
  expect(await jarBalances(db, ANN)).toEqual({ Tips: 50, Goal: 50 })
})

it('charges the linked jar and marks the bill paid when Insights sends only the bill id', async () => {
  const [bill] = await query(`INSERT INTO upcoming_bills(user_id, name, amount, due_date, is_recurring, recurring_interval)
    VALUES ($1, 'Rent', 50, '2030-01-31', true, 'monthly') RETURNING id, linked_bucket_id`, ANN)
  await query('SELECT split_income_entry($1, $2)', await tip(), { [bill.linked_bucket_id]: 50 })
  const { markAsPaid } = useUpcomingBills(ANN)
  expect((await markAsPaid(bill.id)).error).toBeNull()
  expect(await jarBalances(db, ANN)).toEqual({ Tips: 50, 'Bill: Rent': 0 })
  expect(await query('SELECT status FROM upcoming_bills WHERE id = $1', bill.id)).toEqual([{ status: 'paid' }])
  expect(await query('SELECT amount, bucket_id FROM expenses')).toEqual([{ amount: 50, bucket_id: bill.linked_bucket_id }])
})

const pay = (dueDate?: string) => POST(new NextRequest('https://tipjars.test/api/jars/mark-paid', {
  method: 'POST', body: JSON.stringify({ bucketId: jar, dueDate }),
}))

it('moves one month on a double click and rejects stale payments after new funding', async () => {
  await query(`UPDATE bucket_configs SET is_recurring = true, recurring_interval = 'monthly',
    due_date = '2030-01-31' WHERE id = $1`, jar)
  await tip()
  const responses = await Promise.all([pay(), pay()])
  expect(responses.some(r => r.ok)).toBe(true)
  expect(await query('SELECT due_date FROM bucket_configs')).toEqual([{ due_date: '2030-02-28' }])
  expect(await jarBalances(db, ANN)).toEqual({ Tips: 0 })
  await tip()
  expect((await pay('2030-01-31')).ok).toBe(false)
  expect(await jarBalances(db, ANN)).toEqual({ Tips: 100 })
  expect((await pay('2030-02-28')).ok).toBe(true)
  expect(await query('SELECT due_date FROM bucket_configs')).toEqual([{ due_date: '2030-03-28' }])
  expect(await query("SELECT amount FROM bucket_transactions WHERE type = 'withdrawal'")).toEqual([{ amount: 100 }, { amount: 100 }])
})

it('honors an explicit jar, rejects another user’s jar and still pays an unlinked bill', async () => {
  const other = await addJar(db, BOB, 'Other', 100)
  const [bill, unlinked] = await query(`INSERT INTO upcoming_bills(user_id, name, amount, due_date)
    VALUES ($1, 'Rent', 50, '2030-01-31'), ($1, 'Phone', 20, '2030-01-31') RETURNING id, linked_bucket_id`, ANN)
  await query('DELETE FROM bucket_configs WHERE id = $1', unlinked.linked_bucket_id)
  const { markAsPaid } = useUpcomingBills(ANN)
  expect((await markAsPaid(bill.id, other)).error).not.toBeNull()
  expect((await markAsPaid(bill.id, jar)).error).toBeNull()
  expect((await markAsPaid(unlinked.id)).error).toBeNull()
  expect(await query('SELECT amount, bucket_id FROM expenses ORDER BY amount')).toEqual([
    { amount: 20, bucket_id: null }, { amount: 50, bucket_id: jar },
  ])
})

const rent = async (funding: number) => {
  const [bill] = await query(`INSERT INTO upcoming_bills(user_id, name, amount, due_date, is_recurring, recurring_interval)
    VALUES ($1, 'Rent', 50, '2030-01-31', true, 'monthly') RETURNING id, linked_bucket_id`, ANN)
  if (funding) await query('SELECT split_income_entry($1, $2)', await tip(), { [bill.linked_bucket_id]: funding })
  return bill
}

it.each([0, 30, 49.99, 50])('uses the linked jar only when fully funded (%s of 50)', async funding => {
  const bill = await rent(funding)
  const { markAsPaid } = useUpcomingBills(ANN)
  expect((await markAsPaid(bill.id)).error).toBeNull()
  expect((await markAsPaid(bill.id)).error).not.toBeNull()
  expect((await jarBalances(db, ANN))['Bill: Rent']).toBe(funding === 50 ? 0 : funding)
  expect(await query('SELECT amount, bucket_id FROM expenses')).toEqual([
    { amount: 50, bucket_id: funding === 50 ? bill.linked_bucket_id : null },
  ])
  expect(await query("SELECT due_date FROM upcoming_bills WHERE status = 'pending'")).toEqual([{ due_date: '2030-02-28' }])
})

it.each(['jar', 'Insights'])('keeps the same payment from debiting a jar twice, %s first', async first => {
  const bill = await rent(50)
  const { markAsPaid } = useUpcomingBills(ANN)
  const payJar = () => POST(new NextRequest('https://tipjars.test/api/jars/mark-paid', {
    method: 'POST', body: JSON.stringify({ bucketId: bill.linked_bucket_id, dueDate: '2030-01-31' }),
  }))
  if (first === 'jar') expect((await payJar()).ok).toBe(true)
  expect((await markAsPaid(bill.id)).error).toBeNull()
  expect((await payJar()).ok).toBe(false)
  expect((await markAsPaid(bill.id)).error).not.toBeNull()
  expect((await jarBalances(db, ANN))['Bill: Rent']).toBe(0)
  expect(await query('SELECT amount, bucket_id FROM expenses')).toEqual([
    { amount: 50, bucket_id: first === 'jar' ? null : bill.linked_bucket_id },
  ])
  expect(await query("SELECT amount FROM bucket_transactions WHERE type = 'withdrawal'")).toEqual(first === 'jar' ? [{ amount: 50 }] : [])
})

it('charges the chosen jar even when the linked jar is short', async () => {
  const bill = await rent(30)
  expect((await useUpcomingBills(ANN).markAsPaid(bill.id, jar)).error).toBeNull()
  expect(await jarBalances(db, ANN)).toEqual({ Tips: 20, 'Bill: Rent': 30 })
  expect(await query('SELECT amount, bucket_id FROM expenses')).toEqual([{ amount: 50, bucket_id: jar }])
})
