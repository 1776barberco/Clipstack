import { beforeEach, describe, expect, it } from 'vitest'
import type { PGlite } from '@electric-sql/pglite'
import { splitIncomeManually } from '@/lib/income-split'
import { ANN, BOB, addJar, createDatabase, jarBalances, queryAs } from './helpers/db'
import { fakeSupabase } from './helpers/supabase'

let db: PGlite
let rent: string
let incomeId: string

beforeEach(async () => {
  db = await createDatabase()
  rent = await addJar(db, ANN, 'Rent', 0, 5)
  await db.query('UPDATE bucket_configs SET target_amount = 100 WHERE id = $1', [rent])
  await addJar(db, ANN, 'Spending', 100)
  const rows = await queryAs<{ id: string }>(
    db,
    { role: 'authenticated', userId: ANN },
    'INSERT INTO income_entries (user_id, amount) VALUES ($1, 80) RETURNING id',
    [ANN]
  )
  incomeId = rows[0].id
})

const client = (userId: string) =>
  fakeSupabase(db, { role: 'authenticated', userId }) as unknown as Parameters<typeof splitIncomeManually>[0]

describe('splitting income by hand', () => {
  it('replaces the automatic split', async () => {
    expect((await splitIncomeManually(client(ANN), incomeId, { [rent]: 50 })).error).toBeNull()
    expect(await jarBalances(db, ANN)).toEqual({ Rent: 50, Spending: 30 })
  })

  it('gives the same result when it is sent twice', async () => {
    await splitIncomeManually(client(ANN), incomeId, { [rent]: 50 })
    await splitIncomeManually(client(ANN), incomeId, { [rent]: 50 })
    expect(await jarBalances(db, ANN)).toEqual({ Rent: 50, Spending: 30 })
  })

  it('keeps the automatic split and reports the error when the new split fails', async () => {
    const { error } = await splitIncomeManually(client(ANN), incomeId, { 'not-a-jar': 50 })

    expect(await jarBalances(db, ANN)).toEqual({ Rent: 0, Spending: 80 })
    expect(error).not.toBeNull()
  })

  it("does not touch another user's income", async () => {
    const { error } = await splitIncomeManually(client(BOB), incomeId, { [rent]: 80 })

    expect(await jarBalances(db, ANN)).toEqual({ Rent: 0, Spending: 80 })
    expect(error?.message).toContain('not found')
  })
})
