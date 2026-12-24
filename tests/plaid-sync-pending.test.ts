import type { PGlite } from '@electric-sql/pglite'
import { NextRequest } from 'next/server'
import { beforeEach, expect, it, vi } from 'vitest'
import { ANN, BOB, addJar, createDatabase, jarBalances, queryAs } from './helpers/db'
import { fakeSupabase } from './helpers/supabase'

let db: PGlite
const plaid = vi.hoisted(() => ({ transactionsSync: vi.fn(), accountsBalanceGet: vi.fn() }))

vi.mock('@/lib/plaid', () => ({ assertPlaidConfigured: () => undefined, plaidClient: plaid }))
vi.mock('@supabase/supabase-js', () => ({ createClient: () => fakeSupabase(db, { role: 'service_role' }) }))
let beforeDelete: (() => Promise<void>) | undefined
let beforeTransfer: (() => Promise<void>) | undefined
let longestFilter = 0
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    const client = fakeSupabase(db, { role: 'authenticated', userId: ANN })
    return {
      ...client,
      from: (table: string) => {
        const run = beforeTransfer
        if (table !== 'plaid_transaction_allocations' || !run) {
          const query = client.from(table)
          const filterIn = query.in.bind(query)
          query.in = (column, values) => {
            longestFilter = Math.max(longestFilter, values.length)
            return filterIn(column, values)
          }
          return query
        }
        beforeTransfer = undefined
        return {
          update: (values: Record<string, unknown>) => ({
            eq: async (column: string, value: unknown) => {
              await run()
              return client.from(table).update(values).eq(column, value)
            },
          }),
        }
      },
      rpc: async (name: string, args: Record<string, unknown>) => {
        const run = beforeDelete
        beforeDelete = undefined
        await run?.()
        return client.rpc(name, args)
      },
    }
  },
}))

const { POST } = await import('@/app/api/plaid/sync/route')

const sync = () => POST(new NextRequest('https://tipjars.test/api/plaid/sync', { method: 'POST', body: '{}' }))

const account = (id: string) => ({ account_id: id, name: id, type: 'depository', balances: { current: 10, available: 10 } })

const transaction = (id: string, extra: object) => ({
  transaction_id: id, account_id: 'account', amount: 25, date: '2026-12-01', name: 'Supplies', pending: false, ...extra,
})
const page = (added: object[], removed: string[] = []) => ({
  data: { added, modified: [], removed: removed.map((transaction_id) => ({ transaction_id })), has_more: false, next_cursor: 'next' },
})

const stored = async () =>
  (await db.query('SELECT plaid_transaction_id, review_status, expense_id FROM plaid_transactions')).rows

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  plaid.accountsBalanceGet.mockResolvedValue({ data: { accounts: [account('account')] } })
  db = await createDatabase()
  await db.query(`
    WITH item AS (INSERT INTO plaid_items (user_id, plaid_item_id, access_token) VALUES ($1, 'item', 'fake') RETURNING id)
    INSERT INTO plaid_accounts (user_id, plaid_item_id, plaid_account_id, name) SELECT $1, id, 'account', 'Checking' FROM item`, [ANN])
  plaid.transactionsSync.mockResolvedValueOnce(page([transaction('pending-1', { pending: true })]))
  await sync()
})

it('does not ask again for a transaction that was assigned while it was pending', async () => {
  const { rows: [jar] } = await db.query<{ id: string }>(`INSERT INTO bucket_configs (user_id, name, percentage) VALUES ($1, 'Supplies', 100) RETURNING id`, [ANN])
  const { rows: [pending] } = await db.query<{ id: string }>('SELECT id FROM plaid_transactions')
  await db.query('SELECT assign_plaid_expense_to_bucket($1, $2, $3)', [ANN, pending.id, jar.id])
  const { rows: [expense] } = await db.query<{ id: string }>('SELECT id FROM expenses')

  plaid.transactionsSync.mockResolvedValueOnce(page([transaction('posted-1', { pending_transaction_id: 'pending-1' })], ['pending-1']))
  expect((await sync()).status).toBe(200)

  expect(await stored()).toEqual([{ plaid_transaction_id: 'posted-1', review_status: 'assigned', expense_id: expense.id }])
  expect((await db.query('SELECT amount FROM plaid_transaction_allocations')).rows).toEqual([{ amount: 25 }])
})

