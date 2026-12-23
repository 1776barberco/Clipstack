type PercentageJar = { id: string; percentage: number; priority: number; created_at: string }

/**
 * What allocate_income_to_buckets saves for each percentage jar, so that a preview shows the same cents.
 * Same order and same rounding of the running total as in the database function.
 */
export function splitByPercentage(amount: number, jars: PercentageJar[]) {
  const cents = Math.max(0, Math.round(amount * 100))
  const inOrder = [...jars].sort((a, b) =>
    b.priority - a.priority || Date.parse(a.created_at) - Date.parse(b.created_at) || (a.id < b.id ? -1 : 1))
  const total = inOrder.reduce((sum, jar) => sum + Math.round(jar.percentage * 100), 0)

  const split = new Map<string, number>()
  let seen = 0
  let used = 0
  for (const jar of inOrder) {
    seen += Math.round(jar.percentage * 100)
    const upTo = total > 0 ? Math.floor((2 * cents * seen + total) / (2 * total)) : 0
    split.set(jar.id, (upTo - used) / 100)
    used = upTo
  }
  return split
}
