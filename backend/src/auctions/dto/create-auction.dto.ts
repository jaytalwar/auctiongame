import { IsEnum, IsISO8601, IsInt, IsOptional, IsPositive, IsString, MinLength } from 'class-validator';
import { AuctionMechanismType } from '../../generated/prisma/enums';

export class CreateAuctionDto {
  @IsString()
  @MinLength(1)
  title!: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsEnum(AuctionMechanismType)
  mechanism!: AuctionMechanismType;

  /** In cents. */
  @IsInt()
  @IsPositive()
  reservePrice!: number;

  /** English only, in cents. */
  @IsOptional()
  @IsInt()
  @IsPositive()
  minIncrement?: number;

  /** Dutch only, in cents. */
  @IsOptional()
  @IsInt()
  @IsPositive()
  startPrice?: number;

  /** ISO 8601 timestamp. Must be in the future. */
  @IsISO8601()
  closesAt!: string;
}
