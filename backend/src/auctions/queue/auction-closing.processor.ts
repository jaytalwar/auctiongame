import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { AuctionsService, CloseAuctionJobData } from '../auctions.service';
import { AUCTION_CLOSING_QUEUE } from './queue.constants';

/**
 * One delayed job per auction, scheduled to fire at exactly `closesAt`
 * (rescheduled on every anti-snipe extension). `closeIfStillOpen` is a
 * no-op if the auction was already settled some other way (manual close,
 * or the AuctionsSchedulerService safety-net poll beat this job to it),
 * so it's safe for both to exist.
 */
@Processor(AUCTION_CLOSING_QUEUE)
export class AuctionClosingProcessor extends WorkerHost {
  constructor(private readonly auctionsService: AuctionsService) {
    super();
  }

  async process(job: Job<CloseAuctionJobData>) {
    return this.auctionsService.closeIfStillOpen(job.data.auctionId);
  }
}
