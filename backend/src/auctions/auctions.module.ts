import { Module } from '@nestjs/common';
import { AuctionsService } from './auctions.service';
import { AuctionsController } from './auctions.controller';
import { AuctionsGateway } from './auctions.gateway';
import { AuctionsSchedulerService } from './auctions-scheduler.service';
import { WalletModule } from '../wallet/wallet.module';
import { AuthModule } from '../auth/auth.module';

@Module({
  imports: [WalletModule, AuthModule],
  providers: [AuctionsService, AuctionsGateway, AuctionsSchedulerService],
  controllers: [AuctionsController],
})
export class AuctionsModule {}
