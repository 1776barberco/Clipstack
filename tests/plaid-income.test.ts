import { beforeEach, expect, it } from 'vitest'
import type { PGlite } from '@electric-sql/pglite'
import { ANN, addJar, createDatabase, jarBalances, queryAs } from './helpers/db'

let db: PGlite
let essentials: string
let taxes: string

beforeEach(async () => {
  db = await createDatabase()
  essentials = await addJar(db, ANN, 'Essentials', 60, 2)
  taxes = await addJar(db, ANN, 'Taxes', 40, 1)
})

async function importIncome(amount: number) {
  const { rows } = await db.query<{ id: string }>(`
    WITH item AS (INSERT INTO plaid_items (user_id, plaid_item_id, access_token) VALUES ($1, 'item', 'fake') RETURNING id),
    account AS (INSERT INTO plaid_accounts (user_id, plaid_item_id, plaid_account_id, name) SELECT $1, id, 'account', 'Checking' FROM item RETURNING id, plaid_item_id)
    INSERT INTO plaid_transactions (user_id, plaid_item_id, plaid_account_id, plaid_transaction_id, name, amount, date, transaction_type)
    SELECT $1, plaid_item_id, id, 'payout', 'Payout', $2, '2026-12-01', 'income' FROM account RETURNING id`, [ANN, -amount])
  return rows[0].id
}

const assign = (transactionId: string, allocations: Record<string, number>) =>
  queryAs(db, { role: 'authenticated', userId: ANN }, 'SELECT assign_plaid_income_to_buckets($1, $2, $3)', [ANN, transactionId, allocations])

it('puts imported income into the chosen jars once', async () => {
  await assign(await importIncome(100), { [essentials]: 30, [taxes]: 70 })

  expect(await jarBalances(db, ANN)).toEqual({ Essentials: 30, Taxes: 70 })
  expect((await db.query('SELECT amount FROM income_entries')).rows).toEqual([{ amount: 100 }])
})

it('refuses to assign the same transaction twice', async () => {
  const transactionId = await importIncome(100)
  await assign(transactionId, { [essentials]: 100 })

  await expect(assign(transactionId, { [essentials]: 100 })).rejects.toThrow('already assigned')
  expect(await jarBalances(db, ANN)).toEqual({ Essentials: 100, Taxes: 0 })
})

it('still splits income that is logged by hand by jar percentage', async () => {
  await queryAs(db, { role: 'authenticated', userId: ANN }, 'INSERT INTO income_entries (user_id, amount) VALUES ($1, 50)', [ANN])

  expect(await jarBalances(db, ANN)).toEqual({ Essentials: 30, Taxes: 20 })
})
