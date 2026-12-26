import { randomUUID } from 'node:crypto';

const DEFAULT_BASE_URL = 'https://teamily.ai/v1';
const DEFAULT_AGENT_ID = 'e7e12ea3-be65-4f72-8c16-fce81f367839';
const MAX_INPUT_LENGTH = 32_000;

export type TeamilyThread =
  | { mode: 'new' }
  | { mode: 'continue'; id: string };

export interface TeamilyArtifactReference {
  id?: string;
  name?: string;
  url?: string;
  type?: string;
  mime_type?: string;
  [key: string]: unknown;
}

export interface TeamilyOutput {
  text?: string;
  structured?: unknown;
  artifacts?: TeamilyArtifactReference[];
  [key: string]: unknown;
}

export interface TeamilyRun {
  run_id: string;
  thread_id: string;
  session_id?: string;
  status: string;
  output?: TeamilyOutput;
  usage?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  poll_url?: string;
  events_url?: string;
  approval?: unknown;
  error?: TeamilyFailure;
  [key: string]: unknown;
}

export interface TeamilyFailure {
  type?: string;
  code?: string;
  message: string;
  request_id?: string;
  [key: string]: unknown;
}

export interface TeamilyStreamEvent {
  id?: string;
  event: string;
  data: unknown;
}

export interface TeamilyResponseRequest {
  input: string;
  thread: TeamilyThread;
  user?: string;
  context?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  attachments?: { file_id?: string; filename?: string; url?: string }[];
  waitMs?: number;
  stream?: boolean;
  idempotencyKey?: string;
}

export interface TeamilyClientOptions {
  serverKey?: string;
  baseUrl?: string;
  agentId?: string;
  fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
  maxPollDurationMs?: number;
  requestTimeoutMs?: number;
  createIdempotencyKey?: () => string;
}

export class TeamilyClientError extends Error {
  status: number;
  code: string;
  requestId?: string;
  runId?: string;
  threadId?: string;
  details?: unknown;

