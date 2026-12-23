import { beforeEach, expect, it } from 'vitest'
import type { PGlite } from '@electric-sql/pglite'
import { ANN, createDatabase, queryAs } from './helpers/db'

let db: PGlite
let billId: string

beforeEach(async () => {
  db = await createDatabase()
  const { rows } = await db.query<{ id: string }>(`
    INSERT INTO upcoming_bills (user_id, name, amount, due_date, is_recurring, recurring_interval)
    VALUES ($1, 'Booth rent', 200, '2026-12-01', true, 'weekly') RETURNING id`, [ANN])
  billId = rows[0].id
})

const markPaid = () => queryAs(db, { role: 'authenticated', userId: ANN }, 'SELECT mark_bill_paid($1, $2)', [billId, ANN])

it('locks the bill before it checks that the bill is still unpaid', async () => {
  // The test database has one connection, so two overlapping payments cannot happen here.
  // Without this row lock both of them read "pending" and each one records an expense.
  const { rows } = await db.query<{ source: string }>(`SELECT prosrc AS source FROM pg_proc WHERE proname = 'mark_bill_paid'`)
  const read = rows[0].source.match(/SELECT \* INTO bill_record[^;]*;/)?.[0]

  expect(read).toContain('FOR UPDATE')
})

it('records one expense and one next bill', async () => {
  await markPaid()
  await expect(markPaid()).rejects.toThrow('already processed')

  expect((await db.query('SELECT amount FROM expenses')).rows).toEqual([{ amount: 200 }])
  expect((await db.query(`SELECT due_date FROM upcoming_bills WHERE status = 'pending'`)).rows).toEqual([{ due_date: '2026-12-08' }])
})
