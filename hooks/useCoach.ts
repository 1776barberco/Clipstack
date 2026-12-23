'use client'

import { useState, useEffect, useCallback } from 'react'
import { supabase } from '@/lib/supabase/client'

interface Insight {
  id: string
  insight_type: string
  title: string
  body: string
  data: Record<string, unknown>
  read: boolean
  created_at: string
}

export function useCoach(userId: string | undefined) {
  const [insights, setInsights] = useState<Insight[]>([])
  const [loading, setLoading] = useState(true)
  const [generating, setGenerating] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const fetchInsights = useCallback(async () => {
    if (!userId) return
    setLoading(true)
    const { data } = await supabase
      .from('coaching_insights')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(20)
    setInsights((data || []) as Insight[])
    setLoading(false)
  }, [userId])

  useEffect(() => {
    fetchInsights()
  }, [fetchInsights])

  const generateInsights = useCallback(async () => {
    if (!userId) return
    setGenerating(true)
    setError(null)

    try {
      const res = await fetch('/api/coach/generate', {
        method: 'POST',
        credentials: 'include',
        headers: { 'X-Time-Zone': Intl.DateTimeFormat().resolvedOptions().timeZone },
      })

      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        setError(data.error || 'Failed to generate insights')
        return
      }

      const result = await res.json()
      
      // Store insights client-side
      if (result.insights) {
        const insightsToStore = [
          { type: 'weekly_recap', ...(result.insights.weekly_recap || {}) },
          { type: 'jar_recommendation', ...(result.insights.jar_recommendation || {}), data: { suggested_changes: result.insights.jar_recommendation?.suggested_changes } },
          { type: 'seasonal_forecast', ...(result.insights.seasonal_forecast || {}) },
          { type: 'money_tip', ...(result.insights.money_tip || {}) },
        ].filter(i => i.title && i.body)

        for (const insight of insightsToStore) {
          await supabase.from('coaching_insights').insert({
            user_id: userId,
            insight_type: insight.type,
            title: insight.title,
            body: insight.body,
            data: insight.data || {},
          })
        }
        await fetchInsights()
      }
    } catch (err) {
      console.error('Coach error:', err)
      setError('Something went wrong generating insights')
    } finally {
      setGenerating(false)
    }
  }, [userId, fetchInsights])

  const markRead = useCallback(async (insightId: string) => {
    await supabase
      .from('coaching_insights')
      .update({ read: true })
      .eq('id', insightId)
    setInsights(prev => prev.map(i => i.id === insightId ? { ...i, read: true } : i))
  }, [])

  const unreadCount = insights.filter(i => !i.read).length

  return {
    insights,
    loading,
    generating,
    error,
    generateInsights,
    markRead,
    unreadCount,
    refetch: fetchInsights,
  }
}