  constructor(
    message: string,
    params: {
      status?: number;
      code?: string;
      requestId?: string;
      runId?: string;
      threadId?: string;
      details?: unknown;
      cause?: unknown;
    } = {}
  ) {
    super(message, { cause: params.cause });
    this.name = 'TeamilyClientError';
    this.status = params.status ?? 502;
    this.code = params.code ?? 'TEAMILY_API_ERROR';
    this.requestId = params.requestId;
    this.runId = params.runId;
    this.threadId = params.threadId;
    this.details = params.details;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function getRunPayload(payload: unknown): Record<string, unknown> {
  if (!isRecord(payload)) {
    throw new TeamilyClientError('Teamily returned an invalid response body.', {
      code: 'INVALID_RESPONSE',
    });
  }
  if (isRecord(payload.run)) return { ...payload, ...payload.run };
  if (isRecord(payload.data) && typeof payload.data.run_id === 'string') {
    return { ...payload, ...payload.data };
  }
  return payload;
}

function readFailure(payload: unknown, status: number): TeamilyClientError {
  const root = isRecord(payload) ? payload : {};
  const failure = isRecord(root.error) ? root.error : root;
  return new TeamilyClientError(
    getString(failure.message) ?? `Teamily request failed with HTTP ${status}.`,
    {
      status,
      code: getString(failure.code) ?? 'TEAMILY_HTTP_ERROR',
      requestId: getString(failure.request_id),
      details: failure,
    }
  );
}

function toRun(payload: unknown, fallback?: Partial<TeamilyRun>): TeamilyRun {
  const run = getRunPayload(payload);
  const runId = getString(run.run_id) ?? fallback?.run_id;
  const threadId = getString(run.thread_id) ?? fallback?.thread_id;
  const status = getString(run.status) ?? (runId ? 'running' : undefined);

  if (!runId || !threadId || !status) {
    throw new TeamilyClientError('Teamily response is missing run_id, thread_id, or status.', {
      code: 'INVALID_RESPONSE',
      details: run,
    });
  }

  const rawOutput = isRecord(run.output) ? run.output : undefined;
  const structured =
    rawOutput?.structured ??
    run.structured_result ??
    run.result;
  const artifacts = rawOutput?.artifacts;
  return {
    ...run,
    run_id: runId,
    thread_id: threadId,
    status,
    output: rawOutput
      ? {
          ...rawOutput,
          ...(structured !== undefined ? { structured } : {}),
          ...(Array.isArray(artifacts) ? { artifacts: artifacts.filter(isRecord) as TeamilyArtifactReference[] } : {}),
        }
      : structured !== undefined
        ? { structured }
        : undefined,
    poll_url: getString(run.poll_url) ?? fallback?.poll_url,
    events_url: getString(run.events_url) ?? fallback?.events_url,
    approval: run.approval ?? run.approval_request ?? run.required_approval,
  };
}

function ensureSuccessfulRun(run: TeamilyRun): TeamilyRun {
  if (run.status === 'failed' || run.status === 'error') {
    throw new TeamilyClientError(run.error?.message ?? 'The Teamily run failed.', {
      status: 502,
      code: run.error?.code ?? 'RUN_FAILED',
      requestId: run.error?.request_id,
      runId: run.run_id,
      threadId: run.thread_id,
      details: run.error,
    });
  }
  return run;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    throw new TeamilyClientError('Teamily returned a non-JSON response.', {
      status: response.status,
      code: 'INVALID_RESPONSE',
      cause: error,
    });
  }
}

function resolveSseUrl(value: string | undefined, baseUrl: string, runId: string): string {
  const fallback = `${baseUrl}/runs/${encodeURIComponent(runId)}/events`;
  if (!value) return fallback;

  const url = new URL(value, baseUrl);
  const base = new URL(baseUrl);
  if (url.origin !== base.origin || !url.pathname.startsWith(`${base.pathname}/runs/`)) {
    throw new TeamilyClientError('Teamily returned an invalid events URL.', {
      code: 'INVALID_RESPONSE',
    });
  }
  return url.href;
}

async function* readSseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<TeamilyStreamEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      let boundary = buffer.search(/\r?\n\r?\n/);
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        const separator = buffer.slice(boundary).match(/^\r?\n\r?\n/)?.[0] ?? '\n\n';
        buffer = buffer.slice(boundary + separator.length);
        const event = parseSseFrame(frame);
        if (event) yield event;
        boundary = buffer.search(/\r?\n\r?\n/);
      }

      if (done) break;
    }

    if (buffer.trim()) {
      const event = parseSseFrame(buffer);
      if (event) yield event;
    }
  } finally {
    reader.releaseLock();
  }
}

function parseSseFrame(frame: string): TeamilyStreamEvent | null {
  let id: string | undefined;
  let event = 'message';
  const dataLines: string[] = [];

  for (const line of frame.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    const separator = line.indexOf(':');
    const field = separator < 0 ? line : line.slice(0, separator);
    const value = separator < 0 ? '' : line.slice(separator + 1).replace(/^ /, '');
    if (field === 'id') id = value;
    if (field === 'event') event = value || event;
    if (field === 'data') dataLines.push(value);
  }

  if (dataLines.length === 0) return null;
  const rawData = dataLines.join('\n');
  let data: unknown = rawData;
  try {
    data = JSON.parse(rawData) as unknown;
  } catch {
    data = { text: rawData };
  }
  return { id, event, data };
}

function mergeStreamPayload(current: TeamilyRun, data: unknown): TeamilyRun {
  if (!isRecord(data)) return current;
  const incoming = isRecord(data.run) ? data.run : data;
  const output = isRecord(incoming.output) ? (incoming.output as TeamilyOutput) : current.output;
  return {
    ...current,
    ...incoming,
    run_id: getString(incoming.run_id) ?? current.run_id,
    thread_id: getString(incoming.thread_id) ?? current.thread_id,
    status: getString(incoming.status) ?? current.status,
    output,
  };
}

function appendArtifacts(
  artifacts: TeamilyArtifactReference[],
  value: unknown
): TeamilyArtifactReference[] {
  if (Array.isArray(value)) {
    return [...artifacts, ...value.filter(isRecord) as TeamilyArtifactReference[]];
  }
  if (isRecord(value)) return [...artifacts, value as TeamilyArtifactReference];
  return artifacts;
}

