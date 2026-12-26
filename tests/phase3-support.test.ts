import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEMO_IDS } from '../src/db/seed.js';
import { buildApp } from '../src/api.js';
import { loadConfig } from '../src/config.js';
import { classifyOrderDelay } from '../src/modules/support/delay.js';
import { SUPPORT_TOOL_DEFINITIONS } from '../src/modules/support/support.tools.js';
import { createTestContext, destroyTestContext, resetTestData, type TestContext } from './helpers.js';

describe('Phase 3: AI Support, Scoping, Template Fallback & Delay Classification', () => {
  let ctx: TestContext;
  let adminToken: string;

  beforeAll(async () => {
    ctx = await createTestContext({
      LLM_API_KEY: '', // Force template fallback by default
    });
    adminToken = await ctx.built.authService.signToken({
      id: DEMO_IDS.admin,
      role: 'admin',
      name: 'Admin',
      email: 'admin@tomatolive.internal',
      isDemo: false,
    });
  });

  beforeEach(async () => {
    await resetTestData(ctx.db, ctx.redis, ctx.built);
  });

  afterAll(async () => {
    await destroyTestContext(ctx);
  });

  async function setupActorsAndOrder() {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 1,
        restaurants: 1,
        customers: 2,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      },
    });
    const actors = res.json() as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };

    const orderRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
      payload: {
        restaurant_id: actors.restaurants[0].id,
        items: [{ name: 'Dosa', quantity: 2, price: 8.5 }],
      },
    });
    const order = orderRes.json() as { id: string; total: number };
    return { actors, order };
  }

  it('defines exact brief tool names', () => {
    const names = SUPPORT_TOOL_DEFINITIONS.map((t) => t.function.name);
    expect(names).toEqual(['get_order', 'get_order_timeline', 'get_rider_eta']);
  });

  it('never invents a status when no order data exists', async () => {
    const { actors } = await setupActorsAndOrder();

    const noOrder = await ctx.app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
      payload: { question: 'Where is my food?' },
    });
    expect(noOrder.statusCode).toBe(200);
    const body1 = noOrder.json();
    expect(body1.facts.has_data).toBe(false);
    expect(body1.source).toBe('template');
    expect(body1.fallback_reason).toBe('no_api_key');
    expect(body1.answer).toMatch(/do not have order data/i);

    const missingId = randomUUID();
    const unknown = await ctx.app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
      payload: { question: 'Status?', order_id: missingId },
    });
    expect(unknown.statusCode).toBe(200);
    const body2 = unknown.json();
    expect(body2.facts.has_data).toBe(false);
    expect(body2.tools_used).toEqual(['get_order']);
    expect(body2.answer).toMatch(/could not find any data/i);
  });

  it('refuses other users orders whether passed in order_id or inside question text', async () => {
    const { actors, order } = await setupActorsAndOrder();

    const viaField = await ctx.app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${actors.customers[1].token}` },
      payload: { question: 'Where is this order?', order_id: order.id },
    });
    expect(viaField.statusCode).toBe(403);
    expect(viaField.json().error.code).toBe('FORBIDDEN');

    const viaText = await ctx.app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${actors.customers[1].token}` },
      payload: { question: `Please tell me the status of ${order.id}` },
    });
    expect(viaText.statusCode).toBe(403);
    expect(viaText.json().error.code).toBe('FORBIDDEN');
  });

  it('answers from grounded template with facts from tools when no LLM key is set', async () => {
    const { actors, order } = await setupActorsAndOrder();

    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
      payload: { question: 'What is my order status and ETA?', order_id: order.id },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.source).toBe('template');
    expect(body.fallback_reason).toBe('no_api_key');
    expect(body.tools_used).toEqual(['get_order', 'get_order_timeline', 'get_rider_eta']);
    expect(body.facts.has_data).toBe(true);
    expect(body.facts.order.status).toBe('PLACED');
    expect(body.facts.order.total).toBe(17);
    expect(body.facts.timeline.length).toBeGreaterThanOrEqual(1);
    expect(body.facts.eta.eta_minutes).toBeGreaterThan(0);
    expect(body.answer).toContain('PLACED');
    expect(body.answer).toContain(`${body.facts.eta.eta_minutes} minutes`);
    expect(body.facts.delay).toBeUndefined(); // delay classification is for admin

    // Admin sees delay classification
    const adminRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { question: 'Why is this delayed?', order_id: order.id },
    });
    expect(adminRes.statusCode).toBe(200);
    expect(adminRes.json().facts.delay.reason).toBe('PAYMENT_PENDING');
    expect(adminRes.json().answer).toContain('PAYMENT_PENDING');
  });

  it('falls back to template on LLM timeout and calls tools when LLM responds', async () => {
    const { actors, order } = await setupActorsAndOrder();
    let mode: 'tool_call' | 'timeout' = 'tool_call';

    const stubLlm = createServer(async (req, res) => {
      if (mode === 'timeout') {
        await new Promise((r) => setTimeout(r, 800));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }

      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const reqBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages: Array<{ role: string; content?: string }>;
        tools?: Array<{ function: { name: string } }>;
      };

      const hasToolResult = reqBody.messages.some((m) => m.role === 'tool');
      res.writeHead(200, { 'content-type': 'application/json' });
      if (!hasToolResult) {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_1',
                      type: 'function',
                      function: {
                        name: 'get_order',
                        arguments: JSON.stringify({ order_id: order.id }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
      } else {
        const toolMsg = reqBody.messages.find((m) => m.role === 'tool');
        const toolData = JSON.parse(toolMsg?.content || '{}') as { data?: { status?: string } };
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: `Verified status from tool: ${toolData.data?.status}.`,
                },
              },
            ],
          }),
        );
      }
    });

    await new Promise<void>((resolve) => stubLlm.listen(0, '127.0.0.1', () => resolve()));
    const addr = stubLlm.address();
    if (!addr || typeof addr !== 'object') throw new Error('Expected TCP port');

    const llmCfg = loadConfig({
      ...process.env,
      DATABASE_URL: ctx.cfg.DATABASE_URL,
      REDIS_URL: ctx.cfg.REDIS_URL,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      LLM_API_KEY: 'test-key-placeholder',
      LLM_BASE_URL: `http://127.0.0.1:${addr.port}/v1`,
      LLM_TIMEOUT_MS: '150',
    });

    const built = await buildApp({ db: ctx.db, redis: ctx.redis, cfg: llmCfg });
    await built.app.ready();

    try {
      // 1. Happy path: LLM uses tool call
      mode = 'tool_call';
      const okRes = await built.app.inject({
        method: 'POST',
        url: '/api/support/ask',
        headers: { authorization: `Bearer ${actors.customers[0].token}` },
        payload: { question: 'Check status', order_id: order.id },
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json().source).toBe('llm');
      expect(okRes.json().answer).toBe('Verified status from tool: PLACED.');
      expect(okRes.json().facts.order.status).toBe('PLACED');

      // 2. Timeout: falls back cleanly to grounded template
      mode = 'timeout';
      const toRes = await built.app.inject({
        method: 'POST',
        url: '/api/support/ask',
        headers: { authorization: `Bearer ${actors.customers[0].token}` },
        payload: { question: 'Check status', order_id: order.id },
      });
      expect(toRes.statusCode).toBe(200);
      expect(toRes.json().source).toBe('template');
      expect(toRes.json().fallback_reason).toBe('timeout');
      expect(toRes.json().answer).toContain('PLACED');
    } finally {
      await built.app.close();
      await new Promise<void>((resolve) => stubLlm.close(() => resolve()));
    }
  });

  it('classifies all 6 delay reasons accurately and restricts GET /api/orders/:id/delay to admin', async () => {
    const baseTime = new Date('2026-12-24T10:00:00.000Z').getTime();
    const mkTime = (offsetMin: number) => new Date(baseTime + offsetMin * 60_000);
    const rest = { lat: 12.9716, lng: 77.5946 };

    const baseOrder = {
      status: 'DELIVERED' as const,
      payment_status: 'PAID' as const,
      rider_id: DEMO_IDS.rider1,
      prep_minutes: 10,
      created_at: mkTime(0),
      accepted_at: mkTime(1),
      ready_at: mkTime(10),
      assigned_at: mkTime(11),
      picked_up_at: mkTime(13),
      delivered_at: mkTime(20),
      delivery_lat: 12.98,
      delivery_lng: 77.6,
    };

    expect(
      classifyOrderDelay({ order: { ...baseOrder, status: 'PLACED', payment_status: 'PENDING' }, restaurant: rest, events: [], nowMs: baseTime + 60_000 }).reason,
    ).toBe('PAYMENT_PENDING');

    expect(
      classifyOrderDelay({
        order: { ...baseOrder, assigned_at: mkTime(14) },
        restaurant: rest,
        events: [
          { event_type: 'OFFER_EXPIRED', created_at: mkTime(11) },
          { event_type: 'OFFER_EXPIRED', created_at: mkTime(12) },
        ],
        nowMs: baseTime + 30 * 60_000,
      }).reason,
    ).toBe('OFFER_TIMEOUTS');

    expect(
      classifyOrderDelay({
        order: { ...baseOrder, status: 'READY', rider_id: null, assigned_at: null, picked_up_at: null, delivered_at: null },
        restaurant: rest,
        events: [],
        nowMs: baseTime + 15 * 60_000,
      }).reason,
    ).toBe('NO_RIDER');

    expect(
      classifyOrderDelay({
        order: { ...baseOrder, ready_at: mkTime(20), assigned_at: mkTime(21), picked_up_at: mkTime(23), delivered_at: mkTime(29) },
        restaurant: rest,
        events: [],
        nowMs: baseTime + 30 * 60_000,
      }).reason,
    ).toBe('PREP_DELAY');

    expect(
      classifyOrderDelay({
        order: { ...baseOrder, delivered_at: mkTime(45) },
        restaurant: rest,
        events: [],
        nowMs: baseTime + 50 * 60_000,
      }).reason,
    ).toBe('TRAVEL_DELAY');

    expect(
      classifyOrderDelay({
        order: baseOrder,
        restaurant: rest,
        events: [],
        nowMs: baseTime + 25 * 60_000,
      }).reason,
    ).toBe('ON_TIME');

    // HTTP route access check
    const { actors, order } = await setupActorsAndOrder();
    const custDenied = await ctx.app.inject({
      method: 'GET',
      url: `/api/orders/${order.id}/delay`,
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
    });
    expect(custDenied.statusCode).toBe(403);

    const adminOk = await ctx.app.inject({
      method: 'GET',
      url: `/api/orders/${order.id}/delay`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(adminOk.statusCode).toBe(200);
    expect(adminOk.json().reason).toBe('PAYMENT_PENDING');
  });
});
