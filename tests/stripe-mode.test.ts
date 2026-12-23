import { NextRequest } from 'next/server'
import { beforeEach, expect, it, vi } from 'vitest'

let settings: { data: { value: string } | null; error: { message: string } | null }
let reads = 0

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => { reads += 1; return settings } }) }) }) }),
}))

const outage = { data: null, error: { message: 'connection refused' } }

async function loadStripe() {
  vi.resetModules()
  return import('@/lib/stripe')
}

beforeEach(() => {
  reads = 0
  vi.useRealTimers()
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://supabase.test')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-key')
  vi.stubEnv('STRIPE_SECRET_KEY', 'live-key')
  vi.stubEnv('STRIPE_SECRET_KEY_TEST', 'test-key')
})

it('uses the mode saved by the admin', async () => {
  settings = { data: { value: 'live' }, error: null }
  expect(await (await loadStripe()).isTestMode()).toBe(false)
})

it('does not switch to test mode when the setting cannot be read', async () => {
  settings = outage
  const { getStripe } = await loadStripe()
  await expect(getStripe()).rejects.toThrow('Stripe mode')
})

it('keeps the last known mode during an outage', async () => {
  vi.useFakeTimers()
  settings = { data: { value: 'live' }, error: null }
  const { isTestMode } = await loadStripe()
  await isTestMode()

  settings = outage
  vi.advanceTimersByTime(60_000)
  expect(await isTestMode()).toBe(false)
})

it('still defaults to test mode when no mode was ever saved', async () => {
  settings = { data: null, error: null }
  expect(await (await loadStripe()).isTestMode()).toBe(true)
})

it('answers a checkout during an outage without reading the setting twice', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  settings = outage
  vi.resetModules()
  const { POST } = await import('@/app/api/stripe/checkout/route')

  expect((await POST(new NextRequest('https://tipjars.test/api/stripe/checkout', { method: 'POST' }))).status).toBe(500)
  expect(reads).toBe(1)
})