export class TeamilyAgentClient {
  private readonly serverKey: string | undefined;
  private readonly baseUrl: string;
  private readonly agentId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly pollIntervalMs: number;
  private readonly maxPollDurationMs: number;
  private readonly requestTimeoutMs: number;
  private readonly createIdempotencyKey: () => string;

  constructor(options: TeamilyClientOptions = {}) {
    this.serverKey = (options.serverKey ?? process.env.TEAMILY_SERVER_KEY)?.replace(/^\\uFEFF/, '').trim();
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.agentId = options.agentId ?? process.env.TEAMILY_AGENT_ID ?? DEFAULT_AGENT_ID;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.pollIntervalMs = options.pollIntervalMs ?? 750;
    this.maxPollDurationMs = options.maxPollDurationMs ?? 30_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 90_000;
    this.createIdempotencyKey = options.createIdempotencyKey ?? randomUUID;
  }

  async createResponse(request: TeamilyResponseRequest): Promise<TeamilyRun> {
    if (!this.serverKey) {
      throw new TeamilyClientError('TEAMILY_SERVER_KEY is not configured on the server.', {
        status: 503,
        code: 'TEAMILY_KEY_MISSING',
      });
    }
    if (!request.input.trim() || request.input.length > MAX_INPUT_LENGTH) {
      throw new TeamilyClientError('Teamily input must contain 1–32,000 characters.', {
        status: 400,
        code: 'INVALID_INPUT',
      });
    }
    if (request.thread.mode === 'continue' && !request.thread.id.trim()) {
      throw new TeamilyClientError('A thread id is required to continue a Teamily thread.', {
        status: 400,
        code: 'INVALID_THREAD',
      });
    }
    const waitMs = request.waitMs ?? 25_000;
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 60_000) {
      throw new TeamilyClientError('waitMs must be an integer between 0 and 60,000.', {
        status: 400,
        code: 'INVALID_WAIT_MS',
      });
    }

