import { Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { JwtPayload } from '../auth/types/jwt-payload.interface';
import { Notification } from '../generated/prisma/client';
import { AuctionClosedEvent, AuctionExtendedEvent, AuctionsService, BidPlacedEvent } from './auctions.service';

interface SocketData {
  userId?: string;
}

function auctionRoom(auctionId: string): string {
  return `auction:${auctionId}`;
}

function userRoom(userId: string): string {
  return `user:${userId}`;
}

/**
 * Real-time layer over the same AuctionsService used by the REST API — a
 * bid placed here goes through the exact same mechanism validation and
 * wallet escrow as a bid placed over HTTP. Broadcasting is driven by the
 * `auction.*` events AuctionsService emits, not by calling this gateway
 * directly, so REST-originated bids/closes (e.g. the scheduler auto-closing
 * an expired auction) also reach connected clients.
 */
@WebSocketGateway({ cors: { origin: '*' }, namespace: '/auctions' })
export class AuctionsGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server!: Server;

  private readonly logger = new Logger(AuctionsGateway.name);

  constructor(
    private readonly auctionsService: AuctionsService,
    private readonly jwtService: JwtService,
  ) {}

  /** Anonymous connections are allowed (to watch live bidding); a bad token is not. */
  async handleConnection(client: Socket) {
    const token = client.handshake.auth?.token as string | undefined;
    if (!token) return;

    try {
      const payload = await this.jwtService.verifyAsync<JwtPayload>(token);
      (client.data as SocketData).userId = payload.sub;
      // Personal room for this user's own notifications (outbid/won/lost/sold).
      client.join(userRoom(payload.sub));
    } catch {
      client.emit('auction:error', { message: 'Invalid or expired token' });
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket) {
    this.logger.debug(`Client disconnected: ${client.id}`);
  }

  // Note: these handlers deliberately return a plain value rather than a
  // NestJS WsResponse ({ event, data }) shape. The socket.io adapter treats
  // a truthy `response.event` as an instruction to *emit a new event* back
  // to the client instead of invoking the ack callback the client passed to
  // `.emit(event, payload, callback)` — since these are simple
  // request/response calls (join/leave/bid), the ack callback is what we
  // actually want.

  @SubscribeMessage('auction:join')
  handleJoin(@ConnectedSocket() client: Socket, @MessageBody() data: { auctionId: string }) {
    client.join(auctionRoom(data.auctionId));
    return { auctionId: data.auctionId, joined: true };
  }

  @SubscribeMessage('auction:leave')
  handleLeave(@ConnectedSocket() client: Socket, @MessageBody() data: { auctionId: string }) {
    client.leave(auctionRoom(data.auctionId));
    return { auctionId: data.auctionId, left: true };
  }

  @SubscribeMessage('auction:bid')
  async handleBid(@ConnectedSocket() client: Socket, @MessageBody() data: { auctionId: string; amount: number }) {
    const userId = (client.data as SocketData).userId;
    if (!userId) {
      return { accepted: false, reason: 'Authentication required to bid' };
    }
    if (!Number.isInteger(data.amount) || data.amount <= 0) {
      return { accepted: false, reason: 'Bid amount must be a positive integer' };
    }

    try {
      const bid = await this.auctionsService.placeBid(data.auctionId, userId, { amount: data.amount });
      return { accepted: true, bid };
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'Bid rejected';
      return { accepted: false, reason };
    }
  }

  @OnEvent('auction.bid.placed')
  broadcastBidPlaced(payload: BidPlacedEvent) {
    this.server.to(auctionRoom(payload.auctionId)).emit('auction:bid-placed', payload);
  }

  @OnEvent('auction.extended')
  broadcastExtended(payload: AuctionExtendedEvent) {
    this.server.to(auctionRoom(payload.auctionId)).emit('auction:extended', payload);
  }

  @OnEvent('auction.closed')
  broadcastClosed(payload: AuctionClosedEvent) {
    this.server.to(auctionRoom(payload.auction.id)).emit('auction:closed', payload);
  }

  @OnEvent('notification.created')
  pushNotification(notification: Notification) {
    this.server.to(userRoom(notification.userId)).emit('notification:new', notification);
  }
}
