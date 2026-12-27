import { AppError } from '../../shared/errors.js';
import type { AuthUser } from '../auth/auth.service.js';
import type { EtaResult } from '../tracking/eta.service.js';
import type { DelayClassification } from './delay.js';
import {
  SUPPORT_TOOL_DEFINITIONS,
  type OrderFact,
  type SupportToolName,
  type SupportTools,
  type TimelineEventFact,
} from './support.tools.js';

export interface SupportConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  timeoutMs: number;
}

export interface SupportFacts {
  has_data: boolean;
  order?: OrderFact;
  timeline?: TimelineEventFact[];
  eta?: EtaResult;
  delay?: DelayClassification;
}

export interface SupportResponse {
  answer: string;
  source: 'llm' | 'template';
  fallback_reason: 'no_api_key' | 'timeout' | 'error' | null;
  tools_used: SupportToolName[];
  facts: SupportFacts;
}

interface ChatCompletionMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

const UUID_IN_TEXT_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

export class SupportService {
  constructor(
    private readonly tools: SupportTools,
    private readonly llmConfig: SupportConfig,
  ) {}

  async ask(
    user: AuthUser,
    input: { question: string; order_id?: string },
  ): Promise<SupportResponse> {
    const referencedUuids = this.extractAllUuids(input.question);
    // Check EVERY UUID referenced in the question so a multi-UUID probe cannot slip past ownership checks
    for (const refId of referencedUuids) {
      if (refId === input.order_id) continue;
      const probe = await this.tools.get_order(user, refId);
      if (!probe.ok && probe.error === 'FORBIDDEN') {
        throw new AppError(403, 'FORBIDDEN', 'You do not have permission to access this order');
      }
    }

    const candidateOrderId = input.order_id ?? referencedUuids[0];
    const toolsUsed: SupportToolName[] = [];
    const facts: SupportFacts = { has_data: false };

    // Always pre-check explicit/referenced order_id with user-scoped tools
    if (candidateOrderId) {
      const orderOut = await this.tools.get_order(user, candidateOrderId);
      toolsUsed.push('get_order');

      if (!orderOut.ok) {
        if (orderOut.error === 'FORBIDDEN') {
          throw new AppError(403, 'FORBIDDEN', 'You do not have permission to access this order');
        }
        return {
          answer: `I could not find any data for order ${candidateOrderId}. I cannot report a status without order records.`,
          source: 'template',
          fallback_reason: this.llmConfig.apiKey ? null : 'no_api_key',
          tools_used: toolsUsed,
          facts: { has_data: false },
        };
      }

      facts.has_data = true;
      facts.order = orderOut.data;

      const timelineOut = await this.tools.get_order_timeline(user, candidateOrderId);
      toolsUsed.push('get_order_timeline');
      if (timelineOut.ok) {
        facts.timeline = timelineOut.data;
      }

      const etaOut = await this.tools.get_rider_eta(user, candidateOrderId);
      toolsUsed.push('get_rider_eta');
      if (etaOut.ok) {
        facts.eta = etaOut.data;
      }

      if (user.role === 'admin') {
        const delayOut = await this.tools.getDelayClassification(user, candidateOrderId);
        if (delayOut.ok) {
          facts.delay = delayOut.data;
        }
      }
    }

    // If no LLM key is configured, answer strictly from the template using the tool results
    if (!this.llmConfig.apiKey.trim()) {
      return {
        answer: this.buildTemplateAnswer(user, input.question, facts),
        source: 'template',
        fallback_reason: 'no_api_key',
        tools_used: toolsUsed,
        facts,
      };
    }

    // Attempt OpenAI-compatible tool-calling completion with strict timeout
    try {
      const llmResult = await this.callLlmWithTools(user, input.question, candidateOrderId, facts, toolsUsed);
      return {
        answer: llmResult,
        source: 'llm',
        fallback_reason: null,
        tools_used: Array.from(new Set(toolsUsed)),
        facts,
      };
    } catch (err) {
      const isTimeout =
        err instanceof Error &&
        (err.name === 'TimeoutError' || err.name === 'AbortError' || /timeout/i.test(err.message));
      return {
        answer: this.buildTemplateAnswer(user, input.question, facts),
        source: 'template',
        fallback_reason: isTimeout ? 'timeout' : 'error',
        tools_used: Array.from(new Set(toolsUsed)),
        facts,
      };
    }
  }

  private extractAllUuids(text: string): string[] {
    return Array.from(new Set(text.match(UUID_IN_TEXT_RE) ?? []));
  }

