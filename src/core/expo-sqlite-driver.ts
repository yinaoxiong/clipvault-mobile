import * as SQLite from 'expo-sqlite'
import type { SqlDriver, SqlParam } from './storage'

export function openExpoSqliteDriver(dbName = 'clipvault-mobile.db'): SqlDriver {
  const db = SQLite.openDatabaseSync(dbName)
  return {
    exec(sql: string) {
      db.execSync(sql)
    },
    run(sql: string, params: SqlParam[] = []) {
      db.runSync(sql, params)
    },
    get<T extends Record<string, unknown>>(sql: string, params: SqlParam[] = []) {
      const row = db.getFirstSync<T>(sql, params)
      return row ?? undefined
    },
    all<T extends Record<string, unknown>>(sql: string, params: SqlParam[] = []) {
      return db.getAllSync<T>(sql, params)
    },
    withTransaction<T>(fn: () => T): T {
      let result!: T
      db.withTransactionSync(() => {
        result = fn()
      })
      return result
    },
  }
}
