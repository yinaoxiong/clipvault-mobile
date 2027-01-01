import readline from 'node:readline'
import { Writable } from 'node:stream'

/**
 * Reads a hidden password from a TTY stream without ever echoing typed characters
 * (including across terminal resize events, backspaces, paste, or Ctrl+C).
 * The fixed prompt is written directly to `output` while readline writes into a
 * completely muted Writable sink so terminal redraws can never leak characters.
 */
export function readHiddenPasswordFromTty(input, output, prompt = 'Signing password: ') {
  return new Promise((resolve, reject) => {
    const mutedSink = new Writable({
      write(_chunk, _encoding, callback) {
        callback()
      },
    })
    output.write(prompt)
    const rl = readline.createInterface({
      input,
      output: mutedSink,
      terminal: true,
    })

    let settled = false
    const cleanup = () => {
      rl.removeAllListeners('SIGINT')
      rl.close()
    }

    rl.once('SIGINT', () => {
      if (settled) return
      settled = true
      cleanup()
      output.write('\n')
      reject(new Error('Signing password input cancelled'))
    })

    rl.question('', (answer) => {
      if (settled) return
      settled = true
      cleanup()
      output.write('\n')
      const cleaned = answer.replace(/[\r\n]+$/g, '')
      if (!cleaned) reject(new Error('Empty signing password'))
      else resolve(cleaned)
    })
  })
}
