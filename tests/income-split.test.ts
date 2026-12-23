import { expect, it } from 'vitest'
import { ANN, addJar, createDatabase, jarBalances, queryAs } from './helpers/db'

async function logIncome(percentages: number[], amounts: number[]) {
  const db = await createDatabase()
  for (const [index, percentage] of percentages.entries()) await addJar(db, ANN, `Jar ${index + 1}`, percentage, 10 - index)
  for (const amount of amounts) {
    await queryAs(db, { role: 'authenticated', userId: ANN }, 'INSERT INTO income_entries (user_id, amount) VALUES ($1, $2)', [ANN, amount])
  }
  return jarBalances(db, ANN)
}

const cents = (balances: Record<string, number>) =>
  Object.values(balances).reduce((sum, balance) => sum + Math.round(balance * 100), 0)

it.each([
  [[33.33, 33.33, 33.33], 20],
  [[33.33, 33.33, 33.33], 10],
  [[25, 25, 25, 25], 10.02],
  [[50, 50], 0.01],
  [[50, 25, 15, 10], 18.37],
])('jars at %j receive exactly the $%d that was logged', async (percentages, amount) => {
  const balances = await logIncome(percentages, [amount])

  expect(cents(balances)).toBe(Math.round(amount * 100))
  const total = percentages.reduce((sum, percentage) => sum + percentage, 0)
  percentages.forEach((percentage, index) => {
    expect(Math.abs(balances[`Jar ${index + 1}`] - (amount * percentage) / total)).toBeLessThanOrEqual(0.01)
  })
})

it('does not drift over many tips', async () => {
  expect(cents(await logIncome([33.33, 33.33, 33.33], Array(30).fill(20)))).toBe(60_000)
})

it('keeps manual amounts for fixed jars and splits the rest', async () => {
  const db = await createDatabase()
  const rent = await addJar(db, ANN, 'Rent', 0, 5)
  await db.query('UPDATE bucket_configs SET target_amount = 100 WHERE id = $1', [rent])
  for (const name of ['A', 'B', 'C']) await addJar(db, ANN, name, 10)
  await queryAs(db, { role: 'authenticated', userId: ANN }, 'SELECT allocate_income_to_buckets($1, NULL, 30, $2)', [ANN, { [rent]: 10 }])

  const balances = await jarBalances(db, ANN)
  expect(balances.Rent).toBe(10)
  expect(cents(balances)).toBe(3000)
})
