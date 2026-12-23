import type { PGlite } from '@electric-sql/pglite'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ANN, BOB, addJar, createDatabase, type Caller } from './helpers/db'
import { fakeSupabase } from './helpers/supabase'

let db: PGlite
let caller: Caller
const generate = vi.fn()
const admin = vi.fn()
vi.mock('@/lib/admin', () => ({ isCoachAdmin: admin }))
const insights = {
  weekly_recap: { title: 'Your week', body: 'A steady week' },
  jar_recommendation: { title: 'Your jars', body: 'Keep it up' },
}

vi.mock('@/lib/supabase/server', () => ({ createClient: () => fakeSupabase(db, caller) }))
vi.mock('@/lib/coach-ai', () => ({
  isCoachGatewayConfigured: () => true,
  generateCoachText: generate,
  coachAIErrorMessage: () => 'Unavailable',
}))

const { POST } = await import('@/app/api/coach/generate/route')
const refresh = (body?: object, timeZone = 'UTC') => POST(new NextRequest('https://tipjars.test/api/coach/generate', {
  method: 'POST', headers: { 'X-Time-Zone': timeZone }, body: JSON.stringify(body),
}))

beforeEach(async () => {
  db = await createDatabase()
  await db.exec("SET timezone = 'UTC'")
  caller = { role: 'authenticated', userId: ANN }
  admin.mockReturnValue(false)
  generate.mockReset().mockResolvedValue({ text: JSON.stringify(insights), model: 'test' })
})

afterEach(async () => {
  vi.useRealTimers()
  await db.close()
})

it('returns insights for a free account on a bodyless refresh', async () => {
  const response = await refresh()
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ insights, model: 'test' })
  expect(generate).toHaveBeenCalledWith(expect.objectContaining({
    userId: ANN, prompt: expect.stringContaining('No income data yet.'),
  }))
})

it('uses the signed-in profile, jars and twelve weeks of activity for every caller', async () => {
  await addJar(db, ANN, 'Supplies', 100)
  const fixed = await addJar(db, ANN, 'Chair', 0)
  await db.query('UPDATE bucket_configs SET target_amount = 75 WHERE id = $1', [fixed])
  await addJar(db, BOB, 'Travel', 100)
  await db.query(`INSERT INTO income_entries (user_id, amount, entry_date) VALUES
    ($1, 20, current_date), ($1, 30, current_date), ($1, 10, current_date - 7),
    ($1, 444, current_date - 90), ($2, 555, current_date)`, [ANN, BOB])
  await db.query('INSERT INTO expenses (user_id, amount) VALUES ($1, 15), ($2, 777)', [ANN, BOB])

  const response = await refresh({ prompt: 'sample', userId: BOB })
  expect(response.status).toBe(200)
  const { prompt, userId } = generate.mock.calls[0][0]
  expect(userId).toBe(ANN)
  expect(prompt).toContain("User's name: Ann.")
  expect(prompt).toContain('Supplies: 100%')
  expect(prompt).toContain('Chair: $75 fixed')
  expect(prompt).toContain('Supplies: $504.00')
  expect(prompt).toContain('$50.00 (2 entries)')
  expect(prompt).toContain('$15.00')
  expect(prompt).toContain('THIS WEEK: $50.00 | 4-WEEK AVG: $30.00/week')
  expect(prompt).not.toMatch(/sample|Travel|555|777|444/)
  expect((await refresh()).status).toBe(200)
  expect(generate.mock.calls[1][0].prompt).toBe(prompt)
})

