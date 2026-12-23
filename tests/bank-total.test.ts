import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { BankTotalCard } from '@/components/BankTotalCard'
import { ANN, addJar, createDatabase } from './helpers/db'

type Account = { starting_balance: number; current_balance: number }
let accounts: Account[] = []
let connected: { type: string; is_active: boolean; available_balance: number; current_balance: number }[] = []

vi.mock('@/providers/AuthProvider', () => ({ useAuthContext: () => ({ user: { id: ANN } }) }))
vi.mock('@/hooks/useProfile', () => ({ useProfile: () => ({ profile: { starting_balance: 15 } }) }))
vi.mock('@/hooks/usePlaidConnections', () => ({ usePlaidConnections: () => ({ accounts: connected }) }))
vi.mock('@/hooks/useBankAccounts', () => ({
  useBankAccounts: () => ({
    accounts,
    getTotalStartingBalance: () => accounts.reduce((sum, a) => sum + a.starting_balance, 0),
    getTotalBalance: () => accounts.reduce((sum, a) => sum + a.current_balance, 0),
  }),
}))

const card = () => renderToStaticMarkup(createElement(BankTotalCard)).replace(/<[^>]*>/g, '')

it('shows the running balance after entries and reversals on a zero-start account', async () => {
  connected = []
  const db = await createDatabase()
  const jar = await addJar(db, ANN, 'Supplies', 100)
  const { rows: [account] } = await db.query<{ id: string }>(
    "INSERT INTO bank_accounts (user_id, name) VALUES ($1, 'Checking') RETURNING id", [ANN])
  const read = async () => {
    accounts = (await db.query<Account>('SELECT starting_balance, current_balance FROM bank_accounts WHERE user_id = $1', [ANN])).rows
    return card()
  }
  await db.query('INSERT INTO income_entries (user_id, account_id, amount) VALUES ($1, $2, 100.25)', [ANN, account.id])
  await db.query('INSERT INTO expenses (user_id, account_id, bucket_id, amount) VALUES ($1, $2, $3, 25)', [ANN, account.id, jar])
  expect(await read()).toContain('Available Bank Total$75.25')
  await db.query('SELECT delete_income_entry(id, $1) FROM income_entries WHERE user_id = $1', [ANN])
  expect(await read()).toContain('Available Bank Total-$25.00')
  await db.query('SELECT delete_expense_entry(id, $1) FROM expenses WHERE user_id = $1', [ANN])
  expect(await read()).toContain('Available Bank Total$0.00')
  await db.close()
})

it('keeps opening balances separate, prefers connected funds, and falls back to a legacy profile', () => {
  connected = []
  accounts = [{ starting_balance: 20, current_balance: 13 }, { starting_balance: 30, current_balance: 30 }]
  expect(card()).toContain('Total Available Across Accounts$43.00Starting (2 accts)$50.00')
  connected = [{ type: 'depository', is_active: true, available_balance: 60, current_balance: 70 }]
  expect(card()).toContain('Available to Spend$60.00Current balance (1 accts)$70.00')
  accounts = []
  connected = []
  expect(card()).toContain('Available Bank Total$15.00')
})
