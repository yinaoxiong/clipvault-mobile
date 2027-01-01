import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

export const EXPECTED_DESKTOP_COMMIT = '9085b01a3abc32fe3022c1ef1b5bbe258f8a9fac'

export function resolveDesktopRepoDir() {
  const raw = process.env.UTOOLS_CLIPVAULT_DIR?.trim()
  if (!raw) {
    throw new Error(
      'UTOOLS_CLIPVAULT_DIR is required for desktop interoperability scripts/tests (fail-fast; never silently skipped).',
    )
  }
  const repoDir = path.resolve(raw)
  if (!existsSync(path.join(repoDir, 'src/preload/sync/index.ts'))) {
    throw new Error(`Invalid UTOOLS_CLIPVAULT_DIR (missing src/preload/sync/index.ts): ${repoDir}`)
  }
  if (!existsSync(path.join(repoDir, 'src/preload/transfer/index.ts'))) {
    throw new Error(
      `Invalid UTOOLS_CLIPVAULT_DIR (missing src/preload/transfer/index.ts — desktop file transfer module required): ${repoDir}`,
    )
  }
  try {
    execFileSync('git', ['-C', repoDir, 'merge-base', '--is-ancestor', EXPECTED_DESKTOP_COMMIT, 'HEAD'], {
      stdio: 'ignore',
    })
  } catch {
    const head = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    throw new Error(
      `UTOOLS_CLIPVAULT_DIR HEAD (${head}) does not descend from required baseline commit ${EXPECTED_DESKTOP_COMMIT}`,
    )
  }
  return repoDir
}

/**
 * Bundle desktop TypeScript modules in memory via esbuild so Node can load them
 * cleanly despite TS parameter properties and Bundler extensionless directory imports.
 * Never mutates anything inside UTOOLS_CLIPVAULT_DIR.
 */
export async function loadDesktopModules(repoDir = resolveDesktopRepoDir()) {
  const entry = `
    export * as crypto from ${JSON.stringify(path.join(repoDir, 'src/preload/crypto/index.ts'))};
    export * as stream from ${JSON.stringify(path.join(repoDir, 'src/preload/crypto/stream.ts'))};
    export * as storage from ${JSON.stringify(path.join(repoDir, 'src/preload/storage/index.ts'))};
    export * as sync from ${JSON.stringify(path.join(repoDir, 'src/preload/sync/index.ts'))};
    export * as transfer from ${JSON.stringify(path.join(repoDir, 'src/preload/transfer/index.ts'))};
    export * as model from ${JSON.stringify(path.join(repoDir, 'src/preload/storage/model.ts'))};
    export * as shared from ${JSON.stringify(path.join(repoDir, 'src/shared/index.ts'))};
    export * as mock from ${JSON.stringify(path.join(repoDir, 'tests/sync/mock.ts'))};
  `
  const result = await build({
    stdin: {
      contents: entry,
      resolveDir: repoDir,
      loader: 'ts',
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'external',
  })
  const code = result.outputFiles[0].text
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
  return await import(dataUrl)
}

export function fileUrl(p) {
  return pathToFileURL(p).href
}
