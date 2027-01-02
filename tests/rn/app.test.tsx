import React from 'react'
import { afterEach, beforeEach, expect, it, jest } from '@jest/globals'
import { act, cleanup, fireEvent, fireEventAsync, renderAsync, screen, waitFor } from '@testing-library/react-native'
import App from '../../App'
import { clipVaultNative as bridge, eventNames } from '../../modules/clipvault-native/mocks/ClipVaultNative'
import { MobileClipboardStore } from '../../src/core/storage'
import { openExpoSqliteDriver } from '../../src/core/expo-sqlite-driver'
import { MobileSyncEngine } from '../../src/core/sync-engine'
import { createNodeSqliteDriver } from '../helpers/node-adapters'

jest.mock('../../modules/clipvault-native/src', () => require('../../modules/clipvault-native/mocks/ClipVaultNative'))
jest.mock('../../src/core/expo-sqlite-driver', () => ({ openExpoSqliteDriver: jest.fn() }))
jest.mock('react-native-safe-area-context', () => require('react-native-safe-area-context/jest/mock').default)

let db: ReturnType<typeof createNodeSqliteDriver>
const config = {
  endpoint: 'http://127.0.0.1:8099/dav', prefix: 'clipvault', username: 'test',
  password: 'test-only', passphrase: 'test-passphrase',
}
beforeEach(() => {
  jest.useFakeTimers()
  db = createNodeSqliteDriver()
  jest.mocked(openExpoSqliteDriver).mockReturnValue(db.driver)
  jest.spyOn(MobileSyncEngine.prototype, 'pull').mockResolvedValue({
    changed: false, fetchedPeers: 0, skippedPeers: 0, fallbackSnapshots: 0, lastSyncedAt: 1,
  })
})
afterEach(() => {
  cleanup()
  db.close()
  jest.useRealTimers()
})

const press = (id: string) => fireEventAsync.press(screen.getByTestId(id))
const input = (id: string, value: string) => fireEvent.changeText(screen.getByTestId(id), value)
async function mountApp() {
  const drain = jest.spyOn(bridge, 'drainPendingSharedFiles')
  await renderAsync(<App />)
  await waitFor(() => expect(drain).toHaveBeenCalledTimes(1))
}

it('starts once and renders each tab with all native subscriptions', async () => {
  const listen = jest.spyOn(bridge, 'addListener')
  const initialize = jest.spyOn(bridge, 'getDeviceId')
  await mountApp()
  expect(listen.mock.calls.map(([event]) => event).sort()).toEqual([...eventNames].sort())
  await press('tab-transfers')
  expect(screen.getByTestId('tab-ns-asr')).toBeTruthy()
  await press('tab-settings')
  expect(screen.getByTestId('input-webdav-url')).toBeTruthy()
  await press('tab-history')
  expect(screen.getByPlaceholderText(/搜索历史/)).toBeTruthy()
  expect(initialize).toHaveBeenCalledTimes(1)
})

it('opens and dismisses the full inline history record from SQLite', async () => {
  new MobileClipboardStore(db.driver)
  db.driver.exec(`INSERT INTO items(id,kind,created_at,updated_at,preview,rev_at,rev_device,rev_seq,payload_type,inline_json)
    VALUES ('id','text',1,2,'Short preview',2,'peer',1,'inline','{"kind":"text","text":"Full text from SQLite"}')`)
  await mountApp()
  expect(screen.queryByText('Full text from SQLite')).toBeNull()
  fireEvent.press(await screen.findByText('Short preview'))
  expect(await screen.findByText('Full text from SQLite')).toBeTruthy()
  fireEvent.press(screen.getByLabelText('关闭详情'))
  expect(screen.queryByText('Full text from SQLite')).toBeNull()
})

it('rejects an empty endpoint and shows connection and save results', async () => {
  const save = jest.spyOn(bridge, 'saveSyncConfig')
  await mountApp()
  await press('tab-settings')
  await press('btn-save-settings')
  expect(screen.getByText('请填写 WebDAV 服务器地址')).toBeTruthy()
  expect(save).not.toHaveBeenCalled()
  input('input-webdav-url', '  ' + config.endpoint + ' ')
  for (const field of ['prefix', 'username', 'password', 'passphrase'] as const) {
    input('input-webdav-' + field, config[field])
  }
  await press('btn-test-webdav')
  expect(await screen.findByText(/主口令校验通过/)).toBeTruthy()
  await press('btn-save-settings')
  expect(await screen.findByText(/配置已加密写入 Android Keystore/)).toBeTruthy()
  expect(JSON.parse(save.mock.calls[0][0])).toEqual(config)
})

