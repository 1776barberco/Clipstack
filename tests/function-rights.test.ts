import type { PGlite } from '@electric-sql/pglite'
import { beforeEach, describe, expect, it } from 'vitest'
import { ANN, addJar, createDatabase, jarBalances, queryAs, type Caller } from './helpers/db'

let db: PGlite
let jar: string
let account: string

const ann: Caller = { role: 'authenticated', userId: ANN }
const count = async (table: string) => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n
const accountBalance = async () => (await db.query<{ b: number }>('SELECT current_balance AS b FROM bank_accounts WHERE id = $1', [account])).rows[0].b

beforeEach(async () => {
  db = await createDatabase()
  jar = await addJar(db, ANN, 'Rent', 100)
  account = (await db.query<{ id: string }>(
    `INSERT INTO bank_accounts (user_id, name, starting_balance, current_balance) VALUES ($1, 'Checking', 500, 500) RETURNING id`, [ANN])).rows[0].id
  await queryAs(db, ann, 'INSERT INTO income_entries (user_id, amount, account_id) VALUES ($1, 100, $2)', [ANN, account])
})

it("runs every function with the caller's rights", async () => {
  const { rows } = await db.query(`SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prosecdef`)
  expect(rows).toEqual([])
})

it('grants the app functions to signed-in users and the service role only', async () => {
  const { rows } = await db.query(`
    SELECT DISTINCT has_function_privilege('anon', oid, 'EXECUTE') AS anon,
      has_function_privilege('authenticated', oid, 'EXECUTE') AS authenticated,
      has_function_privilege('service_role', oid, 'EXECUTE') AS service_role
    FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace AND prolang = (SELECT oid FROM pg_language WHERE lanname = 'plpgsql') AND prorettype <> 'trigger'::regtype`)
  expect(rows).toEqual([{ anon: false, authenticated: true, service_role: true }])
})

it('keeps the weekly summary views internal', async () => {
  const { rows } = await db.query(`
    SELECT DISTINCT has_table_privilege('anon', oid, 'SELECT') AS anon, has_table_privilege('authenticated', oid, 'SELECT') AS authenticated
    FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'm'`)
  expect(rows).toEqual([{ anon: false, authenticated: false }])
})

it('leaves streaks and milestones to the app on a fresh database', async () => {
  const { rows } = await db.query(`
    SELECT to_regprocedure('public.update_user_streak(uuid)') AS streak,
      to_regclass('public.milestone_events') AS milestones,
      EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'profiles'
          AND column_name IN ('current_streak', 'longest_streak', 'last_streak_week')) AS columns`)
  expect(rows).toEqual([{ streak: null, milestones: null, columns: false }])
})

