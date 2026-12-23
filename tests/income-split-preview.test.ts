import { randomUUID } from 'node:crypto'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { IncomeSplitStep } from '@/components/IncomeSplitStep'
import { ANN, createDatabase } from './helpers/db'

const OLDER = '2026-01-01T00:00:00+00:00'
const NEWER = '2026-02-01T00:00:00+00:00'
const FIRST_ID = '00000000-0000-4000-8000-000000000001'
const LAST_ID = 'ffffffff-0000-4000-8000-000000000001'

it.each([
  { amount: 30, fixed: 10, jars: [[33.33, 1, OLDER], [33.33, 1, NEWER], [33.33, 0, OLDER]] },
  { amount: 20, fixed: 0, jars: [[33.33, 0, NEWER], [33.33, 5, NEWER], [33.33, 5, OLDER]] },
  { amount: 10.02, fixed: 0, jars: [[25, 0, OLDER], [25, 0, OLDER], [25, 0, OLDER], [25, 0, OLDER]] },
  { amount: 0.05, fixed: 0, jars: [[12.5, 3, OLDER], [37.5, 2, OLDER], [50, 1, OLDER]] },
  { amount: 0.01, fixed: 0, jars: [[50, 0, '2026-01-01T00:00:00.0009+00:00', FIRST_ID], [50, 0, '2026-01-01T00:00:00.0001+00:00', LAST_ID]] },
  { amount: 0.03, fixed: 0, jars: [[50, 0, '2026-01-01T00:00:00.5+00:00', FIRST_ID], [50, 0, OLDER, LAST_ID]] },
  { amount: 1234.57, fixed: 200.11, jars: [[7.77, 0, OLDER], [61.1, 9, OLDER], [3.02, 4, OLDER], [28.11, 4, NEWER]] },
])('shows the amounts that will be saved: $amount', async ({ amount, fixed, jars }) => {
  const db = await createDatabase()
  const shown = []
  for (const [index, [percentage, priority, createdAt, jarId = randomUUID()]] of jars.entries()) {
    const { rows: [{ id }] } = await db.query<{ id: string }>(
      'INSERT INTO bucket_configs (user_id, name, percentage, priority, created_at, id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
      [ANN, `Jar${index}`, percentage, priority, createdAt, jarId])
    shown.push({ id, name: `Jar${index}`, color: '#000', percentage: Number(percentage), priority: Number(priority), created_at: String(createdAt) })
  }
  const { rows: [{ id: rent }] } = await db.query<{ id: string }>(`INSERT INTO bucket_configs (user_id, name, percentage, target_amount) VALUES ($1, 'Rent', 0, 500) RETURNING id`, [ANN])
  await db.query('SELECT allocate_income_to_buckets($1, NULL, $2, $3)', [ANN, amount, JSON.stringify(fixed ? { [rent]: fixed } : {})])
  const saved = (await db.query<{ name: string; amount: number }>(`
    SELECT b.name, coalesce(sum(t.amount), 0) AS amount FROM bucket_configs b LEFT JOIN bucket_transactions t ON t.bucket_id = b.id
    WHERE b.name LIKE 'Jar%' GROUP BY 1 ORDER BY 1`)).rows

  const html = renderToStaticMarkup(
    createElement(IncomeSplitStep, {
      amount,
      percentageJars: shown,
      fixedJars: fixed ? [{ id: rent, name: 'Rent', color: '#000', target_amount: fixed }] : [],
      onConfirm: () => undefined,
      onBack: () => undefined,
      loading: false,
    })
  )
  const preview = [...html.matchAll(/>(Jar\d)<.*?tabular-nums">\$([\d.]+)</g)].map(([, name, value]) => ({ name, amount: Number(value) }))

  expect(preview.sort((a, b) => a.name.localeCompare(b.name))).toEqual(saved)
})
