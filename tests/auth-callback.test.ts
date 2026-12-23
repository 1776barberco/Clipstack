import { NextRequest } from 'next/server'
import { expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { exchangeCodeForSession: async () => ({ error: null }) } }) }))

const { GET } = await import('@/app/api/auth/callback/route')

const landing = async (next?: string) => {
  const url = new URL('https://tipjars.test/api/auth/callback?code=1')
  if (next !== undefined) url.searchParams.set('next', next)
  return (await GET(new NextRequest(url))).headers.get('location')
}

it.each(['/coach?q=rent', '/reset-password'])('opens %s after sign-in', async (next) => {
  expect(await landing(next)).toBe(`https://tipjars.test${next}`)
})

it.each([undefined, '', '//other.site', '/\\other.site', '@other.site', '.other.site', ':8080', 'https://other.site'])('opens the dashboard when next is %s', async (next) => {
  expect(await landing(next)).toBe('https://tipjars.test/dashboard')
})
