import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { io, Socket } from 'socket.io-client';
import { AppModule } from '../../src/app.module';
import { PrismaService } from '../../src/prisma/prisma.service';
import { AuctionsService } from '../../src/auctions/auctions.service';
import { ANTI_SNIPE_EXTENSION_MS, ANTI_SNIPE_WINDOW_MS } from '../../src/auctions/anti-snipe.constants';

/**
 * Real-time layer tests: an actual socket.io-client connection against a
 * live HTTP+WS server (not the transport-agnostic domain unit tests), to
 * prove bids placed over WebSocket go through the same validation/escrow
 * as REST, get broadcast to everyone in the auction's room, and that the
 * anti-sniping deadline extension actually happens.
 */
describe('Auction WebSocket gateway (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let auctionsService: AuctionsService;
  let baseUrl: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    await app.listen(0, '127.0.0.1'); // socket.io-client needs a real bound port, unlike supertest

    const address = app.getHttpServer().address();
    baseUrl = `http://127.0.0.1:${address.port}`;
    prisma = app.get(PrismaService);
    auctionsService = app.get(AuctionsService);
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

  function waitFor<T = unknown>(socket: Socket, event: string): Promise<T> {
    return new Promise((resolve) => socket.once(event, resolve));
  }

  /**
   * socket.io-client auto-connects the moment `io(...)` is called, so
   * attaching a `.once('connect', ...)` listener afterwards can race the
   * event firing first (especially over localhost). `autoConnect: false`
   * plus an explicit `.connect()` after the listener is attached avoids
   * that race deterministically.
   */
  async function connect(token?: string): Promise<Socket> {
    const socket = io(`${baseUrl}/auctions`, {
      transports: ['websocket'],
      forceNew: true,
      autoConnect: false,
      auth: token ? { token } : {},
    });
    const connected = waitFor(socket, 'connect');
    socket.connect();
    await connected;
    return socket;
  }

  it('broadcasts a bid placed over WebSocket to every client watching the auction', async () => {
    const seller = await registerUser('seller-ws@example.com');
    const bidder = await registerUser('bidder-ws@example.com');
    const watcher = await registerUser('watcher-ws@example.com');

    const createRes = await request(app.getHttpServer())
      .post('/auctions')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({
        title: 'Live Auction Item',
        mechanism: 'ENGLISH',
        reservePrice: 1000,
        minIncrement: 100,
        closesAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      })
      .expect(201);
    const auctionId = createRes.body.id;

    const bidderSocket = await connect(bidder.token);
    const watcherSocket = await connect(watcher.token);

    try {
      bidderSocket.emit('auction:join', { auctionId });
      watcherSocket.emit('auction:join', { auctionId });

      const broadcastPromise = waitFor<{ auctionId: string; bid: { amount: number; bidderId: string } }>(
        watcherSocket,
        'auction:bid-placed',
      );

      const ack: any = await new Promise((resolve) =>
        bidderSocket.emit('auction:bid', { auctionId, amount: 1000 }, resolve),
      );
      expect(ack.accepted).toBe(true);

      const broadcast = await broadcastPromise;
      expect(broadcast.auctionId).toBe(auctionId);
      expect(broadcast.bid.amount).toBe(1000);
      expect(broadcast.bid.bidderId).toBe(bidder.userId);
    } finally {
      bidderSocket.disconnect();
      watcherSocket.disconnect();
    }
  }, 10_000);

  it('rejects a bid from a socket with no auth token', async () => {
    const seller = await registerUser('seller-ws2@example.com');
    const createRes = await request(app.getHttpServer())
      .post('/auctions')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({
        title: 'Another Item',
        mechanism: 'ENGLISH',
        reservePrice: 1000,
        minIncrement: 100,
        closesAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      })
      .expect(201);
    const auctionId = createRes.body.id;

    const anonSocket = await connect();
    try {
      anonSocket.emit('auction:join', { auctionId });

      const ack: any = await new Promise((resolve) =>
        anonSocket.emit('auction:bid', { auctionId, amount: 1000 }, resolve),
      );
      expect(ack.accepted).toBe(false);
      expect(ack.reason).toMatch(/authentication/i);
    } finally {
      anonSocket.disconnect();
    }
  }, 10_000);

  it('extends closesAt when a bid lands inside the anti-sniping window', async () => {
    const seller = await registerUser('seller-ws3@example.com');
    const bidder = await registerUser('bidder-ws3@example.com');

    // closesAt is well inside the anti-snipe window right from the start,
    // so the very first bid should trigger an extension.
    const originalClosesAt = new Date(Date.now() + ANTI_SNIPE_WINDOW_MS / 2);
    const createRes = await request(app.getHttpServer())
      .post('/auctions')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({
        title: 'Snipe Target',
        mechanism: 'ENGLISH',
        reservePrice: 1000,
        minIncrement: 100,
        closesAt: originalClosesAt.toISOString(),
      })
      .expect(201);
    const auctionId = createRes.body.id;

    const bidderSocket = await connect(bidder.token);
    try {
      bidderSocket.emit('auction:join', { auctionId });

      const extendedPromise = waitFor<{ auctionId: string; closesAt: string }>(bidderSocket, 'auction:extended');

      await new Promise((resolve) => bidderSocket.emit('auction:bid', { auctionId, amount: 1000 }, resolve));

      const extended = await extendedPromise;
      const newClosesAt = new Date(extended.closesAt).getTime();
      expect(newClosesAt).toBeGreaterThan(originalClosesAt.getTime());
      expect(newClosesAt).toBeGreaterThanOrEqual(Date.now() + ANTI_SNIPE_EXTENSION_MS - 2_000);
    } finally {
      bidderSocket.disconnect();
    }
  }, 10_000);

  it('closeExpiredAuctions settles an auction whose deadline has passed and broadcasts it', async () => {
    const seller = await registerUser('seller-ws4@example.com');
    const bidder = await registerUser('bidder-ws4@example.com');

    const createRes = await request(app.getHttpServer())
      .post('/auctions')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({
        title: 'Expiring Item',
        mechanism: 'VICKREY',
        reservePrice: 500,
        closesAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      })
      .expect(201);
    const auctionId = createRes.body.id;

    await request(app.getHttpServer())
      .post(`/auctions/${auctionId}/bids`)
      .set('Authorization', `Bearer ${bidder.token}`)
      .send({ amount: 900 })
      .expect(201);

    // Force the deadline into the past directly — faster and less flaky
    // than waiting on the real scheduler's poll interval.
    await prisma.auction.update({ where: { id: auctionId }, data: { closesAt: new Date(Date.now() - 1000) } });

    const watcherSocket = await connect();
    try {
      watcherSocket.emit('auction:join', { auctionId });

      const closedPromise = waitFor<{ auction: { id: string; status: string; winnerId: string } }>(
        watcherSocket,
        'auction:closed',
      );

      await auctionsService.closeExpiredAuctions();

      const closed = await closedPromise;
      expect(closed.auction.id).toBe(auctionId);
      expect(closed.auction.status).toBe('CLOSED');
      expect(closed.auction.winnerId).toBe(bidder.userId);
    } finally {
      watcherSocket.disconnect();
    }
  }, 10_000);
});
