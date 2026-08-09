import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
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
}

@Injectable()
export class AuctionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly walletService: WalletService,
    private readonly events: EventEmitter2,
  ) {}

  create(sellerId: string, dto: CreateAuctionDto) {
    const closesAt = new Date(dto.closesAt);
    if (closesAt.getTime() <= Date.now()) {
      throw new BadRequestException('closesAt must be in the future');
    }

    return this.prisma.auction.create({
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

  async placeBid(auctionId: string, bidderId: string, dto: PlaceBidDto) {
    const auction = await this.prisma.auction.findUnique({
      where: { id: auctionId },
      include: { bids: true },
    });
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

    const mechanism = AuctionMechanismFactory.create(toDomainMechanismType(auction.mechanism));
    const existingBids: DomainBid[] = auction.bids.map(toDomainBid);
    const incoming: DomainBid = { bidderId, amount: dto.amount, timestamp: Date.now() };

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
      throw new BadRequestException(validation.reason);
    }

    // English auctions: the bidder being outbid gets their escrow released immediately.
    if (auction.mechanism === AuctionMechanismType.ENGLISH && existingBids.length > 0) {
      const previousHighest = existingBids.reduce((max, b) => (b.amount > max.amount ? b : max));
      await this.walletService.releaseFunds(previousHighest.bidderId, previousHighest.amount);
      await this.prisma.bid.updateMany({
        where: { auctionId, bidderId: previousHighest.bidderId, status: BidStatus.ACTIVE },
        data: { status: BidStatus.OUTBID },
      });
    }

    await this.walletService.holdFunds(bidderId, dto.amount);

    const bid = await this.prisma.bid.create({
      data: { auctionId, bidderId, amount: dto.amount, heldAmount: dto.amount },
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

  /** Finds every OPEN auction whose deadline has passed and settles it. Polled by AuctionsSchedulerService. */
  async closeExpiredAuctions(): Promise<Auction[]> {
    const expired = await this.prisma.auction.findMany({
      where: { status: AuctionStatus.OPEN, closesAt: { lte: new Date() } },
      select: { id: true },
    });

    const closed: Auction[] = [];
    for (const { id } of expired) {
      closed.push(await this.settleAuction(id));
    }
    return closed;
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

    this.events.emit('auction.closed', { auction: closedAuction } satisfies AuctionClosedEvent);

    return closedAuction;
  }
}
