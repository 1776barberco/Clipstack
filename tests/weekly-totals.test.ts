import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { weeklyTotals } from '@/lib/weekly-totals'

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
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
