import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { AuctionsService, PlaceBidJobData } from '../auctions.service';
import { BID_QUEUE } from './queue.constants';

/**
 * concurrency: 1 is deliberate — it's what makes bid processing serialized
 * across the whole system, so two bids racing for the same auction can't
 * both read the same "current highest bid" and both get accepted. The
 * tradeoff is bids for *different* auctions also can't process in parallel;
 * fixing that would mean sharding by auctionId across multiple queues/workers,
 * which is a reasonable next step once a single worker is actually the
 * bottleneck, not before.
 */
@Processor(BID_QUEUE, { concurrency: 1 })
export class BidProcessor extends WorkerHost {
  constructor(private readonly auctionsService: AuctionsService) {
    super();
  }

  async process(job: Job<PlaceBidJobData>) {
    return this.auctionsService.executeBidJob(job.data);
  }
}