it('leaves a posted transaction for review when the pending one was never reviewed', async () => {
  plaid.transactionsSync.mockResolvedValueOnce(page([transaction('posted-1', { pending_transaction_id: 'pending-1' })], ['pending-1']))
  await sync()

  expect(await stored()).toEqual([{ plaid_transaction_id: 'posted-1', review_status: 'needs_review', expense_id: null }])
})

it('asks again when an assigned expense posts with another amount, and takes the old amount back', async () => {
  const jar = await addJar(db, ANN, 'Supplies', 100)
  const { rows: [pending] } = await db.query<{ id: string }>('SELECT id FROM plaid_transactions')
  await db.query('SELECT assign_plaid_expense_to_bucket($1, $2, $3)', [ANN, pending.id, jar])
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: -25 })

  plaid.transactionsSync.mockResolvedValueOnce(page([transaction('posted-1', { amount: 30, pending_transaction_id: 'pending-1' })], ['pending-1']))
  expect((await sync()).status).toBe(200)

  expect(await stored()).toEqual([{ plaid_transaction_id: 'posted-1', review_status: 'needs_review', expense_id: null }])
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: 0 })
  expect((await db.query('SELECT id FROM plaid_transaction_allocations')).rows).toEqual([])
})

it('asks again when assigned income posts with another amount, and takes the old deposits back', async () => {
  const jar = await addJar(db, ANN, 'Rent', 100)
  await db.query(`UPDATE plaid_transactions SET amount = -40, transaction_type = 'income'`)
  const { rows: [pending] } = await db.query<{ id: string }>('SELECT id FROM plaid_transactions')
  await db.query('SELECT assign_plaid_income_to_buckets($1, $2, $3)', [ANN, pending.id, JSON.stringify({ [jar]: 40 })])

  plaid.transactionsSync.mockResolvedValueOnce(page([transaction('posted-1', { amount: -35, pending_transaction_id: 'pending-1' })], ['pending-1']))
  expect((await sync()).status).toBe(200)

  expect(await stored()).toEqual([{ plaid_transaction_id: 'posted-1', review_status: 'needs_review', expense_id: null }])
  expect((await db.query('SELECT id FROM income_entries')).rows).toEqual([])
  expect(await jarBalances(db, ANN)).toEqual({ Rent: 0 })
})

it.each(['expense', 'income'])('takes an assigned %s back once when two syncs overlap', async (type) => {
  const jar = await addJar(db, ANN, 'Supplies', 100)
  const amount = type === 'income' ? -40 : 25
  await db.query('UPDATE plaid_transactions SET amount = $1, transaction_type = $2', [amount, type])
  const { rows: [pending] } = await db.query<{ id: string }>('SELECT id FROM plaid_transactions')
  if (type === 'income') await db.query('SELECT assign_plaid_income_to_buckets($1, $2, $3)', [ANN, pending.id, JSON.stringify({ [jar]: 40 })])
  else await db.query('SELECT assign_plaid_expense_to_bucket($1, $2, $3)', [ANN, pending.id, jar])

  const posted = page([transaction('posted-1', { amount: amount + 5, pending_transaction_id: 'pending-1' })], ['pending-1'])
  plaid.transactionsSync.mockResolvedValueOnce(posted).mockResolvedValueOnce(posted)
  const responses = await Promise.all([sync(), sync()])

  expect(responses.map((response) => response.status)).toEqual([200, 200])
  expect((await db.query('SELECT status FROM plaid_items')).rows).toEqual([{ status: 'active' }])
  expect(await stored()).toEqual([{ plaid_transaction_id: 'posted-1', review_status: 'needs_review', expense_id: null }])
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: 0 })
})

