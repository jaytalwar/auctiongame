import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AuctionsService } from './auctions.service';
import { CreateAuctionDto } from './dto/create-auction.dto';
import { PlaceBidDto } from './dto/place-bid.dto';

@Controller('auctions')
export class AuctionsController {
  constructor(private readonly auctionsService: AuctionsService) {}

  @Get()
  findAll() {
    return this.auctionsService.findAll();
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.auctionsService.findOne(id);
  }

  @UseGuards(JwtAuthGuard)
  @Post()
  create(@CurrentUser('userId') sellerId: string, @Body() dto: CreateAuctionDto) {
    return this.auctionsService.create(sellerId, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/bids')
  placeBid(
    @Param('id') id: string,
    @CurrentUser('userId') bidderId: string,
    @Body() dto: PlaceBidDto,
  ) {
    return this.auctionsService.placeBid(id, bidderId, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/close')
  close(@Param('id') id: string, @CurrentUser('userId') requesterId: string) {
    return this.auctionsService.close(id, requesterId);
  }
}
