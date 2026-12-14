import { assertEquals, assertThrows } from 'https://deno.land/std@0.168.0/testing/asserts.ts'
import { getAdminKey, isServiceCaller } from './service-keys.ts'

const env = (vars: Record<string, string>) => ({ get: (name: string) => vars[name] })
const request = (headers: Record<string, string> = {}) => new Request('http://localhost', { method: 'POST', headers })

const before = env({ SUPABASE_SERVICE_ROLE_KEY: 'legacy' })
const during = env({ SUPABASE_SECRET_KEYS: '{"default":"new-default"}', SUPABASE_SERVICE_ROLE_KEY: 'legacy' })
const after = env({ SUPABASE_SECRET_KEYS: '{"vercel":"new-vercel"}' })

Deno.test('admin key: the default secret key wins over other names and the legacy key', () => {
  assertEquals(getAdminKey(during), 'new-default')
  assertEquals(getAdminKey(env({ SUPABASE_SECRET_KEYS: '{"vercel":"new-vercel","default":"new-default"}' })), 'new-default')
})

Deno.test('admin key: another named secret key is used once default is deleted', () => {
  assertEquals(getAdminKey(after), 'new-vercel')
})

Deno.test('admin key: falls back to the legacy key when there is no secret key', () => {
  assertEquals(getAdminKey(before), 'legacy')
  for (const empty of ['', '{}', '{"default":""}']) {
    assertEquals(getAdminKey(env({ SUPABASE_SECRET_KEYS: empty, SUPABASE_SERVICE_ROLE_KEY: 'legacy' })), 'legacy')
  }
})

Deno.test('admin key: no key at all is a clear error', () => {
  const unset: Record<string, string>[] = [{}, { SUPABASE_SECRET_KEYS: '{}', SUPABASE_SERVICE_ROLE_KEY: '' }]
  for (const vars of unset) {
    assertThrows(() => getAdminKey(env(vars)), Error, 'SUPABASE_SECRET_KEYS')
  }
})

Deno.test('admin key: malformed SUPABASE_SECRET_KEYS fails without echoing the value', () => {
  for (const malformed of ['do-not-print', '"do-not-print"', '["do-not-print"]', 'null']) {
    const error = assertThrows(() => getAdminKey(env({ SUPABASE_SECRET_KEYS: malformed, SUPABASE_SERVICE_ROLE_KEY: 'legacy' })), Error)
    assertEquals(error.message, 'SUPABASE_SECRET_KEYS is not a JSON object of named keys')
  }
})

Deno.test('caller: every configured key is accepted on apikey or as a bearer token', () => {
  for (const [vars, key] of [[before, 'legacy'], [during, 'legacy'], [during, 'new-default'], [after, 'new-vercel']] as const) {
    assertEquals(isServiceCaller(request({ apikey: key }), vars), true)
    assertEquals(isServiceCaller(request({ Authorization: `Bearer ${key}` }), vars), true)
  }
})

Deno.test('caller: anything else is refused', () => {
  const refused: Record<string, string>[] = [
    {},
    { apikey: '' },
    { apikey: 'anon' },
    { apikey: 'new-defaul' },
    { Authorization: 'Bearer ' },
    { Authorization: 'Bearer user-jwt' },
  ]
  for (const headers of refused) {
    assertEquals(isServiceCaller(request(headers), during), false)
  }
  assertEquals(isServiceCaller(request({ apikey: 'legacy' }), after), false)
})
