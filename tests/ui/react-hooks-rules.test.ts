import { readdirSync } from 'node:fs'
import { ESLint } from 'eslint'
import { expect, it } from 'vitest'

const eslint = new ESLint()
const files = ['App.tsx', ...readdirSync('src/ui').filter(f => f.endsWith('.tsx')).map(f => 'src/ui/' + f)]

it('checks the app and every screen for illegal hooks', async () => {
  expect(files.length).toBeGreaterThanOrEqual(5)
  for (const report of await eslint.lintFiles(files)) {
    expect(report.messages.filter(m => m.severity === 2), report.filePath).toEqual([])
  }
}, 15000)

it.each(files)('rejects conditional and nested hooks in %s', async filePath => {
  for (const body of [
    'if (!ready) return null; useState(0)',
    'useEffect(() => { useCallback(() => {}, []) }, [])',
  ]) {
    const [result] = await eslint.lintText('function Screen(ready: boolean) { ' + body + '; return null }', { filePath })
    expect(result.messages).toContainEqual(expect.objectContaining({ ruleId: 'react-hooks/rules-of-hooks', severity: 2 }))
  }
})
