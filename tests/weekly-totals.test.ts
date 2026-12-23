import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { format, subWeeks } from 'date-fns'
import { useIncome } from '@/hooks/useIncome'
import { useExpenses } from '@/hooks/useExpenses'
import { weeklyTotals } from '@/lib/weekly-totals'

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

// Monday, December 21, 2026, in the evening
it.each(['America/New_York', 'America/Los_Angeles', 'UTC', 'Asia/Tokyo'])("counts Monday's tips in the week that starts that Monday in %s", (timeZone) => {
  vi.stubEnv('TZ', timeZone)
  vi.setSystemTime(new Date(2026, 11, 21, 20))

  const weeks = weeklyTotals([
    { entry_date: '2026-12-21', amount: 120 },
    { entry_date: '2026-12-20', amount: 30 },
    { entry_date: '2026-12-14', amount: 50 },
  ])

  expect(weeks).toHaveLength(8)
  expect(weeks.slice(-2)).toEqual([
    { weekStart: '2026-12-14', weekEnd: '2026-12-20', total: 80 },
    { weekStart: '2026-12-21', weekEnd: '2026-12-27', total: 120 },
  ])
})

const setState = vi.fn()
vi.mock('react', () => ({
  useState: (initial: unknown) => [initial, setState],
  useEffect: (effect: () => void) => effect(),
}))
vi.mock('sonner', () => ({ toast: {} }))
vi.mock('@/lib/supabase/client', async () => {
  const { createClient } = await import('@supabase/supabase-js')
  const client = createClient('https://example.invalid', 'fake')
  return {
    DEMO_MODE: false,
    DEMO_USER: { id: 'demo' },
    supabase: {
      from: client.from.bind(client),
      channel: () => ({ on: () => ({ subscribe: () => ({}) }) }),
    },
  }
})

it.each([
  ['income_entries', useIncome],
  ['expenses', useExpenses],
] as const)('counts all 150 %s across eight weeks, including a split page of Monday entries', async (table, useEntries) => {
  vi.setSystemTime(new Date(2026, 11, 21, 20))
  vi.stubGlobal('window', new EventTarget())
  const rows = Array.from({ length: 150 }, (_, id) => ({
    id: 150 - id, amount: 2, entry_date: format(subWeeks(new Date(), Math.floor(id / 19)), 'yyyy-MM-dd'),
  }))
  const queries: URL[] = []
  vi.stubGlobal('fetch', async (input: string) => {
    const url = new URL(input)
    queries.push(url)
    const offset = Number(url.searchParams.get('offset'))
    const limit = Math.min(100, Number(url.searchParams.get('limit') ?? 100))
    return Response.json(rows.slice(offset, offset + limit))
  })

  setState.mockClear()
  useEntries('ann')
  await vi.waitFor(() => expect(setState).toHaveBeenCalledWith(false))
  expect(setState).toHaveBeenCalledWith([34, 38, 38, 38, 38, 38, 38, 38].map(total =>
    expect.objectContaining({ total })
  ))
  for (const url of queries) {
    expect(url.pathname).toBe('/rest/v1/' + table)
    expect(url.searchParams.get('user_id')).toBe('eq.ann')
    expect(url.searchParams.get('order')).toBe('entry_date.desc,id.desc')
  }
})
