// Cloudflare Worker entry point: Express API + static frontend assets.
import { createServer } from "node:http";
import { handleAsNodeRequest } from "cloudflare:node";
import { withRequestDatabase } from "./src/db/index.ts";

export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  HYPERDRIVE: { connectionString: string };
  TEAMILY_SERVER_KEY?: string;
  TEAMILY_AGENT_ID?: string;
}

type ApiHandler = (request: Request) => Promise<Response>;
let apiHandlerPromise: Promise<ApiHandler> | undefined;

function getApiHandler(env: Env): Promise<ApiHandler> {
  if (!apiHandlerPromise) {
    apiHandlerPromise = (async () => {
      // Adapt the existing PostgreSQL configuration to Cloudflare Hyperdrive.
      const databaseUrl = new URL(env.HYPERDRIVE.connectionString);
      process.env.SQL_HOST = databaseUrl.hostname;
      process.env.SQL_PORT = databaseUrl.port || "5432";
      process.env.SQL_USER = decodeURIComponent(databaseUrl.username);
      process.env.SQL_PASSWORD = decodeURIComponent(databaseUrl.password);
      process.env.SQL_DB_NAME = decodeURIComponent(databaseUrl.pathname.slice(1));
      process.env.NODE_ENV = "production";
      process.env.CLOUDFLARE_WORKER = "true";
      process.env.TEAMILY_SERVER_KEY = env.TEAMILY_SERVER_KEY ?? "";
      if (env.TEAMILY_AGENT_ID) process.env.TEAMILY_AGENT_ID = env.TEAMILY_AGENT_ID;
      process.env.UPLOADS_DIR = "/tmp/smart-study/uploads";
      process.env.CURRICULUM_STORAGE_DIR = "/tmp/smart-study/curriculum";

      // Import only after Hyperdrive and Teamily bindings are available.
      const { createApp } = await import("./server");
      const app = await createApp();
      const server = createServer(app);
      server.listen(3000);
      return (request: Request) => handleAsNodeRequest(3000, request);
    })().catch((error) => {
      apiHandlerPromise = undefined;
      throw error;
    });
  }
  return apiHandlerPromise;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    if (pathname.startsWith("/api/") || pathname === "/api" || pathname.startsWith("/uploads/")) {
      try {
        const handleApi = await getApiHandler(env);
        return await withRequestDatabase(env.HYPERDRIVE.connectionString, () => handleApi(request));
      } catch (error) {
        const cause = error instanceof Error && error.cause instanceof Error
          ? { name: error.cause.name, message: error.cause.message, stack: error.cause.stack }
          : error instanceof Error ? error.cause : undefined;
        const detail = error instanceof Error
          ? { name: error.name, message: error.message, stack: error.stack, cause }
          : { value: String(error) };
        console.error("Smart Study API request failed:", JSON.stringify(detail));
        return Response.json(
          { error: "The Smart Study API request failed. Check the Worker database connection and logs." },
          { status: 503 },
        );
      }
    }

    return env.ASSETS.fetch(request);
  },
};
