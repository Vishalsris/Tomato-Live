import { Queue } from 'bullmq';
import { Redis } from 'ioredis';

export const QUEUE_NAMES = {
  dispatchOrder: 'dispatch-order',
  expireOffer: 'expire-offer',
} as const;

export interface DispatchOrderJobData {
  orderId: string;
  attempt: number;
}

export interface ExpireOfferJobData {
  offerId: string;
}

export class DispatchQueues {
  public readonly connection: Redis;
  public readonly dispatchQueue: Queue<DispatchOrderJobData>;
  public readonly expireQueue: Queue<ExpireOfferJobData>;

  constructor(redisUrl: string) {
    this.connection = new Redis(redisUrl, {
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
    });
    this.dispatchQueue = new Queue<DispatchOrderJobData>(QUEUE_NAMES.dispatchOrder, {
      connection: this.connection,
      defaultJobOptions: {
        removeOnComplete: true,
        removeOnFail: 200,
        attempts: 3,
        backoff: { type: 'exponential', delay: 500 },
      },
    });
    this.expireQueue = new Queue<ExpireOfferJobData>(QUEUE_NAMES.expireOffer, {
      connection: this.connection,
      defaultJobOptions: {
        removeOnComplete: true,
        removeOnFail: 200,
        attempts: 3,
        backoff: { type: 'exponential', delay: 500 },
      },
    });
  }

  async enqueueDispatch(orderId: string, attempt = 0, delayMs = 0): Promise<void> {
    await this.dispatchQueue.add(
      'dispatch',
      { orderId, attempt },
      {
        delay: delayMs > 0 ? delayMs : undefined,
      },
    );
  }

  async enqueueExpireOffer(offerId: string, delayMs: number): Promise<void> {
    await this.expireQueue.add(
      'expire',
      { offerId },
      {
        jobId: `expire-${offerId}`,
        delay: Math.max(0, delayMs),
      },
    );
  }

  async close(): Promise<void> {
    await this.dispatchQueue.close();
    await this.expireQueue.close();
    await this.connection.quit();
  }
}
