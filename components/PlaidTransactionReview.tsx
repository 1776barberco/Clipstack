'use client'

import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { ArrowDownCircle, ArrowUpCircle, CheckCircle2, Sparkles } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { splitByPercentage } from '@/lib/jar-split'
import { supabase } from '@/lib/supabase/client'
import type { PlaidTransaction } from '@/hooks/usePlaidConnections'

type Bucket = {
  id: string
  name: string
  percentage: number
  priority: number
  created_at: string
  target_amount: number | null
}

type Props = {
  userId: string
  transactions: PlaidTransaction[]
  buckets: Bucket[]
  onAssigned?: () => Promise<void> | void
}

const money = (amount: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(Math.abs(amount || 0))

export function ReviewToggle({ transaction, onChanged, disabled }: {
  transaction: PlaidTransaction
  onChanged?: Props['onAssigned']
  disabled?: boolean
}) {
  const [saving, setSaving] = useState(false)
  const undo = transaction.review_status === 'ignored'
  const toggle = async () => {
    setSaving(true)
    try {
      const { error } = await supabase.from('plaid_transactions')
        .update({ review_status: undo ? 'needs_review' : 'ignored' })
        .eq('id', transaction.id)
        .eq('user_id', transaction.user_id)
        .eq('review_status', transaction.review_status)
        .eq('amount', transaction.amount)
        .select('id').single()
      if (error) toast.error('Could not change this review. Check the latest transaction.')
      else toast.success(undo ? 'Back in Needs review' : 'Ignored. Undo in All.')
      await onChanged?.()
    } finally {
      setSaving(false)
    }
  }
  return (
    <Button type="button" variant="outline" size="sm" disabled={disabled || saving} onClick={toggle}>
      {undo ? 'Undo' : 'Ignore'}
    </Button>
  )
}

async function recordedOnAnotherAccount(transaction: PlaidTransaction) {
  const { user_id, plaid_account_id, date, amount, merchant_name, name } = transaction
  const label = merchant_name ?? name
  const dates = [-1, 0, 1].map(day => new Date(Date.parse(date) + day * 86400000).toISOString().slice(0, 10))
  const active = await supabase.from('plaid_transactions').select('amount,merchant_name,name')
    .eq('user_id', user_id).neq('plaid_account_id', plaid_account_id).in('date', dates)
    .in('review_status', ['assigned', 'reviewed']).eq('transaction_type', transaction.transaction_type)
  if (active.error) throw active.error
  if (active.data.some((row: Pick<PlaidTransaction, 'amount' | 'merchant_name' | 'name'>) => Number(row.amount) === Number(amount) || (row.merchant_name ?? row.name) === label)) return true

  // The old feed is gone after disconnect, but the linked ledger entry keeps its date and label.
  const income = transaction.transaction_type === 'income'
  const labels = income ? [label] : [label, 'Synced expense: ' + label]
  const ids: string[] = []
  for (const value of labels) {
    const prior = await supabase.from(income ? 'income_entries' : 'expenses').select('id')
      .eq('user_id', user_id).eq('entry_date', date).eq(income ? 'source' : 'description', value)
    if (prior.error) throw prior.error
    ids.push(...prior.data.map((row: { id: string }) => row.id))
  }
  if (!ids.length) return false
  const saved = await supabase.from('disconnected_reviews').select('transaction_id')
    .eq('user_id', user_id).in(income ? 'income_entry_id' : 'expense_id', ids).limit(1)
  if (saved.error) throw saved.error
  return saved.data.length > 0
}

export function PlaidTransactionReview({ userId, transactions, buckets, onAssigned }: Props) {
  const [busyId, setBusyId] = useState<string | null>(null)
  const [expenseBuckets, setExpenseBuckets] = useState<Record<string, string>>({})
  const [incomeSplits, setIncomeSplits] = useState<Record<string, Record<string, string>>>({})

  const [possibleRepeat, setPossibleRepeat] = useState<PlaidTransaction | null>(null)

  const needsReview = useMemo(
    () => transactions.filter((transaction) => transaction.review_status === 'needs_review' || transaction.review_status === 'pending'),
    [transactions]
  )

  const updateSplit = (transactionId: string, bucketId: string, value: string) => {
    setIncomeSplits((current) => ({
      ...current,
      [transactionId]: {
        ...(current[transactionId] ?? {}),
        [bucketId]: value,
      },
    }))
  }

  const applyDefaultSplit = (transaction: PlaidTransaction) => {
    const jars = buckets.filter(bucket => !bucket.target_amount && bucket.percentage > 0)
    const split = splitByPercentage(Math.abs(transaction.amount), jars)
    const next: Record<string, string> = {}
    for (const [id, share] of split) next[id] = share.toFixed(2)
    setIncomeSplits((current) => ({ ...current, [transaction.id]: next }))
  }

  // A new bank ID is not proof that an equal payment is the same one.
  const checkReview = async (transaction: PlaidTransaction) => {
    setBusyId(transaction.id)
    const { data: current, error: readError } = await supabase.from('plaid_transactions')
      .select('id').eq('user_id', userId).eq('id', transaction.id)
      .eq('review_status', transaction.review_status).eq('amount', transaction.amount).single()
    if (readError || !current) {
      setBusyId(null)
      toast.error('This review changed. Check the latest transaction.')
      await onAssigned?.()
      return false
    }
    if (possibleRepeat === transaction) {
      setPossibleRepeat(null)
      return true
    }
    const { data, error } = await supabase.from('disconnected_reviews')
      .select('amount').eq('user_id', userId).eq('amount', transaction.amount).limit(1)
    try {
      if (error) throw error
      const repeat = data?.length || (transaction.plaid_account_id && await recordedOnAnotherAccount(transaction))
      if (!repeat) return true
      setPossibleRepeat(transaction)
    } catch {
      toast.error('Could not check earlier reviews. Please try again.')
    }
    setBusyId(null)
    return false
  }

  const assignIncome = async (transaction: PlaidTransaction) => {
    const allocations: Record<string, number> = {}
    Object.entries(incomeSplits[transaction.id] ?? {}).forEach(([bucketId, value]) => {
      const amount = Number(value)
      if (Number.isFinite(amount) && amount > 0) allocations[bucketId] = amount
    })

    if (!Object.keys(allocations).length) {
      toast.error('Add at least one jar split for this income transaction')
      return
    }

    if (!(await checkReview(transaction))) return
    const { error } = await supabase.rpc('assign_plaid_income_to_buckets', {
      p_user_id: userId,
      p_transaction_id: transaction.id,
      p_allocations: allocations,
      p_note: 'Assigned from transaction review',
    })
    setBusyId(null)

    if (error) {
      toast.error(error.message)
      return
    }

    toast.success('Income split into jars')
    window.dispatchEvent(new Event('income-updated'))
    window.dispatchEvent(new Event('expenses-updated'))
    await onAssigned?.()
  }

  const assignExpense = async (transaction: PlaidTransaction) => {
    const bucketId = expenseBuckets[transaction.id]
    if (!bucketId) {
      toast.error('Choose the jar that paid for this expense')
      return
    }

    if (!(await checkReview(transaction))) return
    const response = await fetch('/api/plaid/assign-expense', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        transactionId: transaction.id,
        bucketId,
        amount: Math.abs(transaction.amount),
        note: `Synced expense: ${transaction.merchant_name ?? transaction.name}`,
      }),
    })
    setBusyId(null)

    if (!response.ok) {
      const result = await response.json().catch(() => ({ error: 'Could not assign expense' }))
      toast.error(result.error ?? 'Could not assign expense')
      return
    }

    toast.success('Expense subtracted from jar')
    window.dispatchEvent(new Event('expenses-updated'))
    await onAssigned?.()
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-3">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Sparkles className="h-5 w-5 text-amber-500" />
              Transaction review
            </CardTitle>
            <CardDescription>
              Synced transactions become jar actions here. Income can be split into jars, expenses can be pulled from the jar that paid for them.
            </CardDescription>
          </div>
          <Badge variant={needsReview.length ? 'default' : 'secondary'}>{needsReview.length} needs review</Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {needsReview.length === 0 ? (
          <div className="rounded-xl border border-dashed bg-muted/40 p-6 text-center text-sm text-muted-foreground">
            No synced transactions need review right now. New income and expenses will land here first.
          </div>
        ) : (
          needsReview.map((transaction) => {
            const isIncome = transaction.transaction_type === 'income'
            const isExpense = transaction.transaction_type === 'expense' || transaction.primary_category === 'TRANSFER_OUT'
            const split = incomeSplits[transaction.id] ?? {}
            const splitTotal = Object.values(split).reduce((sum, value) => sum + (Number(value) || 0), 0)

            return (
              <div key={transaction.id} className="rounded-xl border bg-white p-4 shadow-sm">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      {isIncome ? <ArrowDownCircle className="h-4 w-4 text-emerald-600" /> : <ArrowUpCircle className="h-4 w-4 text-red-600" />}
                      <p className="truncate font-semibold">{transaction.merchant_name ?? transaction.name}</p>
                      <Badge variant="outline">{isIncome ? 'Income' : isExpense ? 'Expense' : 'Transfer'}</Badge>
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {transaction.date} · {transaction.primary_category ?? transaction.detailed_category ?? 'Uncategorized'}
                    </p>
                  </div>
                  <p className={isIncome ? 'font-bold text-emerald-700' : 'font-bold text-red-600'}>{money(transaction.amount)}</p>
                </div>

                <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
                  {possibleRepeat === transaction && (
                    <div role="alert" className="w-full space-y-2 text-sm">
                      <p>
                        This entry may match a payment you already recorded.
                        Ignore this entry if it’s the same payment. Record it separately only if it’s a different payment.
                      </p>
                      <Button size="sm" variant="outline" disabled={busyId !== null}
                        onClick={() => isIncome ? assignIncome(transaction) : assignExpense(transaction)}>
                        Record separately
                      </Button>
                    </div>
                  )}
                  <ReviewToggle transaction={transaction} disabled={busyId !== null} onChanged={onAssigned} />
                </div>

                {possibleRepeat === transaction ? null : isIncome ? (
                  <div className="mt-4 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <Label>Split income into jars</Label>
                      <Button type="button" variant="outline" size="sm" onClick={() => applyDefaultSplit(transaction)}>
                        Use jar percentages
                      </Button>
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2">
                      {buckets.map((bucket) => (
                        <div key={bucket.id} className="flex items-center gap-2">
                          <Label className="w-28 truncate text-xs text-muted-foreground">{bucket.name}</Label>
                          <Input
                            inputMode="decimal"
                            placeholder="0.00"
                            value={split[bucket.id] ?? ''}
                            onChange={(event) => updateSplit(transaction.id, bucket.id, event.target.value)}
                          />
                        </div>
                      ))}
                    </div>
                    <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                      <span>Allocated: {money(splitTotal)} / {money(transaction.amount)}</span>
                      <Button size="sm" onClick={() => assignIncome(transaction)} disabled={busyId !== null}>
                        <CheckCircle2 className="mr-1 h-4 w-4" /> Assign income
                      </Button>
                    </div>
                  </div>
                ) : isExpense ? (
                  <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end">
                    <div className="flex-1 space-y-2">
                      <Label>Paid from jar</Label>
                      <Select value={expenseBuckets[transaction.id] ?? ''} onValueChange={(value) => setExpenseBuckets((current) => ({ ...current, [transaction.id]: value }))}>
                        <SelectTrigger>
                          <SelectValue placeholder="Choose jar" />
                        </SelectTrigger>
                        <SelectContent>
                          {buckets.map((bucket) => (
                            <SelectItem key={bucket.id} value={bucket.id}>{bucket.name}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <Button onClick={() => assignExpense(transaction)} disabled={busyId !== null}>
                      Subtract from jar
                    </Button>
                  </div>
                ) : (
                  <div className="mt-4 rounded-lg border border-dashed bg-muted/40 p-3 text-sm text-muted-foreground">
                    This transfer is informational and does not need a jar action.
                  </div>
                )}
              </div>
            )
          })
        )}
      </CardContent>
    </Card>
  )
}
