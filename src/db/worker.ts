import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";
import * as schema from "./schema";

export interface WorkerEnv {
  HYPERDRIVE: {
    connectionString: string;
  };
}

export async function createWorkerDb(env: WorkerEnv) {
  const client = new Client({
    connectionString: env.HYPERDRIVE.connectionString,
  });

  await client.connect();

  const db = drizzle(client, { schema });

  return { db, client };
}