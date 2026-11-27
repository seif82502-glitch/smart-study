import assert from 'node:assert/strict';
import test from 'node:test';
import { TeamilyAgentClient, TeamilyClientError } from './teamilyClient.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('starts a new thread with server auth and an idempotency key', async () => {
  let requestUrl = '';
  let requestInit: RequestInit | undefined;
  const client = new TeamilyAgentClient({
    serverKey: 'test-server-key',
    createIdempotencyKey: () => 'idem-test-1',
    fetchImpl: async (input, init) => {
      requestUrl = String(input);
      requestInit = init;
      return jsonResponse({
        run_id: 'run-1',
        thread_id: 'thread-1',
        status: 'completed',
        output: { text: 'Hello', artifacts: [{ name: 'Worksheet', url: 'https://files.example/worksheet.pdf' }] },
      });
    },
  });

  const result = await client.createResponse({
    input: 'Explain fractions.',
    thread: { mode: 'new' },
  });

  assert.equal(requestUrl, 'https://teamily.ai/v1/agents/e7e12ea3-be65-4f72-8c16-fce81f367839/responses');
  const headers = new Headers(requestInit?.headers);
  assert.equal(headers.get('Authorization'), 'Bearer test-server-key');
  assert.equal(headers.get('Idempotency-Key'), 'idem-test-1');
  assert.deepEqual(JSON.parse(String(requestInit?.body)).thread, { mode: 'new' });
  assert.equal(result.run_id, 'run-1');
  assert.equal(result.thread_id, 'thread-1');
  assert.equal(result.output?.text, 'Hello');
  assert.equal(result.output?.artifacts?.[0].name, 'Worksheet');
});

test('uses the server-configured agent id when present', async () => {
  const previousAgentId = process.env.TEAMILY_AGENT_ID;
  process.env.TEAMILY_AGENT_ID = 'configured-agent-id';
  let requestUrl = '';
  try {
    const client = new TeamilyAgentClient({
      serverKey: 'test-server-key',
      fetchImpl: async (input) => {
        requestUrl = String(input);
        return jsonResponse({
          run_id: 'run-configured-agent',
          thread_id: 'thread-configured-agent',
          status: 'completed',
          output: { text: 'Ready' },
        });
      },
    });

    await client.createResponse({ input: 'Hello', thread: { mode: 'new' } });
  } finally {
    if (previousAgentId === undefined) delete process.env.TEAMILY_AGENT_ID;
    else process.env.TEAMILY_AGENT_ID = previousAgentId;
  }

  assert.equal(requestUrl, 'https://teamily.ai/v1/agents/configured-agent-id/responses');
});

test('polls a 202 run and continues the private thread', async () => {
  const calls: { url: string; method: string }[] = [];
  const client = new TeamilyAgentClient({
    serverKey: 'test-server-key',
    pollIntervalMs: 0,
    maxPollDurationMs: 100,
    fetchImpl: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      if (method === 'POST') {
        const body = JSON.parse(String(init?.body));
        assert.deepEqual(body.thread, { mode: 'continue', id: 'thread-existing' });
        return jsonResponse({
          run_id: 'run-pending',
          thread_id: 'thread-existing',
          status: 'running',
          poll_url: '/v1/runs/run-pending',
        }, 202);
      }
      return jsonResponse({
        run_id: 'run-pending',
        thread_id: 'thread-existing',
        status: 'completed',
        output: { text: 'Polled answer', structured: { result: 3 } },
      });
    },
  });

  const result = await client.createResponse({
    input: 'Continue our lesson.',
    thread: { mode: 'continue', id: 'thread-existing' },
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, 'https://teamily.ai/v1/runs/run-pending');
  assert.equal(result.status, 'completed');
  assert.equal(result.run_id, 'run-pending');
  assert.equal(result.thread_id, 'thread-existing');
  assert.deepEqual(result.output?.structured, { result: 3 });
});

test('preserves the poll handle when a run remains pending', async () => {
  let requestCount = 0;
  const client = new TeamilyAgentClient({
    serverKey: 'test-server-key',
    maxPollDurationMs: 0,
    fetchImpl: async () => {
      requestCount += 1;
      return jsonResponse({
        run_id: 'run-still-pending',
        thread_id: 'thread-pending',
        status: 'running',
        poll_url: '/v1/runs/run-still-pending',
      }, 202);
    },
  });

  const result = await client.createResponse({
    input: 'A longer task.',
    thread: { mode: 'new' },
  });

  assert.equal(requestCount, 1);
  assert.equal(result.status, 'running');
  assert.equal(result.run_id, 'run-still-pending');
  assert.equal(result.thread_id, 'thread-pending');
  assert.equal(result.poll_url, '/v1/runs/run-still-pending');
});

test('aggregates SSE deltas, structured output, and artifact references', async () => {
  const stream = [
    'event: run.created',
    'data: {"run_id":"run-stream","thread_id":"thread-stream","status":"running"}',
    '',
    'event: message.delta',
    'data: {"delta":"Step by step"}',
    '',
    'event: message.completed',
    'data: {"text":"Step by step","structured":{"answer":42}}',
    '',
    'event: artifact.created',
    'data: {"artifact":{"id":"a1","name":"Practice sheet","url":"https://files.example/a1.pdf"}}',
    '',
    'event: run.completed',
    'data: {"status":"completed"}',
    '',
    '',
  ].join('\n');
  const client = new TeamilyAgentClient({
    serverKey: 'test-server-key',
    fetchImpl: async () => new Response(stream, {
      headers: { 'Content-Type': 'text/event-stream' },
    }),
  });

  const result = await client.createResponse({
    input: 'Solve this.',
    thread: { mode: 'new' },
    stream: true,
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.output?.text, 'Step by step');
  assert.deepEqual(result.output?.structured, { answer: 42 });
  assert.equal(result.output?.artifacts?.[0].id, 'a1');
  assert.equal(result.stream_events instanceof Array, true);
});

test('returns approval-required runs without attempting approval', async () => {
  let requestCount = 0;
  const client = new TeamilyAgentClient({
    serverKey: 'test-server-key',
    fetchImpl: async () => {
      requestCount += 1;
      return jsonResponse({
        run_id: 'run-approval',
        thread_id: 'thread-approval',
        status: 'requires_approval',
        approval: { id: 'approval-1', action: 'external_write' },
      });
    },
  });

  const result = await client.createResponse({
    input: 'Prepare an external update.',
    thread: { mode: 'new' },
  });

  assert.equal(result.status, 'requires_approval');
  assert.deepEqual(result.approval, { id: 'approval-1', action: 'external_write' });
  assert.equal(requestCount, 1);
});

test('surfaces provider failures as typed errors', async () => {
  const client = new TeamilyAgentClient({
    serverKey: 'test-server-key',
    fetchImpl: async () => jsonResponse({ error: { code: 'rate_limited', message: 'Try again later.' } }, 429),
  });

  await assert.rejects(
    client.createResponse({ input: 'Hello', thread: { mode: 'new' } }),
    (error: unknown) =>
      error instanceof TeamilyClientError &&
      error.status === 429 &&
      error.code === 'rate_limited' &&
      error.message === 'Try again later.'
  );
});
