import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import { WalletService } from '../wallet/wallet.service';
import { AuctionMechanismType, AuctionStatus, BidStatus } from '../generated/prisma/enums';
import { Auction, Bid } from '../generated/prisma/client';
import { AuctionMechanismFactory } from './domain/mechanisms/auction-mechanism.factory';
import { AuctionContext, Bid as DomainBid } from './domain/types';
import { toDomainBid, toDomainMechanismType } from './mechanism-mapping';
import { CreateAuctionDto } from './dto/create-auction.dto';
import { PlaceBidDto } from './dto/place-bid.dto';
import { ANTI_SNIPE_EXTENSION_MS, ANTI_SNIPE_WINDOW_MS } from './anti-snipe.constants';
import {
  AUCTION_CLOSING_QUEUE,
  BID_JOB_TIMEOUT_MS,
  BID_QUEUE,
  CLOSE_AUCTION_JOB,
  PLACE_BID_JOB,
} from './queue/queue.constants';
import { BidQueueEventsService } from './queue/bid-queue-events.service';

export interface BidPlacedEvent {
  auctionId: string;
  bid: Bid;
  auction: Auction;
}

export interface AuctionExtendedEvent {
  auctionId: string;
  closesAt: Date;
}

export interface AuctionClosedEvent {
  auction: Auction;
  /** Bids as they stood at settlement time — lets listeners know winner/losers without another query. */
  bids: Bid[];
}

export interface BidOutbidEvent {
  auctionId: string;
  auctionTitle: string;
  bidderId: string;
  amount: number;
}

export interface PlaceBidJobData {
  auctionId: string;
  bidderId: string;
  amount: number;
}

export interface CloseAuctionJobData {
  auctionId: string;
}