it('routes the same audio URI to transfers or ASR only after explicit confirmation', async () => {
  const uri = 'content://media/external/audio/media/42'
  jest.spyOn(bridge, 'getSyncConfig').mockResolvedValue(JSON.stringify(config))
  jest.spyOn(bridge, 'pickTransferFiles').mockResolvedValue([uri])
  const upload = jest.spyOn(bridge, 'uploadTransferUri').mockResolvedValue({})
  const list = jest.spyOn(bridge, 'listTransfers')
  await mountApp()
  await press('tab-transfers')
  await waitFor(() => expect(list).toHaveBeenCalledWith(false, 'transfers'))
  await press('btn-pick-transfer-files')
  await waitFor(() => expect(upload).toHaveBeenCalledWith(uri, false, expect.any(String), 'transfers', ''))
  await press('tab-ns-asr')
  await waitFor(() => expect(list).toHaveBeenCalledWith(false, 'inbox/asr'))
  await press('btn-send-to-asr')
  await screen.findByTestId('asr-title')
  input('asr-title', '  Meeting ')
  input('asr-participants', 'Ada， Lin')
  input('asr-speakers', '2')
  expect(upload).toHaveBeenCalledTimes(1)
  await press('btn-confirm-asr')
  await waitFor(() => expect(upload).toHaveBeenCalledTimes(2))
  const [file, oversize, , namespace, json] = upload.mock.calls[1]
  expect([file, oversize, namespace]).toEqual([uri, false, 'inbox/asr'])
  expect(JSON.parse(json)).toEqual({ title: 'Meeting', participants: ['Ada', 'Lin'], speakers: 2 })
  await press('tab-ns-transfers')
  await waitFor(() => expect(list).toHaveBeenLastCalledWith(false, 'transfers'))
})

async function openTransfers() {
  jest.spyOn(bridge, 'getSyncConfig').mockResolvedValue(JSON.stringify(config))
  const listen = jest.spyOn(bridge, 'addListener')
  await mountApp()
  await press('tab-transfers')
  const pending = listen.mock.calls.find(([name]) => name === 'onPendingSharedFiles')![1]
  return async (uriString: string) => {
    jest.mocked(bridge.drainPendingSharedFiles).mockResolvedValueOnce([{ uriString, namespace: 'inbox/asr' }])
    await act(async () => { pending({ ts: 1 }) })
    await screen.findByTestId('asr-title')
  }
}

it.each(['confirm', 'cancel'])('keeps a second share separate when we %s the first batch', async action => {
  const first = 'content://media/external/audio/media/101'
  const second = 'content://media/external/audio/media/102'
  jest.spyOn(bridge, 'pickTransferFiles').mockResolvedValue([first])
  const upload = jest.spyOn(bridge, 'uploadTransferUri').mockResolvedValue({})
  const share = await openTransfers()
  await press('btn-send-to-asr')
  input('asr-title', 'First title')
  input('asr-participants', 'Ada')
  input('asr-speakers', '1')
  await share(second)
  expect(screen.getByTestId('asr-title').props.value).toBe('First title')
  expect(upload).not.toHaveBeenCalled()
  if (action === 'confirm') {
    await press('btn-confirm-asr')
    expect(upload).toHaveBeenCalledWith(first, false, expect.any(String), 'inbox/asr',
      JSON.stringify({ title: 'First title', participants: ['Ada'], speakers: 1 }))
  } else {
    await fireEventAsync.press(screen.getByText('取消'))
  }
  expect(upload).toHaveBeenCalledTimes(action === 'confirm' ? 1 : 0)
  for (const field of ['asr-title', 'asr-participants', 'asr-speakers']) {
    expect(screen.getByTestId(field).props.value).toBe('')
  }
  await press('btn-confirm-asr')
  expect(upload).toHaveBeenLastCalledWith(second, false, expect.any(String), 'inbox/asr', '')
  expect(upload).toHaveBeenCalledTimes(action === 'confirm' ? 2 : 1)
  expect(screen.queryByTestId('asr-title')).toBeNull()
})

it.each(['delete', 'detail'])('closes a stale %s dialog when an ASR share changes the target', async action => {
  jest.spyOn(bridge, 'listTransfers').mockResolvedValueOnce([{
    id: '1'.repeat(32), version: 1, layout: 'single', name: 'ordinary.wav', size: 1024,
    mime: 'audio/wav', sha256: '2'.repeat(64), chunkSize: 65536, createdAt: 1,
    senderDeviceId: 'desktop', senderLabel: 'Desktop',
  }])
  const remove = jest.spyOn(bridge, 'deleteTransfer')
  const download = jest.spyOn(bridge, 'downloadTransferToDownloads')
  const open = jest.spyOn(bridge, 'openTransferFile')
  const share = await openTransfers()
  const isDelete = action === 'delete'
  const dialog = isDelete ? '确认删云端' : '保存到下载'
  await fireEventAsync.press(await screen.findByText(isDelete ? '删云端' : 'ordinary.wav'), { stopPropagation() {} })
  expect(screen.getByText(dialog)).toBeTruthy()
  await share('content://media/external/audio/media/103')
  await fireEventAsync.press(screen.getByText('取消'))
  expect(screen.queryByText(dialog)).toBeNull()
  expect(remove).not.toHaveBeenCalled()
  expect(download).not.toHaveBeenCalled()
  expect(open).not.toHaveBeenCalled()
})
