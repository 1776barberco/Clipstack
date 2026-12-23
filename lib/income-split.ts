import type { SupabaseClient } from '@supabase/supabase-js'

/** Replaces the automatic jar split of an income entry with the amounts the user chose for the fixed jars. */
export async function splitIncomeManually(
  supabase: Pick<SupabaseClient, 'rpc'>,
  incomeEntryId: string,
  fixedAllocations: Record<string, number>
) {
  const { error } = await supabase.rpc('split_income_entry', {
    p_income_entry_id: incomeEntryId,
    p_fixed_allocations: fixedAllocations,
  })
  return { error }
}
