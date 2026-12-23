import type { PGlite } from '@electric-sql/pglite'
import { NextRequest } from 'next/server'
import { beforeEach, expect, it, vi } from 'vitest'
import { isAdmin } from '@/lib/admin'
import { ANN, createDatabase } from './helpers/db'
import { fakeSupabase } from './helpers/supabase'

const ADMIN = 'apeltekci@gmail.com'
const CONFIRMED = '2026-01-01T00:00:00Z'
let db: PGlite
let user: { id: string; email: string; email_confirmed_at?: string }
const coach = vi.hoisted(() => ({
  generateCoachText: vi.fn(async () => ({ text: '{"money_tip":{}}', model: 'fake' })),
  streamCoachText: vi.fn(async () => ({ textStream: (async function* () { yield 'Hi' })(), model: 'fake' })),
}))

const noIncome = { select: () => ({ eq: () => ({ order: () => ({ limit: async () => ({ data: [] }) }) }) }) }
const client = () => {
  const { from } = fakeSupabase(db, { role: 'authenticated', userId: ANN })
  return {
    from: (table: string) => table === 'income_entries' ? noIncome : from(table),
    auth: { getUser: async () => ({ data: { user }, error: null }) },
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => client() }))
vi.mock('@supabase/ssr', () => ({ createServerClient: () => client() }))
vi.mock('@/lib/coach-ai', () => ({ ...coach, isCoachGatewayConfigured: () => true, coachGatewayConfigError: () => '', coachAIErrorMessage: String }))

const { proxy } = await import('@/proxy')
const generate = await import('@/app/api/coach/generate/route')
const chat = await import('@/app/api/coach/chat/route')

const request = (path: string) => new NextRequest(`https://tipjars.test${path}`, {
  method: 'POST', body: JSON.stringify({ prompt: 'Tip?', messages: [{ role: 'user', content: 'Tip?' }] }),
})
const chatStatus = async () => (await chat.POST(request('/api/coach/chat'))).status
const insights = async () => (await generate.POST(request('/api/coach/generate'))).status
const subscribe = (status: string) => db.query('INSERT INTO subscriptions (user_id, status) VALUES ($1, $2)', [ANN, status])

beforeEach(async () => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://supabase.test')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'test-anon-key')
  user = { id: ANN, email: 'ann@example.test', email_confirmed_at: CONFIRMED }
  coach.streamCoachText.mockClear()
  db = await createDatabase()
})

it('writes insights for a signed-in user on the free plan', async () => {
  expect(await insights()).toBe(200)
})

it.each(['active', 'trialing'])('opens the chat when the subscription is %s', async (status) => {
  await subscribe(status)
  expect(await chatStatus()).toBe(200)
})

it.each(['past_due', 'canceled', 'inactive', null])('asks for a subscription in the chat when it is %s', async (status) => {
  if (status) await subscribe(status)
  expect(await chatStatus()).toBe(403)
  expect(coach.streamCoachText).not.toHaveBeenCalled()
})

it('knows an admin by a confirmed address', async () => {
  user.email = ADMIN.toUpperCase()
  expect(isAdmin(user)).toBe(true)
  expect(await chatStatus()).toBe(200)

  user.email_confirmed_at = undefined
  expect(isAdmin(user)).toBe(false)
  expect(await chatStatus()).toBe(403)
  expect((await proxy(request('/admin'))).status).toBe(403)
})
