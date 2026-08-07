import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { WalletService } from '../wallet/wallet.service';
import { AuctionMechanismType, AuctionStatus, BidStatus } from '../generated/prisma/enums';
import { AuctionMechanismFactory } from './domain/mechanisms/auction-mechanism.factory';
import { AuctionContext, Bid as DomainBid } from './domain/types';
import { toDomainBid, toDomainMechanismType } from './mechanism-mapping';
import { CreateAuctionDto } from './dto/create-auction.dto';
import { PlaceBidDto } from './dto/place-bid.dto';

@Injectable()
export class AuctionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly walletService: WalletService,
  ) {}

  create(sellerId: string, dto: CreateAuctionDto) {
    return this.prisma.auction.create({
      data: {
        title: dto.title,
        description: dto.description,
        mechanism: dto.mechanism,
        reservePrice: dto.reservePrice,
        minIncrement: dto.minIncrement,
        startPrice: dto.startPrice,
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
      // Dutch auctions don't yet have a live descending clock (that lands in
      // M3 with WebSocket + a scheduler) — for now the "clock price" is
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

  /** Resolves the mechanism, settles every bidder's escrow, and pays the seller. */
  private async settleAuction(auctionId: string) {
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

    return this.prisma.auction.update({
      where: { id: auctionId },
      data: {
        status: AuctionStatus.CLOSED,
        winnerId: result.winnerId,
        clearingPrice: result.winnerId ? result.clearingPrice : null,
        closedAt: new Date(),
      },
    });
  }
}