it('asks again when the amount already changed while the transaction was pending', async () => {
  const jar = await addJar(db, ANN, 'Supplies', 100)
  const { rows: [pending] } = await db.query<{ id: string }>('SELECT id FROM plaid_transactions')
  await db.query('SELECT assign_plaid_expense_to_bucket($1, $2, $3)', [ANN, pending.id, jar])

  const changed = page([])
  plaid.transactionsSync.mockResolvedValueOnce({ data: { ...changed.data, modified: [transaction('pending-1', { amount: 30, pending: true })] } })
  await sync()
  expect(await stored()).toEqual([{ plaid_transaction_id: 'pending-1', review_status: 'needs_review', expense_id: null }])
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: 0 })
  expect((await db.query('SELECT id FROM plaid_transaction_allocations')).rows).toEqual([])

  plaid.transactionsSync.mockResolvedValueOnce(page([transaction('posted-1', { amount: 30, pending_transaction_id: 'pending-1' })], ['pending-1']))
  await sync()
  expect(await stored()).toEqual([{ plaid_transaction_id: 'posted-1', review_status: 'needs_review', expense_id: null }])
})

it('asks again when the amount changes after another sync has moved the review to the posted transaction', async () => {
  const jar = await addJar(db, ANN, 'Supplies', 100)
  const { rows: [pending] } = await db.query<{ id: string }>('SELECT id FROM plaid_transactions')
  await db.query('SELECT assign_plaid_expense_to_bucket($1, $2, $3)', [ANN, pending.id, jar])

  // The other sync has moved the review but has not removed the pending transaction yet
  plaid.transactionsSync.mockResolvedValueOnce(page([transaction('posted-1', { pending_transaction_id: 'pending-1' })]))
  await sync()
  plaid.transactionsSync.mockResolvedValueOnce(page([transaction('posted-1', { amount: 30, pending_transaction_id: 'pending-1' })], ['pending-1']))
  expect((await sync()).status).toBe(200)

  expect(await stored()).toEqual([{ plaid_transaction_id: 'posted-1', review_status: 'needs_review', expense_id: null }])
  expect((await db.query('SELECT id FROM plaid_transaction_allocations')).rows).toEqual([])
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: 0 })
})

it.each(['expense', 'income'])('keeps a new %s that the user assigns while a slower sync still takes the old one back', async (type) => {
  const jar = await addJar(db, ANN, 'Supplies', 100)
  const sign = type === 'income' ? -1 : 1
  await db.query('UPDATE plaid_transactions SET amount = $1, transaction_type = $2', [25 * sign, type])
  const { rows: [pending] } = await db.query<{ id: string }>('SELECT id FROM plaid_transactions')
  const assign = (amount: number) => type === 'income'
    ? db.query('SELECT assign_plaid_income_to_buckets($1, $2, $3)', [ANN, pending.id, JSON.stringify({ [jar]: amount })])
    : db.query('SELECT assign_plaid_expense_to_bucket($1, $2, $3)', [ANN, pending.id, jar])
  await assign(25)

  const changed = { data: { ...page([]).data, modified: [transaction('pending-1', { amount: 30 * sign, pending: true })] } }
  plaid.transactionsSync.mockResolvedValueOnce(changed).mockResolvedValueOnce(changed)
  beforeDelete = async () => {
    await sync()
    await assign(30)
  }
  expect((await sync()).status).toBe(200)

  const entries = (await db.query<{ id: string; amount: number }>(`SELECT id, amount FROM ${type === 'income' ? 'income_entries' : 'expenses'}`)).rows
  expect(entries.map((entry) => entry.amount)).toEqual([30])
  expect((await db.query(`SELECT review_status, coalesce(expense_id, income_entry_id) AS entry FROM plaid_transactions`)).rows).toEqual([{ review_status: 'assigned', entry: entries[0].id }])
  expect((await db.query('SELECT amount FROM plaid_transaction_allocations')).rows).toEqual([{ amount: 30 }])
})