  private buildTemplateAnswer(user: AuthUser, _question: string, facts: SupportFacts): string {
    if (!facts.has_data || !facts.order) {
      return 'I do not have order data for this question. Please provide your order ID so I can look up its real status, timeline, and ETA.';
    }

    const o = facts.order;
    const parts: string[] = [
      `Order ${o.id} is currently ${o.status} (payment: ${o.payment_status}, total: ${o.total} ${o.currency}).`,
    ];

    if (facts.eta) {
      if (o.status === 'DELIVERED') {
        parts.push('This order has already been delivered.');
      } else if (o.status === 'CANCELLED') {
        parts.push('This order was cancelled.');
      } else if (facts.eta.eta_minutes !== null) {
        parts.push(
          `Estimated delivery time is ${facts.eta.eta_minutes} minutes${facts.eta.eta_at ? ` (around ${facts.eta.eta_at})` : ''}.`,
        );
      }
    }

    if (facts.timeline && facts.timeline.length > 0) {
      const latest = facts.timeline[facts.timeline.length - 1];
      parts.push(`Latest event: ${latest.event_type} at ${latest.created_at}.`);
    }

    if (user.role === 'admin' && facts.delay) {
      parts.push(`Delay classification: ${facts.delay.reason} — ${facts.delay.explanation}`);
    }

    return parts.join(' ');
  }

  private async callLlmWithTools(
    user: AuthUser,
    question: string,
    orderId: string | undefined,
    facts: SupportFacts,
    toolsUsed: SupportToolName[],
  ): Promise<string> {
    const base = this.llmConfig.baseUrl.replace(/\/+$/, '');
    const messages: ChatCompletionMessage[] = [
      {
        role: 'system',
        content: [
          'You are Tomato Live support assistant.',
          'You may ONLY state order statuses, times, payment status, ETA, or delay reasons that come directly from the read-only tool results.',
          'If there is no tool data, say clearly that no data is available and never invent a status.',
          'Never discuss other users orders. Refuse if a tool returns FORBIDDEN.',
        ].join(' '),
      },
      {
        role: 'user',
        content: orderId
          ? `Order ID: ${orderId}\nQuestion: ${question}\nVerified tool snapshot: ${JSON.stringify(facts)}`
          : question,
      },
    ];

    for (let round = 0; round < 3; round++) {
      const resp = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.llmConfig.apiKey}`,
        },
        body: JSON.stringify({
          model: this.llmConfig.model,
          messages,
          tools: SUPPORT_TOOL_DEFINITIONS,
          tool_choice: 'auto',
          temperature: 0,
        }),
        signal: AbortSignal.timeout(this.llmConfig.timeoutMs),
      });

      if (!resp.ok) {
        throw new Error(`LLM HTTP ${resp.status}`);
      }

      const json = (await resp.json()) as {
        choices?: Array<{ message?: ChatCompletionMessage }>;
      };
      const assistantMsg = json.choices?.[0]?.message;
      if (!assistantMsg) {
        throw new Error('LLM returned empty response');
      }

      if (assistantMsg.tool_calls && assistantMsg.tool_calls.length > 0) {
        // Strip provider-specific fields (e.g. Groq reasoning) before echoing back to chat completions
        messages.push({
          role: 'assistant',
          content: assistantMsg.content ?? null,
          tool_calls: assistantMsg.tool_calls,
        });
        for (const call of assistantMsg.tool_calls) {
          const name = call.function.name as SupportToolName;
          let parsedArgs: Record<string, unknown> = {};
          try {
            parsedArgs = JSON.parse(call.function.arguments || '{}') as Record<string, unknown>;
          } catch {
            parsedArgs = {};
          }
          const outcome = await this.tools.executeTool(user, name, parsedArgs);
          if (['get_order', 'get_order_timeline', 'get_rider_eta'].includes(name)) {
            toolsUsed.push(name);
          }
          if (outcome.ok && outcome.data) {
            facts.has_data = true;
            if (name === 'get_order') facts.order = outcome.data as OrderFact;
            if (name === 'get_order_timeline') facts.timeline = outcome.data as TimelineEventFact[];
            if (name === 'get_rider_eta') facts.eta = outcome.data as EtaResult;
          }
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: JSON.stringify(outcome),
          });
        }
        continue;
      }

      if (assistantMsg.content && assistantMsg.content.trim().length > 0) {
        return assistantMsg.content.trim();
      }
      throw new Error('LLM returned empty message content');
    }

    return this.buildTemplateAnswer(user, question, facts);
  }
}
