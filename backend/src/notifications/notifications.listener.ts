import { Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { NotificationsService } from './notifications.service';
import { NotificationType } from '../generated/prisma/enums';
import { AuctionClosedEvent, BidOutbidEvent } from '../auctions/auctions.service';

function formatCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

/**
 * Turns the same domain events AuctionsGateway broadcasts over WebSocket
 * into persisted, per-user notifications. Decoupled from AuctionsService via
 * EventEmitter2 for the same reason the gateway is — this listener doesn't
 * need to know whether a bid came in over REST or WebSocket.
 */
@Injectable()
export class NotificationsListener {
  constructor(private readonly notifications: NotificationsService) {}

  @OnEvent('auction.bid.outbid')
  async handleOutbid(payload: BidOutbidEvent) {
    await this.notifications.create(
      payload.bidderId,
      NotificationType.OUTBID,
      `You've been outbid on "${payload.auctionTitle}" (previous bid: ${formatCents(payload.amount)}).`,
      payload.auctionId,
    );
  }

  @OnEvent('auction.closed')
  async handleClosed({ auction, bids }: AuctionClosedEvent) {
    if (!auction.winnerId || auction.clearingPrice === null) {
      await this.notifications.create(
        auction.sellerId,
        NotificationType.AUCTION_UNSOLD,
        `Your auction "${auction.title}" closed with no winner.`,
        auction.id,
      );
      return;
    }

    const price = formatCents(auction.clearingPrice);

    await this.notifications.create(
      auction.winnerId,
      NotificationType.AUCTION_WON,
      `You won "${auction.title}" for ${price}.`,
      auction.id,
    );

    await this.notifications.create(
      auction.sellerId,
      NotificationType.AUCTION_SOLD,
      `Your auction "${auction.title}" sold for ${price}.`,
      auction.id,
    );

    const losers = bids.filter((bid) => bid.bidderId !== auction.winnerId);
    for (const bid of losers) {
      await this.notifications.create(
        bid.bidderId,
        NotificationType.AUCTION_LOST,
        `You lost "${auction.title}" — it sold for ${price}.`,
        auction.id,
      );
    }
  }
}
