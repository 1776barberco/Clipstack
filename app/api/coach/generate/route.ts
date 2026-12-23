import { NextRequest, NextResponse } from 'next/server'
import { format, parseISO, startOfWeek, subWeeks } from 'date-fns'
import { isCoachAdmin } from '@/lib/admin'
import { createClient } from '@/lib/supabase/server'
import { coachAIErrorMessage, coachGatewayConfigError, generateCoachText, isCoachGatewayConfigured } from '@/lib/coach-ai'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

function localToday(now: Date, timeZone: string | null) {
  try {
    return parseISO(now.toLocaleDateString('sv-SE', { timeZone: timeZone || 'UTC' }))
  } catch {
    return parseISO(now.toISOString().slice(0, 10))
  }
}

function groupByWeek(entries: { amount: number; entry_date: string }[], since: string) {
  const weeks = new Map<string, { total: number; count: number }>()
  for (const entry of entries) {
    if (entry.entry_date < since) break
    const key = format(startOfWeek(parseISO(entry.entry_date)), 'yyyy-MM-dd')
    const week = weeks.get(key) ?? { total: 0, count: 0 }
    week.total += Number(entry.amount)
    week.count++
    weeks.set(key, week)
  }
  return Array.from(weeks, ([week_start, totals]) => ({ week_start, ...totals }))
}

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    if (!isCoachGatewayConfigured()) {
      return NextResponse.json({ error: coachGatewayConfigError() }, { status: 503 })
    }

    const now = new Date()
    const unavailable = () => NextResponse.json({
      error: 'Could not load your insights. Please try again shortly.',
    }, { status: 503 })
    const today = localToday(now, request.headers.get('X-Time-Zone'))
    const since = format(subWeeks(today, 12), 'yyyy-MM-dd')
    const [income, expenses, jars, balances, profile, subscription] = await Promise.all([
      supabase.from('income_entries').select('amount, entry_date').eq('user_id', user.id).order('entry_date', { ascending: false }),
      supabase.from('expenses').select('amount, entry_date').eq('user_id', user.id).order('entry_date', { ascending: false }),
      supabase.from('bucket_configs').select('name, percentage, target_amount').eq('user_id', user.id),
      supabase.from('bucket_balances').select('bucket_name, current_balance').eq('user_id', user.id),
      supabase.from('profiles').select('full_name').eq('id', user.id).single(),
      isCoachAdmin(user) ? null : supabase.from('subscriptions').select('status').eq('user_id', user.id).maybeSingle(),
    ])
    if (income.error || expenses.error || jars.error || balances.error || profile.error || subscription?.error) {
      return unavailable()
    }

    if (subscription && subscription.data?.status !== 'active' && subscription.data?.status !== 'trialing') {
      const marker = { user_id: user.id, role: 'system', content: 'insight_refresh', created_at: now.toISOString() } as const
      const { error: insertError } = await supabase.from('coach_messages').insert(marker)
      if (insertError) return unavailable()

      const midnight = new Date(now)
      midnight.setUTCHours(0, 0, 0, 0)
      const tomorrow = new Date(midnight.getTime() + 86_400_000)
      const { count, error } = await supabase.from('coach_messages')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', user.id).eq('role', marker.role).eq('content', marker.content)
        .gte('created_at', midnight.toISOString()).lt('created_at', tomorrow.toISOString())
      if (error || count === null) return unavailable()
      if (count > 20) {
        return NextResponse.json({
          error: "You've used all 20 refreshes for today. You can refresh again at midnight UTC.",
        }, { status: 429 })
      }
    }

    const weeklyIncome = groupByWeek(income.data ?? [], since)
    const weeklyExpenses = groupByWeek(expenses.data ?? [], since)
    const weekStart = format(startOfWeek(today), 'yyyy-MM-dd')
    const currentWeekIncome = weeklyIncome.find(w => w.week_start === weekStart)?.total ?? 0
    const recentWeeks = weeklyIncome.slice(0, 4)
    const fourWeekAvgIncome = recentWeeks.length
      ? recentWeeks.reduce((sum, w) => sum + w.total, 0) / recentWeeks.length : 0
    const userName = profile.data.full_name?.trim().split(/\s+/)[0] || 'there'
    const currentMonth = format(today, 'MMMM')

    const prompt = `You are TipJars Coach, a personal finance advisor for barbers, stylists, and beauty professionals. User's name: ${userName}.

PERSONALITY: Mix of casual/motivational and straight numbers. Use emojis sparingly. Be encouraging but honest. CRITICAL: Never frame any result as a failure or shortcoming. Always lead with what went well. Reframe negatives as opportunities: 'Slower week' not 'bad week', 'room to grow' not 'falling behind', 'building toward' not 'not enough'. The user should feel GOOD opening this app.

JAR SETUP:
${jars.data.map(b => b.target_amount && b.target_amount > 0 ? `- ${b.name}: $${b.target_amount} fixed` : `- ${b.name}: ${b.percentage}%`).join('\n')}

JAR BALANCES:
${balances.data.map(b => `- ${b.bucket_name}: $${b.current_balance.toFixed(2)}`).join('\n')}

INCOME (last 12 weeks):
${weeklyIncome.length > 0 ? weeklyIncome.map(w => `- Week of ${w.week_start}: $${w.total.toFixed(2)} (${w.count} entries)`).join('\n') : 'No income data yet.'}

EXPENSES (last 12 weeks):
${weeklyExpenses.length > 0 ? weeklyExpenses.map(w => `- Week of ${w.week_start}: $${w.total.toFixed(2)}`).join('\n') : 'No expense data yet.'}

THIS WEEK: $${currentWeekIncome.toFixed(2)} | 4-WEEK AVG: $${fourWeekAvgIncome.toFixed(2)}/week | MONTH: ${currentMonth}

SEASONAL CONTEXT: Busy season Aug-Dec (peak Nov-Dec). Slow season Jan-Mar/early Apr. Current: ${currentMonth}.

Generate coaching insights as JSON with keys: weekly_recap (title, body), jar_recommendation (title, body, suggested_changes array), seasonal_forecast (title, body), money_tip (title, body). Return ONLY valid JSON.`

    const { text, model } = await generateCoachText({
      system: 'You are a financial coach for barbers and stylists. Return only valid JSON.',
      prompt,
      userId: user.id,
      signal: request.signal,
    })

    if (!text) {
      return NextResponse.json({ error: 'No response from coach' }, { status: 502 })
    }

    let insights
    try {
      const cleaned = text.replace(/```json?\n?/g, '').replace(/```/g, '').trim()
      insights = JSON.parse(cleaned)
    } catch {
      return NextResponse.json({ error: 'Coach response was invalid' }, { status: 502 })
    }

    return NextResponse.json({ insights, model })
  } catch (error) {
    console.error('Coach error:', error)
    return NextResponse.json({ error: coachAIErrorMessage(error) }, { status: 502 })
  }
}