it('uses the new amount when the user assigns the transaction again right after it is reopened', async () => {
  const jar = await addJar(db, ANN, 'Supplies', 100)
  const { rows: [pending] } = await db.query<{ id: string }>('SELECT id FROM plaid_transactions')
  const assign = () => db.query('SELECT assign_plaid_expense_to_bucket($1, $2, $3)', [ANN, pending.id, jar])
  await assign()

  plaid.transactionsSync.mockResolvedValueOnce({ data: { ...page([]).data, modified: [transaction('pending-1', { amount: 30, pending: true })] } })
  beforeDelete = async () => { await assign() }
  expect((await sync()).status).toBe(200)

  expect((await db.query('SELECT amount FROM expenses')).rows).toEqual([{ amount: 30 }])
  expect(await stored()).toMatchObject([{ review_status: 'assigned' }])
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: -30 })
})

it('leaves the posted transaction for review when another sync takes the entry back during the move', async () => {
  const jar = await addJar(db, ANN, 'Supplies', 100)
  const { rows: [pending] } = await db.query<{ id: string }>('SELECT id FROM plaid_transactions')
  await db.query('SELECT assign_plaid_expense_to_bucket($1, $2, $3)', [ANN, pending.id, jar])

  const posted = (amount: number) => page([transaction('posted-1', { amount, pending_transaction_id: 'pending-1' })], ['pending-1'])
  plaid.transactionsSync.mockResolvedValueOnce(posted(25)).mockResolvedValueOnce(posted(30))
  beforeTransfer = async () => { await sync() }
  expect((await sync()).status).toBe(200)

  expect((await db.query('SELECT status FROM plaid_items')).rows).toEqual([{ status: 'active' }])
  expect(await stored()).toEqual([{ plaid_transaction_id: 'posted-1', review_status: 'needs_review', expense_id: null }])
  expect((await db.query('SELECT id FROM plaid_transaction_allocations')).rows).toEqual([])
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: 0 })
})

it('looks up a large sync in parts, because the ids are sent in the address of the request', async () => {
  longestFilter = 0
  plaid.transactionsSync.mockResolvedValueOnce(page(Array.from({ length: 450 }, (_, index) =>
    transaction(`posted-${index}`, { pending_transaction_id: `pending-${index}` }))))

  expect((await sync()).status).toBe(200)
  expect(longestFilter).toBeLessThanOrEqual(200)
})

const review = async (type: 'income' | 'expense') => {
  const jar = await addJar(db, ANN, 'Supplies', 100)
  const { rows: [tx] } = await db.query<{ id: string }>(
    "UPDATE plaid_transactions SET amount = $1, transaction_type = $2, date = '2026-11-30' RETURNING id",
    [type === 'income' ? -40 : 25, type])
  if (type === 'income') await db.query('SELECT assign_plaid_income_to_buckets($1, $2, $3)', [ANN, tx.id, { [jar]: 40 }])
  else await db.query('SELECT assign_plaid_expense_to_bucket($1, $2, $3)', [ANN, tx.id, jar])
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: type === 'income' ? 40 : -25 })
  return { jar, id: tx.id }
}

it.each(['income', 'expense'] as const)('reverses a voided %s exactly once', async (type) => {
  await review(type)
  const removed = page([], ['pending-1'])
  plaid.transactionsSync.mockResolvedValueOnce(removed).mockResolvedValueOnce(removed)
  expect((await Promise.all([sync(), sync()])).map(r => r.status)).toEqual([200, 200])
  expect(await stored()).toEqual([])
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: 0 })
  for (const table of ['income_entries', 'expenses', 'plaid_transaction_allocations']) {
    expect((await db.query('SELECT id FROM ' + table)).rows).toEqual([])
  }
})

it.each(['income', 'expense'] as const)('uses the posting date for reviewed %s', async (type) => {
  await review(type)
  plaid.transactionsSync.mockResolvedValueOnce(page([transaction('posted', {
    amount: type === 'income' ? -40 : 25, pending_transaction_id: 'pending-1',
  })], ['pending-1']))
  expect((await sync()).status).toBe(200)
  const table = type === 'income' ? 'income_entries' : 'expenses'
  expect((await db.query('SELECT entry_date FROM ' + table)).rows).toEqual([{ entry_date: '2026-12-01' }])
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: type === 'income' ? 40 : -25 })
})