    const idempotencyKey = request.idempotencyKey ?? this.createIdempotencyKey();
    const stream = request.stream ?? false;
    const body = {
      input: request.input,
      thread: request.thread,
      user: request.user,
      context: request.context,
      metadata: request.metadata,
      attachments: request.attachments,
      wait: true,
      wait_ms: waitMs,
      stream,
    };
    const response = await this.request(
      `${this.baseUrl}/agents/${encodeURIComponent(this.agentId)}/responses`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: stream ? 'text/event-stream' : 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify(body),
      }
    );

    if (!response.ok && response.status !== 202) {
      throw readFailure(await readJson(response), response.status);
    }
    if (response.headers.get('content-type')?.includes('text/event-stream')) {
      if (!response.body) {
        throw new TeamilyClientError('Teamily returned an empty event stream.', {
          code: 'INVALID_STREAM',
        });
      }
      return ensureSuccessfulRun(
        await this.consumeEventStream(response.body, request.thread, idempotencyKey)
      );
    }

    const payload = await readJson(response);
    let run = toRun(payload, {
      thread_id: request.thread.mode === 'continue' ? request.thread.id : undefined,
    });
    if (run.status === 'running' || response.status === 202) {
      run = await this.pollUntilFinished(run);
    }
    return ensureSuccessfulRun(run);
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    if (!this.serverKey) {
      throw new TeamilyClientError('TEAMILY_SERVER_KEY is not configured on the server.', {
        status: 503,
        code: 'TEAMILY_KEY_MISSING',
      });
    }
    try {
      return await this.fetchImpl(url, {
        ...init,
        redirect: 'follow',
        signal: AbortSignal.timeout(this.requestTimeoutMs),
        headers: {
          ...Object.fromEntries(new Headers(init.headers).entries()),
          Authorization: `Bearer ${this.serverKey}`,
        },
      });
    } catch (error) {
      throw new TeamilyClientError('Could not reach the Teamily Agent API.', {
        status: 502,
        code: 'TEAMILY_NETWORK_ERROR',
        cause: error,
      });
    }
  }

  private async pollUntilFinished(initialRun: TeamilyRun): Promise<TeamilyRun> {
    const pollUrl = this.resolvePollUrl(initialRun);
    const deadline = Date.now() + this.maxPollDurationMs;
    let run = initialRun;

    while (run.status === 'running' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
      const response = await this.request(pollUrl, { method: 'GET', headers: { Accept: 'application/json' } });
      if (!response.ok && response.status !== 202) {
        throw readFailure(await readJson(response), response.status);
      }
      const payload = await readJson(response);
      run = toRun(payload, initialRun);
    }

    return run;
  }

  private resolvePollUrl(run: TeamilyRun): string {
    const fallback = `${this.baseUrl}/runs/${encodeURIComponent(run.run_id)}`;
    if (!run.poll_url) return fallback;
    const url = new URL(run.poll_url, this.baseUrl);
    const base = new URL(this.baseUrl);
    if (url.origin !== base.origin || !url.pathname.startsWith(`${base.pathname}/runs/`)) {
      throw new TeamilyClientError('Teamily returned an invalid poll URL.', {
        code: 'INVALID_RESPONSE',
        runId: run.run_id,
        threadId: run.thread_id,
      });
    }
    return url.href;
  }

  private async consumeEventStream(
    body: ReadableStream<Uint8Array>,
    thread: TeamilyThread,
    idempotencyKey: string
  ): Promise<TeamilyRun> {
    let run: TeamilyRun = {
      run_id: '',
      thread_id: thread.mode === 'continue' ? thread.id : '',
      status: 'running',
      output: { artifacts: [] },
    };
    let streamedText = '';
    let structured: unknown;
    let artifacts: TeamilyArtifactReference[] = [];
    const events: TeamilyStreamEvent[] = [];
    let lastEventId: string | undefined;

    for await (const event of readSseEvents(body)) {
      events.push(event);
      if (event.id) lastEventId = event.id;
      run = mergeStreamPayload(run, event.data);
      const payload = isRecord(event.data) ? event.data : {};
      const output = isRecord(payload.output) ? payload.output : {};
      const message = isRecord(payload.message) ? payload.message : {};

      if (event.event === 'message.delta') {
        const delta = getString(payload.delta) ?? getString(payload.text) ?? getString(payload.content);
        if (delta) streamedText += delta;
      }
      if (event.event === 'message.completed' || event.event === 'run.completed') {
        const finalText =
          getString(output.text) ??
          getString(message.text) ??
          getString(payload.text) ??
          getString(payload.content);
        if (finalText) streamedText = finalText;
        structured =
          output.structured ??
          payload.structured ??
          payload.structured_result ??
          payload.result ??
          message.structured ??
          message.structured_result ??
          message.result ??
          structured;
        artifacts = appendArtifacts(
          artifacts,
          output.artifacts ?? payload.artifacts ?? payload.artifact ?? message.artifacts
        );
      }
      if (event.event === 'artifact.created') {
        artifacts = appendArtifacts(artifacts, payload.artifact ?? payload);
      }
      if (event.event === 'error') {
        const failure = isRecord(payload.error) ? payload.error : payload;
        throw new TeamilyClientError(
          getString(failure.message) ?? 'The Teamily stream reported an error.',
          {
            status: 502,
            code: getString(failure.code) ?? 'STREAM_ERROR',
            requestId: getString(failure.request_id),
            runId: run.run_id || undefined,
            threadId: run.thread_id || undefined,
            details: failure,
          }
        );
      }
    }

    if (!run.run_id) {
      throw new TeamilyClientError('Teamily event stream did not provide a run_id.', {
        code: 'INVALID_STREAM',
        details: events,
      });
    }
    if (!run.thread_id) {
      throw new TeamilyClientError('Teamily event stream did not provide a thread_id.', {
        code: 'INVALID_STREAM',
        runId: run.run_id,
      });
    }

    if (structured !== undefined || artifacts.length > 0 || streamedText) {
      run.output = {
        ...(run.output ?? {}),
        ...(streamedText ? { text: streamedText } : {}),
        ...(structured !== undefined ? { structured } : {}),
        artifacts,
      };
    }
    if (run.status === 'running' && events.some((event) => event.event === 'run.completed')) {
      run.status = 'completed';
    }
    return {
      ...run,
      output: run.output,
      events_url: run.events_url ?? resolveSseUrl(undefined, this.baseUrl, run.run_id),
      last_event_id: lastEventId,
      idempotency_key: idempotencyKey,
      stream_events: events,
    };
  }
}

