import { AsyncLocalStorage } from 'node:async_hooks';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Client } from 'pg';
import * as schema from './schema.ts';

function createRequestDatabase(client: Client) {
  return drizzle(client, { schema });
}

type RequestDatabase = ReturnType<typeof createRequestDatabase>;
const databaseContext = new AsyncLocalStorage<RequestDatabase>();

// Hyperdrive manages the underlying connection pool. Keep each pg Client and
// Drizzle instance scoped to the complete Worker request, not Express middleware.
export const db = new Proxy({} as RequestDatabase, {
  get(_target, property) {
    const activeDatabase = databaseContext.getStore();
    if (!activeDatabase) {
      throw new Error('Database access attempted outside an active Worker request.');
    }
    const value = Reflect.get(activeDatabase, property, activeDatabase);
    return typeof value === 'function' ? value.bind(activeDatabase) : value;
  },
});

export async function withRequestDatabase<T>(
  connectionString: string,
  handler: () => Promise<T>,
): Promise<T> {
  const databaseUrl = new URL(connectionString);
  const client = new Client({
    host: databaseUrl.hostname,
    port: Number(databaseUrl.port || 5432),
    user: decodeURIComponent(databaseUrl.username),
    password: decodeURIComponent(databaseUrl.password),
    database: decodeURIComponent(databaseUrl.pathname.slice(1)),
    ssl: false,
    connectionTimeoutMillis: 15000,
  });

  await client.connect();
  try {
    return await databaseContext.run(createRequestDatabase(client), handler);
  } finally {
    try {
      await client.end();
    } catch (error) {
      console.error('Failed to close request PostgreSQL client:', error);
    }
  }
}
