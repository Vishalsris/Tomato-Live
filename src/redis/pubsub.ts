import { Redis } from 'ioredis';

export type PubSubListener = (payload: { type: string; data: unknown }) => void;

export class PubSubHub {
  private readonly subscriber: Redis;
  private readonly listeners = new Map<string, Set<PubSubListener>>();
  private closed = false;

  constructor(
    private readonly publisher: Redis,
    redisUrl: string,
  ) {
    this.subscriber = new Redis(redisUrl, {
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
    });
    this.subscriber.on('message', (channel, message) => {
      const set = this.listeners.get(channel);
      if (!set || set.size === 0) return;
      let parsed: { type: string; data: unknown };
      try {
        parsed = JSON.parse(message) as { type: string; data: unknown };
      } catch {
        return;
      }
      for (const listener of set) {
        try {
          listener(parsed);
        } catch {
          // Isolate faulty listeners
        }
      }
    });
  }

  async publish(channel: string, type: string, data: unknown): Promise<void> {
    if (this.closed) return;
    await this.publisher.publish(channel, JSON.stringify({ type, data }));
  }

  async subscribe(channel: string, listener: PubSubListener): Promise<() => Promise<void>> {
    let set = this.listeners.get(channel);
    const isFirst = !set || set.size === 0;
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
    }
    set.add(listener);

    if (isFirst) {
      await this.subscriber.subscribe(channel);
    }

    let unsubscribed = false;
    return async () => {
      if (unsubscribed) return;
      unsubscribed = true;
      const current = this.listeners.get(channel);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(channel);
        if (!this.closed) {
          await this.subscriber.unsubscribe(channel).catch(() => {});
        }
      }
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.listeners.clear();
    await this.subscriber.quit().catch(() => {});
  }
}
