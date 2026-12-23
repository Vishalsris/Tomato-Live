import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { QUEUE_NAMES, type DispatchOrderJobData, type ExpireOfferJobData } from './modules/dispatch/dispatch.queue.js';
import type { DispatchService } from './modules/dispatch/dispatch.service.js';

export interface WorkerRuntime {
  stop: () => Promise<void>;
}

export function startDispatchWorker(
  redisUrl: string,
  dispatchService: DispatchService,
  sweeperIntervalMs: number,
  onError: (err: unknown, context: string) => void = (err, ctx) => {
    console.error(`[worker:${ctx}]`, err);
  },
): WorkerRuntime {
  const workerConnection = new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  });

  const dispatchWorker = new Worker<DispatchOrderJobData>(
    QUEUE_NAMES.dispatchOrder,
    async (job) => {
      await dispatchService.dispatchOrder(job.data.orderId, job.data.attempt);
    },
    {
      connection: workerConnection,
      concurrency: 10,
    },
  );

  const expireWorker = new Worker<ExpireOfferJobData>(
    QUEUE_NAMES.expireOffer,
    async (job) => {
      await dispatchService.expireOffer(job.data.offerId);
    },
    {
      connection: workerConnection,
      concurrency: 10,
    },
  );

  dispatchWorker.on('failed', (_job, err) => onError(err, 'dispatch'));
  expireWorker.on('failed', (_job, err) => onError(err, 'expire'));

  let sweeping = false;
  const timer = setInterval(() => {
    if (sweeping) return;
    sweeping = true;
    dispatchService
      .sweepOnce()
      .catch((err) => onError(err, 'sweeper'))
      .finally(() => {
        sweeping = false;
      });
  }, sweeperIntervalMs);
  timer.unref?.();

  return {
    stop: async () => {
      clearInterval(timer);
      await dispatchWorker.close();
      await expireWorker.close();
      await workerConnection.quit();
    },
  };
}
