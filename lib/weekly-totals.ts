import { endOfWeek, format, parseISO, startOfWeek, subWeeks } from 'date-fns'

const WEEKS = 8

/** Totals for the last eight weeks (Monday to Sunday), oldest first. */
export function weeklyTotals(entries: { entry_date: string; amount: number }[]) {
  const totals = new Map<string, number>()

  entries.forEach((entry) => {
    // new Date('2026-12-21') is midnight in UTC, which is still Sunday evening in the US
    const weekKey = format(startOfWeek(parseISO(entry.entry_date), { weekStartsOn: 1 }), 'yyyy-MM-dd')
    totals.set(weekKey, (totals.get(weekKey) || 0) + Number(entry.amount))
  })

  return Array.from({ length: WEEKS }, (_, index) => {
    const weekStart = subWeeks(startOfWeek(new Date(), { weekStartsOn: 1 }), WEEKS - 1 - index)
    const weekKey = format(weekStart, 'yyyy-MM-dd')

    return {
      weekStart: weekKey,
      weekEnd: format(endOfWeek(weekStart, { weekStartsOn: 1 }), 'yyyy-MM-dd'),
      total: totals.get(weekKey) || 0,
    }
  })
}
