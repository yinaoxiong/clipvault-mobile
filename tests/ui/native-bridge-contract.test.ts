import { clipVaultNative, eventNames as mockEvents } from '../../modules/clipvault-native/mocks/ClipVaultNative'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { expect, it } from 'vitest'

const root = 'modules/clipvault-native/'
const kotlin = root + 'android/src/main/java/com/yinaoxiong/clipvault/nativebridge/'
const source = readFileSync(root + 'src/index.ts', 'utf8')
const native = readFileSync(kotlin + 'ClipVaultNativeModule.kt', 'utf8')
const manager = readFileSync(kotlin + 'NativeTransferManager.kt', 'utf8')
const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true)
const interfaces = ast.statements.filter(ts.isInterfaceDeclaration)
function members(name: string) {
  return interfaces.find(i => i.name.text === name)!.members
}
const methods = members('ClipVaultNativeBridge').filter(ts.isMethodSignature)
const listener = methods.find(m => m.name.getText() === 'addListener')!
const asyncMethods = methods.filter(m => m !== listener)
const eventNames = [...listener.parameters[0].type!.getText().matchAll(/'(\w+)'/g)].map(m => m[1]).sort()
const functions = [...native.matchAll(/^\s*AsyncFunction\("(\w+)"\)\s*\{([^\n]*)\n([\s\S]*?)^    \}/gm)]

it('matches the module and all three event names', () => {
  expect(source).toMatch(/requireOptionalNativeModule<ClipVaultNativeBridge>\('ClipVaultNative'\)/)
  expect(native).toContain('Name("ClipVaultNative")')
  expect(eventNames).toHaveLength(3)
  const events = native.match(/Events\(([^)]*)\)/)![1]
  expect([...events.matchAll(/"(\w+)"/g)].map(m => m[1]).sort()).toEqual(eventNames)
  expect([...new Set([...native.matchAll(/sendEvent\("(\w+)"/g)].map(m => m[1]))].sort()).toEqual(eventNames)
})

it('matches all 32 methods, ordered arguments and nullability, excluding six injected Promises', () => {
  expect(asyncMethods).toHaveLength(32)
  expect(functions.map(m => m[1]).sort()).toEqual(asyncMethods.map(m => m.name.getText()).sort())
  let injected = 0
  for (const [, name, header] of functions) {
    const method = asyncMethods.find(m => m.name.getText() === name)!
    const params = header.trim() ? header.trim().replace(/\s*->$/, '').split(/,\s*/) : []
    if (params.at(-1) === 'promise: Promise') {
      params.pop()
      injected++
    }
    const actual = params.map(p => p.replace(/\b(Int|Double)\b/g, 'number')
      .replace(/\bString\b/, 'string').replace(/\bBoolean\b/, 'boolean'))
    const expected = method.parameters.map(p => {
      const type = p.type!.getText().replace('TransferNamespace', 'string').replace(' | null', '?')
      return p.name.getText() + ': ' + type
    })
    expect(actual, name).toEqual(expected)
  }
  expect(injected).toBe(6)
})

// Expand arrays, unions, intersections and named interfaces used as Promise results.
function keys(type: ts.TypeNode): string[] {
  if (ts.isTypeLiteralNode(type)) return type.members.map(m => m.name!.getText())
  if (ts.isArrayTypeNode(type)) return keys(type.elementType)
  if (ts.isParenthesizedTypeNode(type)) return keys(type.type)
  if (ts.isUnionTypeNode(type) || ts.isIntersectionTypeNode(type)) return type.types.flatMap(keys)
  if (ts.isTypeReferenceNode(type)) {
    const alias = ast.statements.filter(ts.isTypeAliasDeclaration).find(a => a.name.text === type.typeName.getText())
    return alias ? keys(alias.type) : members(type.typeName.getText()).map(m => m.name!.getText())
  }
  return []
}

function matchKeys(body: string, expected: string[], label: string) {
  const matches = body.matchAll(/"(\w+)"\s+to\b|map\["(\w+)"\]\s*=|put\("(\w+)",/g)
  const actual = [...matches].map(m => m[1] || m[2] || m[3])
  expect(new Set(actual), label).toEqual(new Set(expected))
}

it('compares bridge map keys including delegated results and nested transfer metadata', () => {
  const outcome = native.split('private fun outcomeToMap')[1].split('companion object')[0]
  const [hint, item] = [...manager.matchAll(/fun toBridgeMap\(\)[\s\S]*?^  \}/gm)].map(m => m[0])
  const fields = (name: string) => members(name).map(m => m.name!.getText())
  matchKeys(hint, fields('TransferAsrHint'), 'asrHint')
  matchKeys(item, fields('NativeTransferItem'), 'transfer item')
  for (const method of asyncMethods) {
    const name = method.name.getText()
    const result = (method.type as ts.TypeReferenceNode).typeArguments![0]
    const expected = keys(result)
    if (!expected.length) continue
    let body = functions.find(m => m[1] === name)![3]
    if (body.includes('outcomeToMap(')) body += outcome
    if (name === 'listTransfers') {
      expect(body).toContain('it.toBridgeMap()')
      body = item
    }
    if (name === 'uploadTransferUri') {
      expect(body).toContain('"item" to meta.toBridgeMap()')
      const nested = body.match(/"softLimitExceeded" to mapOf\(([\s\S]*?)^\s*\),/m)!
      // namespace and asrHint are added by the JS controller, not the native uploader.
      matchKeys(nested[1], fields('NativeTransferSoftLimitNotice').filter(k => !['namespace', 'asrHint'].includes(k)), 'soft limit')
      body = body.replace(nested[1], '')
    }
    matchKeys(body, expected, name)
  }
  for (const match of native.matchAll(/pending\.promise\.resolve\(\s*mapOf\(([\s\S]*?)\),\s*\)/g)) {
    matchKeys(match[1], fields('NativeTransferDownloadResult'), 'SAF result')
  }
})

it('keeps the mock API and events identical to the native interface', () => {
  expect(Object.keys(clipVaultNative).sort()).toEqual(methods.map(m => m.name.getText()).sort())
  expect([...mockEvents].sort()).toEqual(eventNames)
  for (const event of mockEvents) clipVaultNative.addListener(event, () => {}).remove()
})
