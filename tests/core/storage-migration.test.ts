import { readFileSync } from 'node:fs'
import { afterAll, afterEach, expect, it } from 'vitest'
import { MobileClipboardStore } from '../../src/core/storage'
import { createNodeSqliteDriver } from '../helpers/node-adapters'

const legacy = readFileSync('tests/core/v0.2.0.sql', 'utf8')
const tables = ['items', 'tombstones', 'peer_cursors', 'seen_shards', 'sync_meta']
const db = createNodeSqliteDriver()
const { driver } = db
const version = () => driver.get('PRAGMA user_version')?.user_version
const snapshot = () => tables.map(table => driver.all('SELECT * FROM ' + table))
afterAll(db.close)
afterEach(() => {
  for (const table of tables) driver.exec('DROP TABLE IF EXISTS ' + table)
  driver.exec('PRAGMA user_version = 0')
})

it('upgrades the unversioned v0.2.0 schema with all rows intact, exactly once', () => {
  driver.exec(legacy)
  driver.exec(`
    INSERT INTO items VALUES ('i','text',1,2,1,1,'["tag"]','note',3,'abc','app',4,'peer',5,
      'inline','{"kind":"text","text":"abc"}',NULL,NULL,'hash','abc');
    INSERT INTO tombstones VALUES ('gone',6,'peer',7);
    INSERT INTO peer_cursors VALUES ('peer','fp','snapshot',8,9);
    INSERT INTO seen_shards VALUES ('shard','peer');
    INSERT INTO sync_meta VALUES ('device','test');
  `)
  expect(version()).toBe(0)
  const before = snapshot()
  new MobileClipboardStore(driver)
  expect(version()).toBe(1)
  expect(snapshot()).toEqual(before)
  new MobileClipboardStore({ ...driver, exec() { throw new Error('unexpected DDL') } })
  expect(snapshot()).toEqual(before)
})

it('creates a new database and refuses to downgrade a future one', () => {
  new MobileClipboardStore(driver)
  expect(snapshot()).toEqual(tables.map(() => []))
  expect(version()).toBe(1)
  driver.exec('PRAGMA user_version = 2')
  expect(() => new MobileClipboardStore(driver)).toThrow(/version/)
  expect(version()).toBe(2)
})

it('rolls back the schema together with its version on failure', () => {
  expect(() => new MobileClipboardStore({ ...driver, exec(sql) {
    driver.exec(sql)
    if (sql.includes('user_version')) throw new Error('interrupted')
  } })).toThrow('interrupted')
  expect(version()).toBe(0)
  expect(driver.all("SELECT name FROM sqlite_master WHERE type='table'")).toEqual([])
})