it('reopens a deleted tip for one new review', async () => {
  const { id, jar } = await review('income')
  await queryAs(db, { role: 'authenticated', userId: ANN }, 'SELECT delete_income_entry(id, $1) FROM income_entries', [ANN])
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: 0 })
  expect(await stored()).toMatchObject([{ review_status: 'needs_review' }])
  await db.query('SELECT assign_plaid_income_to_buckets($1, $2, $3)', [ANN, id, { [jar]: 40 }])
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: 40 })
  expect((await db.query('SELECT amount FROM plaid_transaction_allocations')).rows).toEqual([{ amount: 40 }])
})

const reconnect = async (rows: object[]) => {
  await queryAs(db, { role: 'authenticated', userId: ANN }, 'DELETE FROM plaid_items WHERE user_id = $1', [ANN])
  expect(await stored()).toEqual([])
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: -25 })
  await db.query("INSERT INTO plaid_items (user_id, plaid_item_id, access_token) VALUES ($1, 'new', 'fake')", [ANN])
  plaid.transactionsSync.mockResolvedValueOnce(page(rows))
  expect((await sync()).status).toBe(200)
}

it('keeps only the same expense reviewed on reconnect, including on a later void', async () => {
  const { jar } = await review('expense')
  await reconnect([transaction('pending-1', { pending: true }), transaction('different', {})])
  await db.query("SELECT assign_plaid_expense_to_bucket($1, id, $2) FROM plaid_transactions WHERE review_status = 'needs_review'", [ANN, jar])
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: -50 })
  plaid.transactionsSync.mockResolvedValueOnce(page([], ['pending-1']))
  expect((await sync()).status).toBe(200)
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: -25 })
})

it('reopens a changed posting on reconnect and restores the original debit', async () => {
  await review('expense')
  await reconnect([transaction('posted', { amount: 30, pending_transaction_id: 'pending-1' })])
  expect(await stored()).toMatchObject([{ review_status: 'needs_review' }])
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: 0 })
})

it('rolls a void back if the linked entry cannot be removed', async () => {
  await review('income')
  await db.exec(`
    CREATE FUNCTION refuse_delete() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'blocked deletion'; END; $$;
    CREATE TRIGGER refuse_delete BEFORE DELETE ON income_entries FOR EACH ROW EXECUTE FUNCTION refuse_delete();
  `)
  await expect(queryAs(db, { role: 'authenticated', userId: ANN },
    'DELETE FROM plaid_transactions WHERE user_id = $1', [ANN])).rejects.toThrow('blocked deletion')
  expect(await stored()).toMatchObject([{ review_status: 'assigned' }])
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: 40 })
  expect((await db.query('SELECT amount FROM plaid_transaction_allocations')).rows).toEqual([{ amount: 40 }])
})

it('keeps disconnected tips private and forgets the link when the tip is deleted', async () => {
  await review('income')
  const ann = { role: 'authenticated', userId: ANN } as const
  await queryAs(db, ann, 'DELETE FROM plaid_items WHERE user_id = $1', [ANN])
  const links = 'SELECT transaction_id FROM disconnected_reviews'
  expect(await queryAs(db, ann, links)).toHaveLength(1)
  expect(await queryAs(db, { role: 'authenticated', userId: BOB }, links)).toEqual([])
  await queryAs(db, ann, 'SELECT delete_income_entry(id, $1) FROM income_entries', [ANN])
  expect(await queryAs(db, ann, links)).toEqual([])
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: 0 })
})

const feed = async (added: object[], removed: string[] = []) => {
  plaid.transactionsSync.mockResolvedValueOnce(page(added, removed))
  expect((await sync()).status).toBe(200)
}

const sharedTip = async () => {
  const { jar } = await review('income')
  await feed([transaction('posted', { amount: -40, pending_transaction_id: 'pending-1' })])
  const refs = (await db.query<{ income_entry_id: string }>('SELECT income_entry_id FROM plaid_transactions')).rows
  expect(refs).toHaveLength(2)
  expect(refs[0].income_entry_id).toBeTruthy()
  expect(refs[0].income_entry_id).toBe(refs[1].income_entry_id)
  return jar
}

