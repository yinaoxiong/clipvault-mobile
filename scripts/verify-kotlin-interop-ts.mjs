import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const interopDir = path.resolve(
  process.argv[2] ||
    process.env.KOTLIN_INTEROP_OUT ||
    path.join(repoRoot, 'modules/clipvault-native/android/build/kotlin-interop-out'),
)

async function main() {
  const expectedPath = path.join(interopDir, 'expected.json')
  if (!existsSync(expectedPath)) {
    throw new Error(`Missing kotlin-interop-out expected.json at ${expectedPath}`)
  }
  const expected = JSON.parse(readFileSync(expectedPath, 'utf8'))

  // Load our own TS sync engine & Node test adapters in memory via esbuild so CI can run this with zero extra tooling.
  const bundle = await build({
    stdin: {
      contents: `
        export { MobileClipboardStore } from './src/core/storage';
        export { MobileSyncEngine } from './src/core/sync-engine';
        export { WebDavRemoteStore } from './src/core/webdav';
        export {
          createMemoryBlobCache,
          createNodeCryptoProvider,
          createNodeSqliteDriver,
          startMockWebDavServer,
        } from './tests/helpers/node-adapters';
      `,
      resolveDir: repoRoot,
      loader: 'ts',
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'external',
  })
  const mod = await import(
    `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text, 'utf8').toString('base64')}`,
  )

  const dav = await mod.startMockWebDavServer()
  const { driver, close: closeDb } = mod.createNodeSqliteDriver()
  try {
    for (const [remoteKey, info] of Object.entries(expected.files)) {
      dav.seedFile(remoteKey, readFileSync(path.join(interopDir, info.file)))
    }
    const store = new mod.MobileClipboardStore(driver)
    const engine = new mod.MobileSyncEngine({
      store,
      remote: new mod.WebDavRemoteStore({
        type: 'webdav',
        endpoint: dav.endpoint,
        username: dav.username,
        password: dav.password,
      }),
      crypto: mod.createNodeCryptoProvider(),
      blobCache: mod.createMemoryBlobCache(),
      config: {
        endpoint: dav.endpoint,
        prefix: expected.prefix,
        username: dav.username,
        password: dav.password,
        passphrase: expected.passphrase,
      },
    })
    const res = await engine.pull()
    if (store.countAll() !== expected.expectedShardCount) {
      throw new Error(`Expected ${expected.expectedShardCount} items, got ${store.countAll()}`)
    }
    const largeHash = createHash('sha256')
      .update(JSON.stringify({ kind: 'text', text: expected.expectedLargeText }))
      .digest('hex')
    const imgHash = createHash('sha256')
      .update(JSON.stringify({ kind: 'image', dataUrl: expected.expectedImageDataUrl }))
      .digest('hex')

    const items = store.queryItems({ limit: 50 }).items
    const largeItem = items.find((it) => it.payload.type === 'blob' && it.payload.hash === largeHash)
    const imgItem = items.find((it) => it.payload.type === 'blob' && it.payload.hash === imgHash)
    if (!largeItem || !imgItem) {
      throw new Error('Missing expected blob items by content hash in Kotlin -> Mobile TS interop check')
    }
    if (largeItem.id === largeHash || imgItem.id === imgHash) {
      throw new Error('Mobile-sent item IDs must be distinct from contentHash')
    }
    const large = await engine.fetchItemContent(largeItem.id)
    const img = await engine.fetchItemContent(imgItem.id)
    if (large?.kind !== 'text' || large.text !== expected.expectedLargeText) {
      throw new Error('Large text blob mismatch in Kotlin -> Mobile TS interop check')
    }
    if (img?.kind !== 'image' || img.dataUrl !== expected.expectedImageDataUrl) {
      throw new Error('Image blob mismatch in Kotlin -> Mobile TS interop check')
    }
    console.log(
      `CI Kotlin -> Mobile TS interop verified: ${store.countAll()} items, 2 blobs, pulled=${res.fetchedPeers} peer(s).`,
    )
  } finally {
    closeDb()
    await dav.close()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
