import type { SupabaseClient, User } from '@supabase/supabase-js'

// Admin email allowlist — only these users can access /admin
const ADMIN_EMAILS = [
  'apeltekci@gmail.com',
  'vhugo9021@icloud.com',
]

/** An address counts only after its owner has confirmed it. */
export function isAdmin(user: Pick<User, 'email' | 'email_confirmed_at'> | null | undefined): boolean {
  if (!user?.email || !user.email_confirmed_at) return false
  return ADMIN_EMAILS.includes(user.email.toLowerCase())
}

/** The coach is for admins and for users with an active subscription or a trial. */
export async function hasCoachAccess(supabase: Pick<SupabaseClient, 'from'>, user: User): Promise<boolean> {
  if (isAdmin(user)) return true

  const { data: subscription } = await supabase
    .from('subscriptions')
    .select('status')
    .eq('user_id', user.id)
    .maybeSingle()
  return ['active', 'trialing'].includes(subscription?.status)
}

export const isCoachAdmin = (user: { email?: string; email_confirmed_at?: string } | null) =>
  !!user?.email_confirmed_at && !!user.email && ADMIN_EMAILS.includes(user.email.toLowerCase())
