import React, { useState } from 'react';
import { apiRequest } from '../lib/api';

interface ChatMessage {
  role: 'user' | 'assistant';
  text: string;
  facts?: Record<string, unknown>;
  source?: string;
}

interface SupportChatProps {
  token: string;
  orderId?: string;
}

export const SupportChat: React.FC<SupportChatProps> = ({ token, orderId }) => {
  const [question, setQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      role: 'assistant',
      text: 'Ask about your order status, timeline, or ETA. Every answer uses read-only live order tools.',
    },
  ]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = question.trim();
    if (!q || loading) return;
    setMessages((prev) => [...prev, { role: 'user', text: q }]);
    setQuestion('');
    setLoading(true);
    try {
      const res = await apiRequest<{
        answer: string;
        source: string;
        facts: Record<string, unknown>;
      }>('/api/support/ask', {
        method: 'POST',
        token,
        body: JSON.stringify({ question: q, ...(orderId ? { order_id: orderId } : {}) }),
      });
      setMessages((prev) => [
        ...prev,
        { role: 'assistant', text: res.answer, facts: res.facts, source: res.source },
      ]);
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        { role: 'assistant', text: (err as Error).message },
      ]);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <h3 style={{ fontSize: '1.1rem' }}>AI Order Support</h3>
        <span className="pill">grounded tools</span>
      </div>
      <div className="chat-log">
        {messages.map((m, idx) => (
          <div key={idx} className={`chat-msg ${m.role === 'user' ? 'chat-msg-user' : ''}`}>
            <div>{m.text}</div>
            {m.source && (
              <div style={{ marginTop: 6, fontSize: '0.72rem', color: 'var(--ink-muted)' }}>
                source: <span className="mono">{m.source}</span>
                {m.facts && 'order' in m.facts && m.facts.order ? (
                  <> · status: <span className="mono">{(m.facts.order as { status?: string }).status}</span></>
                ) : null}
              </div>
            )}
          </div>
        ))}
      </div>
      <form onSubmit={submit} style={{ display: 'flex', gap: 8 }}>
        <input
          className="input"
          placeholder={orderId ? 'Where is my order right now?' : 'Place an order or ask a question...'}
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
        />
        <button className="btn btn-primary" type="submit" disabled={loading}>
          {loading ? '…' : 'Ask'}
        </button>
      </form>
    </div>
  );
};
