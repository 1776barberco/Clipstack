import type { PGlite } from '@electric-sql/pglite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ANN, createDatabase } from './helpers/db'
import { fakeSupabase } from './helpers/supabase'

let db: PGlite
let remind: (request: Request) => Promise<Response>

vi.mock('https://deno.land/std@0.168.0/http/server.ts', () => ({ serve: (handler: typeof remind) => { remind = handler } }))
vi.mock('https://esm.sh/@supabase/supabase-js@2', () => ({ createClient: () => fakeSupabase(db, { role: 'service_role' }) }))

const FUNCTION = '../supabase/functions/daily-tracking-reminder/index.ts'

/** Runs the hourly job at 18:30 in Los Angeles on December 22, when it is December 23 in UTC. */
async function runAt1830() {
  const response = await remind(new Request('https://supabase.test', { method: 'POST', headers: { apikey: 'test-service-key' } }))
  expect(response.status).toBe(200)
  return (await db.query<{ type: string }>('SELECT type FROM notifications')).rows.map((row) => row.type)
}
const logIncome = (date: string) =>
  db.query(`INSERT INTO income_entries (user_id, amount, entry_date) VALUES ($1, 50, $2)`, [ANN, date])

beforeEach(async () => {
  vi.stubGlobal('Deno', { env: { get: (name: string) => name === 'SUPABASE_SERVICE_ROLE_KEY' ? 'test-service-key' : undefined } })
  await import(/* @vite-ignore */ FUNCTION)
  db = await createDatabase()
  await db.query(`INSERT INTO notification_preferences (user_id, daily_tracking_reminder, reminder_time, timezone)
    VALUES ($1, true, '18:00', 'America/Los_Angeles')`, [ANN])
  vi.useFakeTimers({ now: new Date('2026-12-23T02:30:00Z'), toFake: ['Date'] })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('does not warn about the streak when income was logged today', async () => {
  await logIncome('2026-12-22')
  expect(await runAt1830()).toEqual(['daily_tracking_reminder'])
  expect((await db.query('SELECT data FROM notifications')).rows).toEqual([
    { data: { date: '2026-12-22', has_activity: true, streak_at_risk: false } },
  ])
})

it('warns about the streak when income was logged yesterday only', async () => {
  await logIncome('2026-12-21')
  expect(await runAt1830()).toEqual(['streak_warning_reminder'])
})
