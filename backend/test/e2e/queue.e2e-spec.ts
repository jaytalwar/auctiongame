import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { PrismaService } from '../../src/prisma/prisma.service';
import { ANTI_SNIPE_WINDOW_MS } from '../../src/auctions/anti-snipe.constants';

/**
 * M4 integration tests: the BullMQ bid-processing queue actually
 * serializes concurrent bids (not just "works when called one at a time"),
 * notifications get created from real auction events, and the delayed
 * close job fires on its own without anything polling or calling it
 * manually.
 */
describe('Bid queue, notifications, and delayed close (e2e)', () => {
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

  async function getBalance(token: string): Promise<number> {
    const res = await request(app.getHttpServer())
      .get('/wallet/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    return res.body.balance;
  }

  function farFutureIso(): string {
    return new Date(Date.now() + 5 * 60 * 1000).toISOString();
  }

  describe('bid queue serialization', () => {
    it('processes two simultaneous equal bids one at a time, accepting only the first', async () => {
      const seller = await registerUser('seller-q1@example.com');
      const bidderA = await registerUser('bidder-a-q1@example.com');
      const bidderB = await registerUser('bidder-b-q1@example.com');

      const createRes = await request(app.getHttpServer())
        .post('/auctions')
        .set('Authorization', `Bearer ${seller.token}`)
        .send({
          title: 'Contested Item',
          mechanism: 'ENGLISH',
          reservePrice: 1000,
          minIncrement: 100,
          closesAt: farFutureIso(),
        })
        .expect(201);
      const auctionId = createRes.body.id;

      // Same amount, fired at the same time — without serialized processing
      // both could read "no existing bids" and both get accepted.
      const [resA, resB] = await Promise.all([
        request(app.getHttpServer())
          .post(`/auctions/${auctionId}/bids`)
          .set('Authorization', `Bearer ${bidderA.token}`)
          .send({ amount: 1100 }),
        request(app.getHttpServer())
          .post(`/auctions/${auctionId}/bids`)
          .set('Authorization', `Bearer ${bidderB.token}`)
          .send({ amount: 1100 }),
      ]);

      const statuses = [resA.status, resB.status].sort();
      expect(statuses).toEqual([201, 400]);

      const auction = await request(app.getHttpServer())
        .get(`/auctions/${auctionId}`)
        .expect(200);
      expect(auction.body.bids).toHaveLength(1);

      // Exactly one bidder actually got charged; the other's balance is untouched.
      const balances = await Promise.all([getBalance(bidderA.token), getBalance(bidderB.token)]);
      const debited = balances.filter((b) => b === STARTING_BALANCE - 1100).length;
      const untouched = balances.filter((b) => b === STARTING_BALANCE).length;
      expect(debited).toBe(1);
      expect(untouched).toBe(1);
    }, 15_000);
  });

  describe('notifications', () => {
    it('notifies an outbid bidder', async () => {
      const seller = await registerUser('seller-n1@example.com');
      const bidder1 = await registerUser('bidder1-n1@example.com');
      const bidder2 = await registerUser('bidder2-n1@example.com');

      const createRes = await request(app.getHttpServer())
        .post('/auctions')
        .set('Authorization', `Bearer ${seller.token}`)
        .send({
          title: 'Outbid Test Item',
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
      await request(app.getHttpServer())
        .post(`/auctions/${auctionId}/bids`)
        .set('Authorization', `Bearer ${bidder2.token}`)
        .send({ amount: 1200 })
        .expect(201);

      const notifsRes = await request(app.getHttpServer())
        .get('/notifications')
        .set('Authorization', `Bearer ${bidder1.token}`)
        .expect(200);

      expect(notifsRes.body).toHaveLength(1);
      expect(notifsRes.body[0].type).toBe('OUTBID');
      expect(notifsRes.body[0].read).toBe(false);

      const notificationId = notifsRes.body[0].id;
      await request(app.getHttpServer())
        .post(`/notifications/${notificationId}/read`)
        .set('Authorization', `Bearer ${bidder1.token}`)
        .expect(200);

      const afterRead = await request(app.getHttpServer())
        .get('/notifications')
        .set('Authorization', `Bearer ${bidder1.token}`)
        .expect(200);
      expect(afterRead.body[0].read).toBe(true);
    }, 15_000);

    it('notifies winner, seller, and losers when an auction closes', async () => {
      const seller = await registerUser('seller-n2@example.com');
      const bidder1 = await registerUser('bidder1-n2@example.com');
      const bidder2 = await registerUser('bidder2-n2@example.com');

      const createRes = await request(app.getHttpServer())
        .post('/auctions')
        .set('Authorization', `Bearer ${seller.token}`)
        .send({
          title: 'Settlement Test Item',
          mechanism: 'VICKREY',
          reservePrice: 500,
          closesAt: farFutureIso(),
        })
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
        .post(`/auctions/${auctionId}/close`)
        .set('Authorization', `Bearer ${seller.token}`)
        .expect(201);

      const [winnerNotifs, loserNotifs, sellerNotifs] = await Promise.all([
        request(app.getHttpServer()).get('/notifications').set('Authorization', `Bearer ${bidder2.token}`),
        request(app.getHttpServer()).get('/notifications').set('Authorization', `Bearer ${bidder1.token}`),
        request(app.getHttpServer()).get('/notifications').set('Authorization', `Bearer ${seller.token}`),
      ]);

      expect(winnerNotifs.body.some((n: any) => n.type === 'AUCTION_WON')).toBe(true);
      expect(loserNotifs.body.some((n: any) => n.type === 'AUCTION_LOST')).toBe(true);
      expect(sellerNotifs.body.some((n: any) => n.type === 'AUCTION_SOLD')).toBe(true);
    }, 15_000);
  });

  describe('delayed close job', () => {
    it('closes an auction on its own once closesAt passes, with no bids and no manual trigger', async () => {
      const seller = await registerUser('seller-dc1@example.com');

      const createRes = await request(app.getHttpServer())
        .post('/auctions')
        .set('Authorization', `Bearer ${seller.token}`)
        .send({
          title: 'Self-Closing Item',
          mechanism: 'ENGLISH',
          reservePrice: 1000,
          minIncrement: 100,
          closesAt: new Date(Date.now() + 2000).toISOString(),
        })
        .expect(201);
      const auctionId = createRes.body.id;

      await new Promise((resolve) => setTimeout(resolve, 4000));

      const auctionRes = await request(app.getHttpServer()).get(`/auctions/${auctionId}`).expect(200);
      expect(auctionRes.body.status).toBe('CLOSED');
      expect(auctionRes.body.winnerId).toBeNull();
    }, 10_000);

    it('reschedules the close job when a bid triggers an anti-snipe extension', async () => {
      const seller = await registerUser('seller-dc2@example.com');
      const bidder = await registerUser('bidder-dc2@example.com');

      // closesAt starts inside the anti-snipe window, so the first bid should push it back.
      const originalClosesAt = new Date(Date.now() + ANTI_SNIPE_WINDOW_MS / 2);
      const createRes = await request(app.getHttpServer())
        .post('/auctions')
        .set('Authorization', `Bearer ${seller.token}`)
        .send({
          title: 'Rescheduled Item',
          mechanism: 'ENGLISH',
          reservePrice: 1000,
          minIncrement: 100,
          closesAt: originalClosesAt.toISOString(),
        })
        .expect(201);
      const auctionId = createRes.body.id;

      await request(app.getHttpServer())
        .post(`/auctions/${auctionId}/bids`)
        .set('Authorization', `Bearer ${bidder.token}`)
        .send({ amount: 1000 })
        .expect(201);

      const auctionRes = await request(app.getHttpServer()).get(`/auctions/${auctionId}`).expect(200);
      expect(new Date(auctionRes.body.closesAt).getTime()).toBeGreaterThan(originalClosesAt.getTime());

      // If the original delayed job hadn't been cancelled and rescheduled,
      // the auction would close right around when it originally would have.
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, originalClosesAt.getTime() - Date.now() + 500)));

      const stillOpenRes = await request(app.getHttpServer()).get(`/auctions/${auctionId}`).expect(200);
      expect(stillOpenRes.body.status).toBe('OPEN');
    }, 20_000);
  });
});
