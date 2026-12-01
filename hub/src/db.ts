import mysql from 'mysql2/promise';
import { loadConfig } from './config.js';

let pool: mysql.Pool | null = null;

export function db(): mysql.Pool {
  if (!pool) {
    const url = loadConfig().HUB_DB_URL;
    pool = mysql.createPool({
      uri: url,
      waitForConnections: true,
      connectionLimit: 10,
      // JSON 列自动 parse 成对象，写入走 ? 占位符 JSON.stringify
      namedPlaceholders: false,
      timezone: 'Z',
    });
  }
  return pool;
}

/** 简单查询封装：rows[T] | [] */
export async function q<T = mysql.RowDataPacket>(sql: string, params: unknown[] = []): Promise<T[]> {
  const [rows] = await db().query<mysql.RowDataPacket[]>(sql, params);
  return rows as unknown as T[];
}

/** 执行写语句，返回影响行数/插入 id */
export async function exec(sql: string, params: unknown[] = []): Promise<{ affectedRows: number; insertId: number }> {
  const [ret] = await db().query<mysql.ResultSetHeader>(sql, params);
  const r = ret as unknown as mysql.ResultSetHeader;
  return { affectedRows: r.affectedRows ?? 0, insertId: r.insertId ?? 0 };
}

export async function closeDb(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}
