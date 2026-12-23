import { NextRequest, NextResponse } from 'next/server'
import { hasCoachAccess } from '@/lib/admin'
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

    if (!await hasCoachAccess(supabase, user)) {
      return NextResponse.json({ error: 'AI Coach Pro subscription required' }, { status: 403 })
    }

    const body = await request.json()
    const { prompt } = body

    if (typeof prompt !== 'string' || !prompt.trim()) {
      return NextResponse.json({ error: 'No prompt provided' }, { status: 400 })
    }

    if (!isCoachGatewayConfigured()) {
      return NextResponse.json({ error: coachGatewayConfigError() }, { status: 503 })
    }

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
