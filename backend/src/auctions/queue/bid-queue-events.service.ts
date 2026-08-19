import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { QueueEvents } from 'bullmq';
import { createBullRedisOptions } from '../../redis-connection.factory';
import { BID_QUEUE } from './queue.constants';

/**
 * `job.waitUntilFinished()` needs a `QueueEvents` instance that's already
 * subscribed *before* the job completes, or the completion event can fire
 * before anyone's listening and the wait hangs until its timeout. Connecting
 * once at module init (rather than constructing a fresh QueueEvents per
 * request) avoids that race entirely.
 */
@Injectable()
export class BidQueueEventsService implements OnModuleInit, OnModuleDestroy {
  readonly queueEvents: QueueEvents;

  constructor(config: ConfigService) {
    this.queueEvents = new QueueEvents(BID_QUEUE, { connection: createBullRedisOptions(config) });
  }

  async onModuleInit() {
    await this.queueEvents.waitUntilReady();
  }

  async onModuleDestroy() {
    await this.queueEvents.close();
  }
}