it.each([
  { order: 'together', first: ['pending-1', 'posted'], second: [] },
  { order: 'pending first', first: ['pending-1'], second: ['posted'] },
  { order: 'posted first', first: ['posted'], second: ['pending-1'] },
])('removes both references to the same tip $order without stopping sync', async ({ first, second }) => {
  await sharedTip()
  await feed([], first)
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: second.length ? 40 : 0 })
  await feed([], second)
  await feed([], ['pending-1', 'posted'])
  expect(await stored()).toEqual([])
  expect((await db.query('SELECT id FROM income_entries')).rows).toEqual([])
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: 0 })
})

it('also reverses a shared expense only once', async () => {
  await review('expense')
  await feed([transaction('posted', { pending_transaction_id: 'pending-1' })])
  await feed([], ['pending-1', 'posted'])
  await feed([])
  expect((await db.query('SELECT id FROM expenses')).rows).toEqual([])
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: 0 })
})

const reconnectBank = async (item: string) => {
  await queryAs(db, { role: 'authenticated', userId: ANN }, 'DELETE FROM plaid_items WHERE user_id = $1', [ANN])
  await db.query("INSERT INTO plaid_items (user_id, plaid_item_id, access_token) VALUES ($1, $2, 'fake')", [ANN, item])
}

const disconnectSharedTip = async () => {
  const jar = await sharedTip()
  await reconnectBank('new')
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: 40 })
  return jar
}

it.each(['posted', 'replacement'])('reconnects a shared tip as %s via its pending ID without a second deposit', async id => {
  const jar = await disconnectSharedTip()
  const added = [transaction(id, { amount: -40, pending_transaction_id: 'pending-1' })]
  await feed(added)
  await feed(added)
  await db.query(`SELECT assign_plaid_income_to_buckets($1, id, $2)
    FROM plaid_transactions WHERE review_status = 'needs_review'`, [ANN, { [jar]: 40 }])
  expect((await db.query('SELECT amount FROM income_entries')).rows).toEqual([{ amount: 40 }])
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: 40 })
  expect((await db.query('SELECT transaction_id FROM disconnected_reviews')).rows).toEqual([])
  await feed([], [id])
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: 0 })
})

it('keeps a distinct deposit reviewable alongside the original after reconnect', async () => {
  await disconnectSharedTip()
  await feed([transaction('different', { amount: -40 }), transaction('posted', { amount: -40, pending_transaction_id: 'pending-1' })])
  expect(await stored()).toEqual(expect.arrayContaining([
    expect.objectContaining({ plaid_transaction_id: 'different', review_status: 'needs_review' }),
    expect.objectContaining({ plaid_transaction_id: 'posted', review_status: 'assigned' }),
  ]))
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: 40 })
})

it('restores both known rows of the first feed', async () => {
  await disconnectSharedTip()
  const pending = 'pending-1'
  const posted = 'posted'
  await feed([
    transaction(posted, { amount: -40, pending_transaction_id: pending }),
    transaction(pending, { amount: -40, pending: true, date: '2026-11-30' }),
  ])
  expect(await stored()).toEqual(Array(2).fill(expect.objectContaining({ review_status: 'assigned' })))
  await feed([], [pending])
  expect((await db.query('SELECT amount FROM income_entries')).rows).toEqual([{ amount: 40 }])
  expect(await jarBalances(db, ANN)).toEqual({ Supplies: 40 })
})

const tip = (id: string, extra: object = {}) => transaction(id, { amount: -40, name: 'Square', ...extra })

const reconnectWithReviewedTip = async (twoTips: boolean) => {
  const rent = await addJar(db, ANN, 'Rent', 0)
  await feed(twoTips ? [tip('A'), tip('B')] : [tip('A')], ['pending-1'])
  await queryAs(db, { role: 'authenticated', userId: ANN },
    "SELECT assign_plaid_income_to_buckets($1, id, $2) FROM plaid_transactions WHERE plaid_transaction_id = 'A'",
    [ANN, { [rent]: 40 }])
  const { rows: [entry] } = await db.query<{ id: string }>('SELECT id FROM income_entries')
  await reconnectBank('second')
  return entry.id
}

