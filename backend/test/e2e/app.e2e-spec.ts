import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { PrismaService } from '../../src/prisma/prisma.service';

/**
 * Full-stack integration tests: real HTTP requests against a real NestJS
 * app instance, backed by the real Postgres database from docker-compose
 * (not mocked). These exist to prove the money actually moves correctly —
 * escrow held, released on outbid, captured at the right clearing price,
 * and paid out to the seller — which is the part that's easy to get subtly
 * wrong and where unit tests on the domain logic alone wouldn't catch
 * wiring bugs (e.g. forgetting to release a released bid's escrow).
 */
describe('Auction engine (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  const STARTING_BALANCE = 100_000;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await prisma.notification.deleteMany();
    await prisma.bid.deleteMany();
    await prisma.auction.deleteMany();
    await prisma.wallet.deleteMany();
    await prisma.user.deleteMany();
  });

  async function registerUser(email: string) {
    const res = await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email, password: 'password123', displayName: email.split('@')[0] })
      .expect(201);
    return { token: res.body.accessToken as string, userId: res.body.user.id as string };
  }

  /** Far enough out that the anti-sniping window never kicks in during these tests. */
  function farFutureIso(): string {
    return new Date(Date.now() + 5 * 60 * 1000).toISOString();
  }

  async function getBalance(token: string): Promise<number> {
    const res = await request(app.getHttpServer())
      .get('/wallet/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    return res.body.balance;
  }

  describe('Auth', () => {
    it('registers a new user with a funded wallet', async () => {
      const { token } = await registerUser('alice@example.com');
      expect(await getBalance(token)).toBe(STARTING_BALANCE);
    });

    it('rejects a duplicate email', async () => {
      await registerUser('bob@example.com');
      await request(app.getHttpServer())
        .post('/auth/register')
        .send({ email: 'bob@example.com', password: 'password123', displayName: 'Bob2' })
        .expect(409);
    });

    it('logs in with correct credentials and rejects wrong ones', async () => {
      await registerUser('carol@example.com');

      await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: 'carol@example.com', password: 'password123' })
        .expect(200);

      await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: 'carol@example.com', password: 'wrong-password' })
        .expect(401);
    });
  });

  describe('Wallet', () => {
    it('requires authentication', async () => {
      await request(app.getHttpServer()).get('/wallet/me').expect(401);
    });
  });

  describe('English auction — full lifecycle', () => {
    it('refunds an outbid bidder and settles the winner at their own bid', async () => {
      const seller = await registerUser('seller-en@example.com');
      const bidder1 = await registerUser('bidder1-en@example.com');
      const bidder2 = await registerUser('bidder2-en@example.com');

      const createRes = await request(app.getHttpServer())
        .post('/auctions')
        .set('Authorization', `Bearer ${seller.token}`)
        .send({
          title: 'Vintage Watch',
          mechanism: 'ENGLISH',
          reservePrice: 1000,
          minIncrement: 100,
          closesAt: farFutureIso(),
        })
        .expect(201);
      const auctionId = createRes.body.id;

      await request(app.getHttpServer())
        .post(`/auctions/${auctionId}/bids`)
        .set('Authorization', `Bearer ${bidder1.token}`)
        .send({ amount: 1000 })
        .expect(201);

      expect(await getBalance(bidder1.token)).toBe(STARTING_BALANCE - 1000);

      await request(app.getHttpServer())
        .post(`/auctions/${auctionId}/bids`)
        .set('Authorization', `Bearer ${bidder2.token}`)
        .send({ amount: 1200 })
        .expect(201);

      // bidder1 was outbid — their escrow should be fully released
      expect(await getBalance(bidder1.token)).toBe(STARTING_BALANCE);
      expect(await getBalance(bidder2.token)).toBe(STARTING_BALANCE - 1200);

      const closeRes = await request(app.getHttpServer())
        .post(`/auctions/${auctionId}/close`)
        .set('Authorization', `Bearer ${seller.token}`)
        .expect(201);

      expect(closeRes.body.winnerId).toBe(bidder2.userId);
      expect(closeRes.body.clearingPrice).toBe(1200);

      // English pricing: winner pays exactly their own bid, no refund
      expect(await getBalance(bidder2.token)).toBe(STARTING_BALANCE - 1200);
      expect(await getBalance(seller.token)).toBe(STARTING_BALANCE + 1200);
    });
  });

  describe('Vickrey auction — full lifecycle', () => {
    it('charges the winner the second-highest bid and refunds everyone else', async () => {
      const seller = await registerUser('seller-vc@example.com');
      const bidder1 = await registerUser('bidder1-vc@example.com');
      const bidder2 = await registerUser('bidder2-vc@example.com');
      const bidder3 = await registerUser('bidder3-vc@example.com');

      const createRes = await request(app.getHttpServer())
        .post('/auctions')
        .set('Authorization', `Bearer ${seller.token}`)
        .send({ title: 'Rare Painting', mechanism: 'VICKREY', reservePrice: 500, closesAt: farFutureIso() })
        .expect(201);
      const auctionId = createRes.body.id;

      await request(app.getHttpServer())
        .post(`/auctions/${auctionId}/bids`)
        .set('Authorization', `Bearer ${bidder1.token}`)
        .send({ amount: 900 })
        .expect(201);
      await request(app.getHttpServer())
        .post(`/auctions/${auctionId}/bids`)
        .set('Authorization', `Bearer ${bidder2.token}`)
        .send({ amount: 1500 })
        .expect(201);
      await request(app.getHttpServer())
        .post(`/auctions/${auctionId}/bids`)
        .set('Authorization', `Bearer ${bidder3.token}`)
        .send({ amount: 1200 })
        .expect(201);

      const closeRes = await request(app.getHttpServer())
        .post(`/auctions/${auctionId}/close`)
        .set('Authorization', `Bearer ${seller.token}`)
        .expect(201);

      // bidder2 had the highest bid (1500) but only pays the second-highest (1200)
      expect(closeRes.body.winnerId).toBe(bidder2.userId);
      expect(closeRes.body.clearingPrice).toBe(1200);

      expect(await getBalance(bidder2.token)).toBe(STARTING_BALANCE - 1200);
      expect(await getBalance(bidder1.token)).toBe(STARTING_BALANCE);
      expect(await getBalance(bidder3.token)).toBe(STARTING_BALANCE);
      expect(await getBalance(seller.token)).toBe(STARTING_BALANCE + 1200);
    });
  });

  describe('Wallet protection', () => {
    it('rejects a bid that exceeds the bidder\'s available balance', async () => {
      const seller = await registerUser('seller-wp@example.com');
      const bidder = await registerUser('bidder-wp@example.com');

      const createRes = await request(app.getHttpServer())
        .post('/auctions')
        .set('Authorization', `Bearer ${seller.token}`)
        .send({
          title: 'Sports Car',
          mechanism: 'SEALED_FIRST_PRICE',
          reservePrice: 500,
          closesAt: farFutureIso(),
        })
        .expect(201);
      const auctionId = createRes.body.id;

      await request(app.getHttpServer())
        .post(`/auctions/${auctionId}/bids`)
        .set('Authorization', `Bearer ${bidder.token}`)
        .send({ amount: STARTING_BALANCE + 1 })
        .expect(400);

      expect(await getBalance(bidder.token)).toBe(STARTING_BALANCE);
    });
  });
});
