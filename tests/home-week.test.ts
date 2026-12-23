import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { WeeklySummaryCard } from '@/components/WeeklySummaryCard'
import { weeklyTotals } from '@/lib/weekly-totals'

const entries = [
  { entry_date: '2026-11-23', amount: 80 },
  { entry_date: '2026-11-29', amount: 30 },
  { entry_date: '2026-11-30', amount: 120 },
  { entry_date: '2026-12-01', amount: 10 },
]

vi.mock('@/providers/AuthProvider', () => ({ useAuthContext: () => ({ user: { id: 'ann' } }) }))
vi.mock('@/components/StreakBadge', () => ({ StreakBadge: () => null }))
vi.mock('@/hooks/useIncome', () => ({
  useIncome: () => ({ entries, weeklyIncome: weeklyTotals(entries), loading: false }),
}))

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

it.each(['America/Los_Angeles', 'Asia/Tokyo'])('uses the Insights week across a month boundary in %s', (zone) => {
  vi.stubEnv('TZ', zone)
  vi.useFakeTimers({ now: new Date(2026, 11, 1, 9), toFake: ['Date'] })
  const html = renderToStaticMarkup(createElement(WeeklySummaryCard)).replace(/<[^>]*>/g, '')
  expect(html).toContain('This Week$130.00')
  expect(html).toContain('4-Week Avg$120.00')
})
