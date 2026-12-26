import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Client } from 'pg';
import * as schema from './schema.ts';

function createRequestDatabase(client: Client) {
  return drizzle(client, { schema });
}

type RequestDatabase = ReturnType<typeof createRequestDatabase>;
const databaseContext = new AsyncLocalStorage<RequestDatabase>();

// Each Worker request gets its own pg Client. Hyperdrive owns the shared
// connection pool, so a process-wide pg Pool must not be reused across
// request contexts in the Workers runtime.
export const db = new Proxy({} as RequestDatabase, {
  get(_target, property) {
    const activeDatabase = databaseContext.getStore();
    if (!activeDatabase) {
      throw new Error('Database access attempted outside an active API request.');
    }
    const value = Reflect.get(activeDatabase, property, activeDatabase);
    return typeof value === 'function' ? value.bind(activeDatabase) : value;
  },
});

export async function attachRequestDatabase(
  _req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const client = new Client({
    host: process.env.SQL_HOST,
    port: Number(process.env.SQL_PORT || 5432),
    user: process.env.SQL_USER,
    password: process.env.SQL_PASSWORD,
    database: process.env.SQL_DB_NAME,
    ssl: process.env.CLOUDFLARE_WORKER === 'true'
      ? false
      : { rejectUnauthorized: false },
    connectionTimeoutMillis: 15000,
  });

  try {
    await client.connect();
  } catch (error) {
    try {
      await client.end();
    } catch {
      // Preserve the original connection error.
    }
    next(error);
    return;
  }

  let closed = false;
  const closeClient = () => {
    if (closed) return;
    closed = true;
    void client.end().catch((error) => {
      console.error('Failed to close request PostgreSQL client:', error);
    });
  };

  res.once('finish', closeClient);
  res.once('close', closeClient);
  databaseContext.run(createRequestDatabase(client), () => next());
}
