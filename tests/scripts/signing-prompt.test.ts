import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
// @ts-expect-error ESM helper script verified directly under Vitest
import { readHiddenPasswordFromTty } from '../../scripts/signing-password-prompt.mjs'

function createSyntheticTtyPair() {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean; setRawMode?: (flag: boolean) => void }
  input.isTTY = true
  input.setRawMode = () => undefined

  const chunks: string[] = []
  const output = new PassThrough() as PassThrough & { isTTY?: boolean; columns?: number; rows?: number }
  output.isTTY = true
  output.columns = 80
  output.rows = 24
  output.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')))

  return { input, output, getOutput: () => chunks.join('') }
}

describe('readHiddenPasswordFromTty (B03 zero-echo on resize/backspace/paste/cancel)', () => {
  it('never echoes password characters even when terminal resizes, backspaces, or pastes', async () => {
    const { input, output, getOutput } = createSyntheticTtyPair()
    const syntheticSecret = 'S3cretPass!9876'

    const promise = readHiddenPasswordFromTty(input, output)
    input.write('S3cretX')
    // Simulate terminal resize mid-entry (previously caused readline to redraw prompt + typed secret!)
    output.columns = 120
    output.emit('resize')
    // Simulate backspace deleting 'X' and pasting remainder
    input.write('\x7fPass!9876')
    output.columns = 60
    output.emit('resize')
    input.write('\r')

    const result = await promise
    expect(result).toBe(syntheticSecret)

    const emitted = getOutput()
    expect(emitted).toBe('Signing password: \n')
    expect(emitted).not.toContain('S3cret')
    expect(emitted).not.toContain('Pass')
    expect(emitted).not.toContain('9876')
  })

  it('rejects cleanly on Ctrl+C without echoing buffered input', async () => {
    const { input, output, getOutput } = createSyntheticTtyPair()
    const promise = readHiddenPasswordFromTty(input, output)

    input.write('PartialSecret123')
    output.emit('resize')
    input.write('\x03') // Ctrl+C -> SIGINT

    await expect(promise).rejects.toThrow(/cancelled/i)
    const emitted = getOutput()
    expect(emitted).toBe('Signing password: \n')
    expect(emitted).not.toContain('PartialSecret')
  })
})