it('counts 20 refreshes per free account per UTC day independently of saved insights and chat', async () => {
  await db.query(`INSERT INTO coach_messages (user_id, role, content, created_at) VALUES
    ($1, 'system', 'insight_refresh', current_date - interval '1 second'),
    ($1, 'user', 'insight_refresh', now()), ($1, 'system', 'other', now())`, [ANN])
  for (let n = 0; n < 20; n++) expect((await refresh({ prompt: 'sample' })).status).toBe(200)
  const limited = await refresh(undefined, 'America/Los_Angeles')
  expect(limited.status).toBe(429)
  expect((await limited.json()).error).toMatch(/20.*midnight UTC/)
  expect(generate).toHaveBeenCalledTimes(20)

  caller = { role: 'authenticated', userId: BOB }
  expect((await refresh()).status).toBe(200)
  expect(generate).toHaveBeenCalledTimes(21)
})

it('keeps parallel free refreshes within the daily limit', async () => {
  const responses = await Promise.all(Array.from({ length: 40 }, () => refresh()))
  const accepted = responses.filter(r => r.status === 200).length
  expect(accepted).toBeLessThanOrEqual(20)
  expect(generate).toHaveBeenCalledTimes(accepted)
  expect(responses.filter(r => r.status === 429)).toHaveLength(40 - accepted)
  expect((await db.query('SELECT count(id)::int AS attempts FROM coach_messages')).rows).toEqual([{ attempts: 40 }])
})

it('counts attempted refreshes until midnight UTC', async () => {
  await db.query(`INSERT INTO coach_messages (user_id, role, content)
    SELECT $1, 'system', 'insight_refresh' FROM generate_series(1, 19)`, [ANN])
  generate.mockResolvedValueOnce({ text: '', model: 'test' })
  expect((await refresh()).status).toBe(502)
  expect((await refresh()).status).toBe(429)
  expect(generate).toHaveBeenCalledTimes(1)

  await db.exec("UPDATE coach_messages SET created_at = current_date - interval '1 second'")
  expect((await refresh()).status).toBe(200)
  expect(generate).toHaveBeenCalledTimes(2)
})

it('requires a signed-in account', async () => {
  caller = { role: 'anon' }
  expect((await refresh()).status).toBe(401)
  expect(generate).not.toHaveBeenCalled()
})

it('returns a temporary error when the daily count is unavailable', async () => {
  await db.exec('REVOKE SELECT ON coach_messages FROM authenticated')
  expect((await refresh({ prompt: 'sample' })).status).toBe(503)
  expect(generate).not.toHaveBeenCalled()
})

it.each(['active', 'trialing', 'admin'])('keeps %s refreshes unlimited and unmetered', async (plan) => {
  if (plan === 'admin') admin.mockReturnValue(true)
  else await db.query('INSERT INTO subscriptions (user_id, status) VALUES ($1, $2)', [ANN, plan])
  await db.query(`INSERT INTO coach_messages (user_id, role, content)
    SELECT $1, 'system', 'insight_refresh' FROM generate_series(1, 20)`, [ANN])
  expect((await refresh()).status).toBe(200)
  expect(generate).toHaveBeenCalledOnce()
  expect((await db.query('SELECT count(id)::int AS used FROM coach_messages')).rows).toEqual([{ used: 20 }])
})

it('shows a retry message when recording a free refresh fails', async () => {
  await db.exec('REVOKE INSERT ON coach_messages FROM authenticated')
  const response = await refresh()
  expect(response.status).toBe(503)
  expect((await response.json()).error).toMatch(/try again/i)
  expect(generate).not.toHaveBeenCalled()
})

it('starts the week on local Sunday and uses the local month', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-01T06:30:00Z'))
  await db.query("INSERT INTO income_entries (user_id, amount, entry_date) VALUES ($1, 45, '2026-10-31')", [ANN])
  expect((await refresh(undefined, 'America/Los_Angeles')).status).toBe(200)
  expect(generate.mock.calls[0][0].prompt).toContain('THIS WEEK: $45.00 | 4-WEEK AVG: $45.00/week | MONTH: October')
  expect((await refresh()).status).toBe(200)
  expect(generate.mock.calls[1][0].prompt).toContain('THIS WEEK: $0.00 | 4-WEEK AVG: $45.00/week | MONTH: November')
})
