import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { AuctionsService } from './auctions.service';
import { AuctionsController } from './auctions.controller';
import { AuctionsGateway } from './auctions.gateway';
import { AuctionsSchedulerService } from './auctions-scheduler.service';
import { BidProcessor } from './queue/bid.processor';
import { AuctionClosingProcessor } from './queue/auction-closing.processor';
import { BidQueueEventsService } from './queue/bid-queue-events.service';
import { AUCTION_CLOSING_QUEUE, BID_QUEUE } from './queue/queue.constants';
import { WalletModule } from '../wallet/wallet.module';
import { AuthModule } from '../auth/auth.module';

@Module({
  imports: [WalletModule, AuthModule, BullModule.registerQueue({ name: BID_QUEUE }, { name: AUCTION_CLOSING_QUEUE })],
  providers: [
    AuctionsService,
    AuctionsGateway,
    AuctionsSchedulerService,
    BidProcessor,
    AuctionClosingProcessor,
    BidQueueEventsService,
  ],
  controllers: [AuctionsController],
})
export class AuctionsModule {}
