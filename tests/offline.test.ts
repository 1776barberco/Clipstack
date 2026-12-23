import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it.each(['README.md', 'app/page.tsx', 'app/~offline/page.tsx'])('%s does not promise offline writes', (file) => {
  const copy = readFileSync(file, 'utf8')
  expect(copy).not.toMatch(/queue\/sync|queued in localStorage|without Wi-Fi|offline mode|changes are saved and will sync/i)
  if (file !== 'app/page.tsx') expect(copy).toMatch(/online to (save|log)/i)
})
