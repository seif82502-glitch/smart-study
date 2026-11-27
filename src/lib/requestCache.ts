type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

interface CacheEntry {
  expiresAt: number;
  pending: Promise<Response> | null;
  response: Response | null;
}

const CACHE_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 128;
const responseCache = new Map<string, CacheEntry>();

export function clearRequestCache(): void {
  responseCache.clear();
}

function getRequestCacheKey(input: RequestInfo | URL, init: RequestInit): string {
  const request = typeof Request !== 'undefined' && input instanceof Request ? input : null;
  const url = request?.url ?? input.toString();
  const headers = new Headers(request?.headers);
  new Headers(init.headers).forEach((value, name) => headers.set(name, value));
  const headerKey = Array.from(headers.entries())
    .sort(([nameA], [nameB]) => nameA.localeCompare(nameB))
    .map(([name, value]) => `${name}:${value}`)
    .join('\n');

  return `${url}\n${init.credentials ?? request?.credentials ?? 'same-origin'}\n${headerKey}`;
}

function pruneCache(now: number): void {
  for (const [key, entry] of responseCache) {
    if (!entry.pending && entry.expiresAt <= now) responseCache.delete(key);
  }
  while (responseCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = responseCache.keys().next().value;
    if (oldestKey === undefined) break;
    responseCache.delete(oldestKey);
  }
}

export async function cachedFetch(
  input: RequestInfo | URL,
  init: RequestInit = {},
  fetcher: Fetcher = fetch
): Promise<Response> {
  const request = typeof Request !== 'undefined' && input instanceof Request ? input : null;
  const method = (init.method ?? request?.method ?? 'GET').toUpperCase();
  const cacheMode = init.cache ?? request?.cache;

  if (
    method !== 'GET' ||
    cacheMode === 'no-store' ||
    cacheMode === 'no-cache' ||
    cacheMode === 'reload'
  ) {
    if (method !== 'GET') clearRequestCache();
    return fetcher(input, init);
  }

  const now = Date.now();
  pruneCache(now);
  const key = getRequestCacheKey(input, init);
  const cached = responseCache.get(key);
  if (cached?.response && cached.expiresAt > now) return cached.response.clone();
  if (cached?.pending) return (await cached.pending).clone();

  const entry: CacheEntry = { expiresAt: 0, pending: null, response: null };
  entry.pending = fetcher(input, init);
  responseCache.set(key, entry);

  try {
    const response = await entry.pending;
    const cacheControl = response.headers.get('cache-control') ?? '';
    if (response.ok && !/\bno-store\b/i.test(cacheControl)) {
      entry.response = response.clone();
      entry.expiresAt = Date.now() + CACHE_TTL_MS;
    } else {
      responseCache.delete(key);
    }
    entry.pending = null;
    pruneCache(Date.now());
    return response;
  } catch (error) {
    responseCache.delete(key);
    throw error;
  }
}
