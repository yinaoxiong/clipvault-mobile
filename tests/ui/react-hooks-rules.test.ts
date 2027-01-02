import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const HOOK_RE = /^use[A-Z]/

function findIllegalNestedHooks(filePath: string): string[] {
  const source = readFileSync(filePath, 'utf-8')
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const violations: string[] = []

  function visit(node: ts.Node, depth: number, insideNonComponentFn: boolean, insideConditional: boolean) {
    let nextNonComp = insideNonComponentFn
    let nextCond = insideConditional

    if (ts.isFunctionDeclaration(node)) {
      const name = node.name?.text ?? ''
      const isComponentOrHook = /^[A-Z]/.test(name) || HOOK_RE.test(name)
      nextNonComp = depth > 0 || !isComponentOrHook
      nextCond = false
    } else if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      nextNonComp = true
      nextCond = false
    } else if (
      ts.isIfStatement(node) ||
      ts.isForStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isConditionalExpression(node)
    ) {
      nextCond = true
    }

    if (ts.isCallExpression(node)) {
      let callee = ''
      if (ts.isIdentifier(node.expression)) {
        callee = node.expression.text
      } else if (ts.isPropertyAccessExpression(node.expression) && node.expression.expression.getText(sf) === 'React') {
        callee = node.expression.name.text
      }
      if (HOOK_RE.test(callee) && (insideNonComponentFn || insideConditional)) {
        const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf))
        violations.push(`${filePath}:${pos.line + 1} illegal hook call ${callee}()`)
      }
    }

    ts.forEachChild(node, (child) =>
      visit(
        child,
        ts.isFunctionDeclaration(node) ? depth + 1 : depth,
        nextNonComp,
        nextCond,
      ),
    )
  }

  visit(sf, 0, false, false)
  return violations
}

describe('React Rules of Hooks static guard', () => {
  it('forbids calling hooks inside nested callbacks/effects/conditionals in App.tsx and all src/ui/*.tsx', () => {
    const root = process.cwd()
    const files = [
      join(root, 'App.tsx'),
      join(root, 'src', 'ui', 'TransfersScreen.tsx'),
    ]
    const allViolations = files.flatMap((f) => findIllegalNestedHooks(f))
    expect(allViolations).toEqual([])
  })
})