describe('a signed-in user', () => {
  it('has income split into jars and added to the bank balance', async () => {
    expect(await jarBalances(db, ANN)).toEqual({ Rent: 100 })
    expect(await accountBalance()).toBe(600)
  })

  it('can log and delete an expense and delete income', async () => {
    const [expense] = await queryAs<{ id: string }>(db, ann,
      'INSERT INTO expenses (user_id, bucket_id, amount, account_id) VALUES ($1, $2, 30, $3) RETURNING id', [ANN, jar, account])
    expect(await accountBalance()).toBe(570)
    await queryAs(db, ann, 'SELECT delete_expense_entry($1, $2)', [expense.id, ANN])
    const [income] = await queryAs<{ id: string }>(db, ann, 'SELECT id FROM income_entries')
    await queryAs(db, ann, 'SELECT delete_income_entry($1, $2)', [income.id, ANN])
    expect(await accountBalance()).toBe(500)
    expect(await jarBalances(db, ANN)).toEqual({ Rent: 0 })
  })

  it('can clear the whole history', async () => {
    await queryAs(db, ann, 'SELECT clear_user_transaction_history($1)', [ANN])
    expect(await count('income_entries')).toBe(0)
    expect(await accountBalance()).toBe(500)
  })

  it('can add, edit, pay and skip bills', async () => {
    const add = async (name: string) => (await queryAs<{ id: string; linked_bucket_id: string }>(db, ann,
      `INSERT INTO upcoming_bills (user_id, name, amount, due_date, is_recurring, recurring_interval) VALUES ($1, $2, 40, '2026-12-28', true, 'monthly') RETURNING id, linked_bucket_id`, [ANN, name]))[0]
    const phone = await add('Phone')
    const gym = await add('Gym')
    await queryAs(db, ann, 'UPDATE upcoming_bills SET amount = 45 WHERE id = $1', [phone.id])
    expect((await db.query('SELECT target_amount FROM bucket_configs WHERE id = $1', [phone.linked_bucket_id])).rows).toEqual([{ target_amount: 45 }])
    await queryAs(db, ann, 'SELECT mark_bill_paid($1, $2, $3, $4)', [phone.id, ANN, jar, 'Phone'])
    await queryAs(db, ann, 'SELECT skip_bill($1, $2)', [gym.id, ANN])
    expect((await db.query('SELECT amount FROM expenses')).rows).toEqual([{ amount: 45 }])
    expect(await jarBalances(db, ANN)).toMatchObject({ Rent: 55 })
  })

  it('can pay a recurring jar', async () => {
    await queryAs(db, ann, `UPDATE bucket_configs SET is_recurring = true, recurring_interval = 'weekly', due_date = '2026-12-28' WHERE id = $1`, [jar])
    await queryAs(db, ann, 'SELECT advance_jar_due_date($1, $2)', [jar, ANN])
    expect(await jarBalances(db, ANN)).toEqual({ Rent: 0 })
  })

  it('can assign bank transactions', async () => {
    const rows = await queryAs<{ id: string; amount: number }>(db, ann, `
      WITH item AS (INSERT INTO plaid_items (user_id, plaid_item_id, access_token) VALUES ($1, 'item', 'fake') RETURNING id, user_id)
      SELECT id, 0 AS amount FROM item`, [ANN])
    await queryAs(db, ann, `INSERT INTO plaid_accounts (user_id, plaid_item_id, plaid_account_id, name) VALUES ($1, $2, 'account', 'Checking')`, [ANN, rows[0].id])
    const transactions = await queryAs<{ id: string }>(db, ann, `
      INSERT INTO plaid_transactions (user_id, plaid_item_id, plaid_account_id, plaid_transaction_id, name, amount, date, transaction_type)
      SELECT $1, plaid_item_id, id, t.name, t.name, t.amount, '2026-12-01', t.type
      FROM plaid_accounts, (VALUES ('tips', -60, 'income'), ('shop', 20, 'expense')) AS t(name, amount, type) RETURNING id`, [ANN])
    await queryAs(db, ann, 'SELECT assign_plaid_income_to_buckets($1, $2, $3)', [ANN, transactions[0].id, JSON.stringify({ [jar]: 60 })])
    await queryAs(db, ann, 'SELECT assign_plaid_expense_to_bucket($1, $2, $3)', [ANN, transactions[1].id, jar])
    expect((await db.query('SELECT review_status FROM plaid_transactions')).rows).toEqual([{ review_status: 'assigned' }, { review_status: 'assigned' }])
    expect((await db.query('SELECT amount FROM expenses')).rows).toEqual([{ amount: 20 }])
  })

  it('can read the score', async () => {
    expect(await queryAs(db, ann, 'SELECT get_stability_score($1) AS score', [ANN])).toEqual([{ score: 50 }])
  })
})

it('keeps a removed jar’s expense unassigned and reverses it only on expense deletion', async () => {
  const [expense] = await queryAs<{ id: string }>(db, ann,
    'INSERT INTO expenses (user_id, bucket_id, amount, account_id) VALUES ($1, $2, 25, $3) RETURNING id', [ANN, jar, account])
  expect(await accountBalance()).toBe(575)
  await queryAs(db, ann, 'DELETE FROM bucket_configs WHERE id = $1', [jar])
  expect(await accountBalance()).toBe(575)
  expect(await queryAs(db, ann, 'SELECT id, bucket_id, amount FROM expenses')).toEqual([
    { id: expense.id, bucket_id: null, amount: 25 },
  ])
  expect(await jarBalances(db, ANN)).toEqual({})
  await queryAs(db, ann, 'SELECT delete_expense_entry($1, $2)', [expense.id, ANN])
  expect(await accountBalance()).toBe(600)
  expect(await count('expenses')).toBe(0)
})
