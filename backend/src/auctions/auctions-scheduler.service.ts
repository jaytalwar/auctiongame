import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { AuctionsService } from './auctions.service';
import { AUTO_CLOSE_POLL_INTERVAL_MS } from './anti-snipe.constants';

/**
 * Safety net, not the primary close mechanism. Since M4, every auction gets
 * a precise BullMQ delayed job scheduled for its exact `closesAt` (see
 * `AuctionsService.scheduleClose` / `AuctionClosingProcessor`) — this poll
 * just catches anything that job missed, e.g. Redis losing delayed jobs on
 * a restart. `closeIfStillOpen` is a no-op if the auction was already
 * settled, so it's safe for both to exist and occasionally overlap.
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
