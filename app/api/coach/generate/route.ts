import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { coachAIErrorMessage, coachGatewayConfigError, generateCoachText, isCoachGatewayConfigured } from '@/lib/coach-ai'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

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

    const { data, error } = await supabase.rpc('begin_coach_refresh', {})
    if (error) {
      return NextResponse.json({ error: 'Could not load your insights. Please try again shortly.' }, { status: 503 })
    }
    if (!data) {
      return NextResponse.json({
        error: "You've used all 20 refreshes for today. You can refresh again at midnight UTC.",
      }, { status: 429 })
    }

    const { income: weeklyIncome, expenses: weeklyExpenses, month: currentMonth } = data
    const userName = data.full_name?.trim().split(/\s+/)[0] || 'there'
    const buckets = data.jars.map(jar => ({ ...jar, name: jar.name.replace(/\s+/g, ' ').trim() }))
    const currentWeekIncome = weeklyIncome.find(w => w.week_start === data.week_start)?.total_income ?? 0
    const recentWeeks = weeklyIncome.slice(0, 4)
    const fourWeekAvgIncome = recentWeeks.length
      ? recentWeeks.reduce((sum, w) => sum + w.total_income, 0) / recentWeeks.length : 0

    const prompt = `You are TipJars Coach, a personal finance advisor for barbers, stylists, and beauty professionals. User's name: ${userName}.

PERSONALITY: Mix of casual/motivational and straight numbers. Use emojis sparingly. Be encouraging but honest. CRITICAL: Never frame any result as a failure or shortcoming. Always lead with what went well. Reframe negatives as opportunities: 'Slower week' not 'bad week', 'room to grow' not 'falling behind', 'building toward' not 'not enough'. The user should feel GOOD opening this app.

JAR SETUP:
${buckets.map(b => b.target_amount && b.target_amount > 0 ? `- ${b.name}: $${b.target_amount} fixed` : `- ${b.name}: ${b.percentage}%`).join('\n')}

JAR BALANCES:
${buckets.map(b => `- ${b.name}: $${b.current_balance.toFixed(2)}`).join('\n')}

INCOME (last 12 weeks):
${weeklyIncome.length > 0 ? weeklyIncome.map(w => `- Week of ${w.week_start}: $${w.total_income.toFixed(2)} (${w.entry_count} entries)`).join('\n') : 'No income data yet.'}

EXPENSES (last 12 weeks):
${weeklyExpenses.length > 0 ? weeklyExpenses.map(w => `- Week of ${w.week_start}: $${w.total_expenses.toFixed(2)}`).join('\n') : 'No expense data yet.'}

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
