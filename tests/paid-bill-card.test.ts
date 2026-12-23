import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { UpcomingBillsCard } from '@/components/UpcomingBillsCard'

vi.mock('@/providers/AuthProvider', () => ({ useAuthContext: () => ({ user: { id: 'user' } }) }))
vi.mock('@/hooks/useUpcomingBills', () => {
  const paid = { id: 'rent', name: 'Booth rent', amount: 50, status: 'paid', due_date: '2030-01-31' }
  return {
    useUpcomingBills: () => ({
      pendingBills: [], paidBills: [paid], loading: false,
      getOverdue: () => [], getDueSoon: () => [], getBillsForMonth: () => [paid], getMonthTotal: () => 0,
    }),
    parseLocalDate: (date: string) => new Date(date + 'T00:00:00'),
  }
})

it('still shows the last bill as paid when the queue is empty', () => {
  const markup = renderToStaticMarkup(createElement(UpcomingBillsCard))
  const text = markup.replace(/<[^>]*>/g, '')
  expect(text).toContain('Booth rent')
  expect(text).toContain('Paid')
  expect(text).toContain('$50.00')
  expect(markup).not.toContain('title="Mark as paid"')
})