@Injectable()
export class AuctionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly walletService: WalletService,
    private readonly events: EventEmitter2,
    @InjectQueue(BID_QUEUE) private readonly bidQueue: Queue<PlaceBidJobData>,
    @InjectQueue(AUCTION_CLOSING_QUEUE) private readonly closingQueue: Queue<CloseAuctionJobData>,
    private readonly bidQueueEvents: BidQueueEventsService,
  ) {}

  async create(sellerId: string, dto: CreateAuctionDto) {
    const closesAt = new Date(dto.closesAt);
    if (closesAt.getTime() <= Date.now()) {
      throw new BadRequestException('closesAt must be in the future');
    }

    const auction = await this.prisma.auction.create({
      data: {
        title: dto.title,
        description: dto.description,
        mechanism: dto.mechanism,
        reservePrice: dto.reservePrice,
        minIncrement: dto.minIncrement,
        startPrice: dto.startPrice,
        closesAt,
        sellerId,
      },
    });

    await this.scheduleClose(auction.id, closesAt);

    return auction;
  }

  findAll() {
    return this.prisma.auction.findMany({ orderBy: { createdAt: 'desc' } });
  }

  async findOne(id: string) {
    const auction = await this.prisma.auction.findUnique({
      where: { id },
      include: { bids: { orderBy: { createdAt: 'asc' } } },
    });
    if (!auction) throw new NotFoundException('Auction not found');
    return auction;
  }

  /**
   * Preflight checks (existence, open, not expired, not the seller) run
   * synchronously here so a bad request comes back immediately without
   * touching the queue. The actual mechanism validation and wallet/DB
   * writes happen inside `executeBidJob`, run by a worker with concurrency
   * 1 — that's what actually prevents two concurrent bids on the same
   * auction from both reading the same "current highest" and both winning.
   */
  async placeBid(auctionId: string, bidderId: string, dto: PlaceBidDto): Promise<Bid> {
    const auction = await this.prisma.auction.findUnique({ where: { id: auctionId } });
    if (!auction) throw new NotFoundException('Auction not found');
    if (auction.status !== AuctionStatus.OPEN) {
      throw new BadRequestException('Auction is not open for bidding');
    }
    if (auction.closesAt.getTime() <= Date.now()) {
      throw new BadRequestException('Bidding has ended on this auction');
    }
    if (auction.sellerId === bidderId) {
      throw new BadRequestException('Sellers cannot bid on their own auction');
    }

    const job = await this.bidQueue.add(PLACE_BID_JOB, { auctionId, bidderId, amount: dto.amount });

    try {
      return (await job.waitUntilFinished(this.bidQueueEvents.queueEvents, BID_JOB_TIMEOUT_MS)) as Bid;
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : 'Bid rejected');
    }
  }

  /**
   * Runs inside the bid-processing worker — see BidProcessor. Throws a
   * plain Error (not a NestJS HttpException) on any validation or wallet
   * failure, since exceptions don't survive the Redis round-trip back to
   * the caller with their class intact; `placeBid()` turns the message
   * into the right response for whichever transport (REST or WebSocket)
   * is waiting on it.
   */
  async executeBidJob(data: PlaceBidJobData): Promise<Bid> {
    const { auctionId, bidderId, amount } = data;

    const auction = await this.prisma.auction.findUnique({
      where: { id: auctionId },
      include: { bids: true },
    });
    if (!auction) throw new Error('Auction not found');
    if (auction.status !== AuctionStatus.OPEN) throw new Error('Auction is not open for bidding');
    if (auction.closesAt.getTime() <= Date.now()) throw new Error('Bidding has ended on this auction');

    const mechanism = AuctionMechanismFactory.create(toDomainMechanismType(auction.mechanism));
    const existingBids: DomainBid[] = auction.bids.map(toDomainBid);
    const incoming: DomainBid = { bidderId, amount, timestamp: Date.now() };

    const ctx: AuctionContext = {
      reservePrice: auction.reservePrice,
      minIncrement: auction.minIncrement ?? undefined,
      startPrice: auction.startPrice ?? undefined,
      // Dutch auctions don't yet have a live descending clock (that needs a
      // ticking price feed pushed to clients) — for now the "clock price" is
      // simply the starting price, so a Dutch auction can be accepted at
      // exactly its asking price.
      currentClockPrice: auction.startPrice ?? undefined,
    };

    const validation = mechanism.validateBid(existingBids, incoming, ctx);
    if (!validation.valid) {
      throw new Error(validation.reason ?? 'Bid rejected');
    }

    // English auctions: the bidder being outbid gets their escrow released immediately.
    if (auction.mechanism === AuctionMechanismType.ENGLISH && existingBids.length > 0) {
      const previousHighest = existingBids.reduce((max, b) => (b.amount > max.amount ? b : max));
      await this.walletService.releaseFunds(previousHighest.bidderId, previousHighest.amount);
      await this.prisma.bid.updateMany({
        where: { auctionId, bidderId: previousHighest.bidderId, status: BidStatus.ACTIVE },
        data: { status: BidStatus.OUTBID },
      });
      this.events.emit('auction.bid.outbid', {
        auctionId,
        auctionTitle: auction.title,
        bidderId: previousHighest.bidderId,
        amount: previousHighest.amount,
      } satisfies BidOutbidEvent);
    }

    await this.walletService.holdFunds(bidderId, amount);

    const bid = await this.prisma.bid.create({
      data: { auctionId, bidderId, amount, heldAmount: amount },
    });

    let updatedAuction: Auction = auction;

    // Anti-sniping: a bid landing inside the closing window pushes the
    // deadline back, so nobody can win purely by bidding in the last instant.
    // Doesn't apply to Dutch — the first accepted bid ends it immediately anyway.
    if (auction.mechanism !== AuctionMechanismType.DUTCH) {
      const remainingMs = auction.closesAt.getTime() - Date.now();
      if (remainingMs <= ANTI_SNIPE_WINDOW_MS) {
        const newClosesAt = new Date(Date.now() + ANTI_SNIPE_EXTENSION_MS);
        updatedAuction = await this.prisma.auction.update({
          where: { id: auctionId },
          data: { closesAt: newClosesAt },
        });
        await this.scheduleClose(auctionId, newClosesAt);
        this.events.emit('auction.extended', {
          auctionId,
          closesAt: newClosesAt,
        } satisfies AuctionExtendedEvent);
      }
    }

    this.events.emit('auction.bid.placed', {
      auctionId,
      bid,
      auction: updatedAuction,
    } satisfies BidPlacedEvent);

    // Dutch auctions: the first accepted bid closes the auction immediately.
    if (auction.mechanism === AuctionMechanismType.DUTCH) {
      await this.settleAuction(auctionId);
    }

    return bid;
  }

  async close(auctionId: string, requesterId: string) {
    const auction = await this.prisma.auction.findUnique({ where: { id: auctionId } });
    if (!auction) throw new NotFoundException('Auction not found');
    if (auction.sellerId !== requesterId) {
      throw new ForbiddenException('Only the seller can close this auction');
    }
    if (auction.status !== AuctionStatus.OPEN) {
      throw new BadRequestException('Auction is already closed');
    }

    return this.settleAuction(auctionId);
  }

  /** Run by the delayed close-auction job (see AuctionClosingProcessor). No-ops if already closed. */
  async closeIfStillOpen(auctionId: string): Promise<Auction | null> {
    const auction = await this.prisma.auction.findUnique({ where: { id: auctionId } });
    if (!auction || auction.status !== AuctionStatus.OPEN) return null;
    return this.settleAuction(auctionId);
  }

  /**
   * Safety net, not the primary close mechanism — that's the delayed
   * per-auction job scheduled in `scheduleClose`. This just catches
   * anything that job missed (e.g. a Redis restart that lost delayed
   * jobs). Polled by AuctionsSchedulerService.
   */
  async closeExpiredAuctions(): Promise<Auction[]> {
    const expired = await this.prisma.auction.findMany({
      where: { status: AuctionStatus.OPEN, closesAt: { lte: new Date() } },
      select: { id: true },
    });

    const closed: Auction[] = [];
    for (const { id } of expired) {
      const result = await this.closeIfStillOpen(id);
      if (result) closed.push(result);
    }
    return closed;
  }

  /** (Re)schedules the delayed job that closes this auction at exactly closesAt. */
  private async scheduleClose(auctionId: string, closesAt: Date): Promise<void> {
    await this.closingQueue.remove(auctionId).catch(() => undefined);
    const delay = Math.max(0, closesAt.getTime() - Date.now());
    await this.closingQueue.add(CLOSE_AUCTION_JOB, { auctionId }, { jobId: auctionId, delay });
  }

  /** Resolves the mechanism, settles every bidder's escrow, and pays the seller. */
  private async settleAuction(auctionId: string): Promise<Auction> {
    const auction = await this.prisma.auction.findUnique({
      where: { id: auctionId },
      include: { bids: true },
    });
    if (!auction) throw new NotFoundException('Auction not found');

    const mechanism = AuctionMechanismFactory.create(toDomainMechanismType(auction.mechanism));
    const ctx: AuctionContext = {
      reservePrice: auction.reservePrice,
      minIncrement: auction.minIncrement ?? undefined,
      startPrice: auction.startPrice ?? undefined,
    };
    const result = mechanism.resolve(auction.bids.map(toDomainBid), ctx);

    const activeBids = auction.bids.filter((b) => b.status === BidStatus.ACTIVE);
    for (const bid of activeBids) {
      if (bid.bidderId === result.winnerId) {
        await this.walletService.captureFunds(bid.bidderId, bid.heldAmount, result.clearingPrice);
        await this.prisma.bid.update({ where: { id: bid.id }, data: { status: BidStatus.WON } });
      } else {
        await this.walletService.releaseFunds(bid.bidderId, bid.heldAmount);
        await this.prisma.bid.update({ where: { id: bid.id }, data: { status: BidStatus.LOST } });
      }
    }

    if (result.winnerId) {
      await this.walletService.creditFunds(auction.sellerId, result.clearingPrice);
    }

    const closedAuction = await this.prisma.auction.update({
      where: { id: auctionId },
      data: {
        status: AuctionStatus.CLOSED,
        winnerId: result.winnerId,
        clearingPrice: result.winnerId ? result.clearingPrice : null,
        closedAt: new Date(),
      },
    });

    this.events.emit('auction.closed', {
      auction: closedAuction,
      bids: activeBids,
    } satisfies AuctionClosedEvent);

    return closedAuction;
  }
}
