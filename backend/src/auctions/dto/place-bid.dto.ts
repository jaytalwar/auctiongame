import { IsInt, IsPositive } from 'class-validator';

export class PlaceBidDto {
  /** In cents. */
  @IsInt()
  @IsPositive()
  amount!: number;
}
