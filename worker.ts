// Cloudflare Worker entry point: Express API + static frontend assets.
import { createServer } from "node:http";
import { handleAsNodeRequest } from "cloudflare:node";

export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  HYPERDRIVE: { connectionString: string };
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
      process.env.UPLOADS_DIR = "/tmp/smart-study/uploads";
      process.env.CURRICULUM_STORAGE_DIR = "/tmp/smart-study/curriculum";

      // Import only after the Hyperdrive settings are available to src/db/index.ts.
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
        return await handleApi(request);
      } catch (error) {
        const detail = error instanceof Error
          ? { name: error.name, message: error.message, stack: error.stack, cause: error.cause instanceof Error ? { name: error.cause.name, message: error.cause.message, stack: error.cause.stack } : error.cause }
          : { value: String(error) };
        console.error("Smart Study API initialization failed:", JSON.stringify(detail));
        return Response.json(
          { error: "The Smart Study API could not start. Check the database connection and Worker configuration." },
          { status: 503 },
        );
      }
    }

    return env.ASSETS.fetch(request);
  },
};
