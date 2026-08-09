import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { AuctionsService } from './auctions.service';
import { AUTO_CLOSE_POLL_INTERVAL_MS } from './anti-snipe.constants';

/**
 * A single-process interval poll is enough for now: it finds auctions whose
 * deadline has passed and settles them. A distributed, exactly-once job
 * queue (BullMQ) is the right tool once this runs across multiple server
 * instances — that's planned for M4, since it's a bigger piece of
 * infrastructure than a real-time bidding milestone should carry.
 */
@Injectable()
export class AuctionsSchedulerService {
  private readonly logger = new Logger(AuctionsSchedulerService.name);

  constructor(private readonly auctionsService: AuctionsService) {}

  @Interval(AUTO_CLOSE_POLL_INTERVAL_MS)
  async handleAutoClose() {
    const closed = await this.auctionsService.closeExpiredAuctions();
    if (closed.length > 0) {
      this.logger.log(`Auto-closed ${closed.length} expired auction(s)`);
    }
  }
}