it.each([
  { scenario: 'one page', added: [tip('newA'), tip('newB')] },
  { scenario: 'two pages', firstPage: [tip('newB')], added: [tip('newA')] },
  { scenario: 'separate syncs', added: [tip('newB')], later: [tip('newA')] },
  { scenario: 'renamed tip', added: [tip('newA', { name: 'Square Inc' }), tip('newB')] },
  { scenario: 'redated tip', added: [tip('newA', { date: '2026-12-02' }), tip('newB')] },
  { scenario: 'only the unreviewed tip returns', added: [tip('newB')] },
  { scenario: 'only the reviewed tip returns', added: [tip('newA')] },
  { scenario: 'both IDs change', added: [tip('newA', { pending_transaction_id: 'newPending' })] },
  { scenario: 'another bank reuses the account reference', twoTips: false, added: [tip('otherBank')] },
])('keeps new transaction IDs separate from the reviewed tip: $scenario', async ({
  added, firstPage = [], later = [], twoTips = true,
}) => {
  const entry = await reconnectWithReviewedTip(twoTips)
  if (firstPage.length) {
    const first = page(firstPage)
    first.data.has_more = true
    plaid.transactionsSync.mockResolvedValueOnce(first)
  }
  await feed(added)
  if (later.length) await feed(later)

  const ids = [...firstPage, ...added, ...later].map(t => t.transaction_id).sort()
  const { rows } = await db.query('SELECT plaid_transaction_id, review_status, income_entry_id FROM plaid_transactions ORDER BY 1')
  expect(rows).toEqual(ids.map(id => ({
    plaid_transaction_id: id, review_status: 'needs_review', income_entry_id: null,
  })))
  const voided = ids.includes('newB') ? 'newB' : ids[0]
  await feed([], [voided])
  expect(await stored()).toEqual(ids.filter(id => id !== voided).map(id => ({
    plaid_transaction_id: id, review_status: 'needs_review', expense_id: null,
  })))
  expect((await db.query('SELECT id, amount FROM income_entries')).rows).toEqual([{ id: entry, amount: 40 }])
  expect((await db.query('SELECT transaction_id, income_entry_id FROM disconnected_reviews')).rows)
    .toEqual([{ transaction_id: 'A', income_entry_id: entry }])
  expect(await jarBalances(db, ANN)).toEqual({ Rent: 40 })
})

it('restores a known review through two reconnects and reverses the shared entry once', async () => {
  const entry = await reconnectWithReviewedTip(false)
  await feed([tip('P', { pending: true }), tip('A')])
  expect((await db.query('SELECT plaid_transaction_id, review_status FROM plaid_transactions ORDER BY 1')).rows).toEqual([
    { plaid_transaction_id: 'A', review_status: 'assigned' },
    { plaid_transaction_id: 'P', review_status: 'needs_review' },
  ])
  const posted = tip('C', { pending_transaction_id: 'A' })
  await feed([posted])
  await reconnectBank('third')
  expect((await db.query('SELECT transaction_id FROM disconnected_reviews')).rows).toHaveLength(2)
  await feed([posted])
  expect((await db.query('SELECT review_status, income_entry_id FROM plaid_transactions')).rows)
    .toEqual([{ review_status: 'assigned', income_entry_id: entry }])
  expect(await jarBalances(db, ANN)).toEqual({ Rent: 40 })
  await feed([tip('A')])
  await feed([], ['A', 'C'])
  expect(await stored()).toEqual([])
  expect(await jarBalances(db, ANN)).toEqual({ Rent: 0 })
})

it.each([25, 30])('keeps Ignore on posting only for the reviewed amount (%s)', async amount => {
  await db.exec("UPDATE plaid_transactions SET review_status = 'ignored'")
  plaid.transactionsSync.mockResolvedValueOnce(page([transaction('posted-1', {
    amount, pending_transaction_id: 'pending-1',
  })], ['pending-1']))
  expect((await sync()).status).toBe(200)
  expect(await stored()).toEqual([{
    plaid_transaction_id: 'posted-1', review_status: amount === 25 ? 'ignored' : 'needs_review', expense_id: null,
  }])
})
