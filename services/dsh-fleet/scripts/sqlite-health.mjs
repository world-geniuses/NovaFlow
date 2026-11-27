import { DatabaseSync } from 'node:sqlite';

export function verifyDatabase(databasePath, coreTables) {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').get()?.integrity_check;
    if (integrity !== 'ok') throw new Error(`完整性检查失败：${databasePath} → ${integrity}`);

    const present = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name),
    );
    for (const table of coreTables) {
      if (!present.has(table)) throw new Error(`缺少核心表：${table}`);
      db.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get();
    }
    return coreTables;
  } finally {
    db.close();
  }
}
