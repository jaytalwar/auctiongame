# Auction & Matching Engine

A real-time auction platform that implements **four different auction
mechanisms** and a **stable-matching engine**, built to actually demonstrate
game theory / mechanism design rather than just being another "bid on stuff"
CRUD app.

## What this actually is, in plain terms

Most auction site tutorials implement exactly one bidding mode (usually
"highest bid wins, everyone sees everyone's bids") and call it a day. That's
only one of several ways an auction can be designed, and the choice of design
changes how people should rationally bid.

This project implements four of the classic mechanisms from auction theory,
plus a separate matching engine based on the Gale-Shapley algorithm (the
same idea behind the algorithm that matches medical residents to hospitals,
or students to schools). Below is what each one does and why it's there.

### The four auction mechanisms

| Mechanism | How it works | Who pays what |
|---|---|---|
| **English (ascending)** | The classic "going once, going twice" auction. Bidders openly outbid each other in real time; each new bid must beat the current highest by some minimum increment. | Winner pays their own final bid. |
| **Dutch (descending)** | The price starts high and ticks down over time. The first person to say "I'll take it" wins instantly at whatever price the clock is at. | Winner pays the clock price at the moment they accepted. |
| **Sealed first-price** | Everyone submits one hidden bid, no one sees anyone else's. Highest bid wins. | Winner pays their own bid. Because you pay what you bid, rational bidders "shade" their bid below what the item is actually worth to them, to leave some profit margin — nobody bids their true value. |
| **Vickrey (second-price sealed-bid)** | Same as sealed first-price (hidden, one bid each) — but the winner pays the *second*-highest bid, not their own. | Winner pays the runner-up's bid. |

The Vickrey mechanism is the interesting one: because you don't pay what you
bid, bidding your **true valuation** — not more, not less — is a *weakly
dominant strategy*. There's never a bidding strategy that does strictly
better than bidding what the item is actually worth to you, no matter what
anyone else does. That's not just asserted in this repo — it's tested. See
[`backend/test/auctions/vickrey.mechanism.spec.ts`](backend/test/auctions/vickrey.mechanism.spec.ts):
it simulates 500 randomized opponent-bidding scenarios and checks that
bidding truthfully never loses to shading the bid up or down in any of them.

### The matching engine (Gale-Shapley / stable matching)

Separately from auctions, this project implements the **Gale-Shapley
deferred-acceptance algorithm** — a way to pair up two groups (e.g. buyers
and sellers, riders and drivers, students and schools) so that the result is
*stable*: there's no pair, one from each side, who would both rather be
matched to each other than to who they were actually matched with. If such a
pair existed, they'd have an incentive to break the system and pair up
outside it — a stable matching guarantees that can't happen.

The algorithm works like this: everyone on the "proposing" side proposes to
their top choice. Anyone who gets a better offer later can drop a current
match for it, and the person dropped goes back and proposes to their next
choice. This repeats until everyone is settled. It's proven to always
terminate in a stable matching, and it's optimal for whichever side does the
proposing.

This is verified in [`backend/test/matching/gale-shapley.spec.ts`](backend/test/matching/gale-shapley.spec.ts)
with a stability checker that scans the output for "blocking pairs" —
if it ever finds one, the matching isn't actually stable and the test fails.

## Project status

- [x] **M1** — Auction mechanism domain logic (all four types) + Gale-Shapley
      matching, framework-agnostic, 25 unit tests
- [x] **M2** — Persistence (PostgreSQL/Prisma), REST API, JWT auth,
      wallet/escrow so bids are actually backed by funds — see
      [API endpoints](#api-endpoints-m2) below
- [x] **M3** — Real-time bidding over WebSocket, Redis pub/sub so it works
      across multiple server instances, anti-sniping auto-extend — see
      [Real-time layer](#real-time-layer-m3) below
- [x] **M4** — Bid processing queue (BullMQ), precise auction scheduling,
      notifications (outbid / won / lost / sold) — see
      [Bid queue, scheduling & notifications](#bid-queue-scheduling--notifications-m4) below
- [ ] **M5** — Fraud/shill-bid detection heuristics, analytics dashboard
- [ ] **M6** — Load testing (k6), CI, deployment

## Architecture

```
auction-game/
├── backend/                     NestJS + TypeScript API
│   ├── prisma/schema.prisma         User, Wallet, Auction, Bid models
│   └── src/
│       ├── auctions/domain/         Pure auction mechanism logic (no
│       │                            framework dependencies — just rules)
│       ├── matching/domain/         Gale-Shapley stable matching
│       ├── auctions/                REST API + WebSocket gateway wiring the
│       │                            domain logic to Postgres + wallet escrow
│       │   └── queue/                   BullMQ: serialized bid processing +
│       │                                precise per-auction close scheduling
│       ├── auth/                    JWT register/login
│       ├── wallet/                  Escrow: hold / release / capture funds
│       ├── notifications/           Outbid/won/lost/sold, from the same
│       │                            domain events the WS gateway broadcasts
│       └── redis-io.adapter.ts      Redis pub/sub backing for Socket.io,
│                                    so bid broadcasts reach every server
│                                    instance, not just the one that got the bid
├── frontend/                    React + TypeScript + Tailwind client
│   └── src/
│       ├── context/AuthContext.tsx  Session, wallet, and the WebSocket
│       │                            connection lifecycle
│       ├── pages/                   Home, login/register, create-auction,
│       │                            and the live auction detail page
│       └── components/              Navbar, notifications dropdown,
│                                    auction card, live countdown
└── docker-compose.yml            Postgres + Redis for local dev
```

The domain logic under `*/domain/` is deliberately kept independent of
NestJS, the database, or the transport layer. An `AuctionMechanism` doesn't
know or care whether a bid arrived over a WebSocket or a REST call — it just
takes a list of bids and a context, and returns who won and what they pay.
That's what makes it possible to unit test the actual game theory without
spinning up a server or a database.

## API endpoints (M2)

All money amounts are integers in **cents** (avoids floating-point error on
anything involving currency).

| Endpoint | Auth | What it does |
|---|---|---|
| `POST /auth/register` | — | Create an account. New users start with a $1000 (100,000¢) wallet balance so they can bid right away. |
| `POST /auth/login` | — | Get a JWT. |
| `GET /wallet/me` | JWT | Current balance + amount held in escrow across active bids. |
| `POST /auctions` | JWT | Create an auction (`mechanism`: `ENGLISH` \| `DUTCH` \| `SEALED_FIRST_PRICE` \| `VICKREY`). |
| `GET /auctions` | — | List auctions. |
| `GET /auctions/:id` | — | Auction detail + bid history. |
| `POST /auctions/:id/bids` | JWT | Place a bid. Validated by the matching `AuctionMechanism`, then funds are held in escrow — a bid that would overdraw your wallet is rejected before it ever touches the auction. |
| `POST /auctions/:id/close` | JWT (seller only) | Resolves the mechanism, settles every bidder's escrow (winner captured at the clearing price, everyone else refunded), and pays the seller. |

Escrow example: under an English auction, being outbid immediately releases
your held funds back to your available balance. Under Vickrey, the winner's
*full bid* is held, but only the *second-highest bid* is actually captured
when the auction closes — the difference is refunded. This is exercised
end-to-end in [`backend/test/e2e/app.e2e-spec.ts`](backend/test/e2e/app.e2e-spec.ts)
against a real Postgres database, not mocks.

## Real-time layer (M3)

Auctions can be bid on live over WebSocket, at `ws://.../auctions` (Socket.io):

| Client → Server event | Payload | What happens |
|---|---|---|
| `auction:join` | `{ auctionId }` | Joins that auction's broadcast room. Anonymous connections are allowed — you don't need a token to *watch*. |
| `auction:leave` | `{ auctionId }` | Leaves the room. |
| `auction:bid` | `{ auctionId, amount }` | Places a bid — goes through the exact same `AuctionMechanism` validation and wallet escrow as `POST /auctions/:id/bids`. Requires a JWT passed as `{ auth: { token } }` on connection. The ack callback returns `{ accepted, bid }` or `{ accepted: false, reason }`. |

| Server → Client (broadcast to the room) | Payload | When |
|---|---|---|
| `auction:bid-placed` | `{ auctionId, bid, auction }` | Any time a bid is accepted, from *either* transport — a bid placed over REST also broadcasts here. |
| `auction:extended` | `{ auctionId, closesAt }` | Anti-sniping: a bid landed inside the closing window, so the deadline got pushed back. |
| `auction:closed` | `{ auction }` | The auction resolved — manually by the seller, or automatically once its deadline passes. |

**Anti-sniping**: every auction has a required `closesAt`. A bid landing within the last 30 seconds before that deadline pushes it back by 60 seconds — the classic fix for someone winning purely by bidding in the last instant of an ascending auction. Closing itself is now handled by a precise BullMQ delayed job scheduled for exactly `closesAt` (see M4 below), not a poll.

**Horizontal scaling**: Socket.io's room broadcasting defaults to in-memory, which only works within one process. `RedisIoAdapter` backs it with Redis pub/sub instead, so a bid accepted by server instance A correctly reaches a bidder connected to instance B — this is what makes "real-time" actually mean something under a load balancer rather than only in a single-process demo. Verified against a real Socket.io client (not a mock) in [`backend/test/e2e/websocket.e2e-spec.ts`](backend/test/e2e/websocket.e2e-spec.ts).

## Bid queue, scheduling & notifications (M4)

**The bid queue is the actual fix for a real race condition.** Two bids arriving at the same instant for the same auction can both read "no existing bids" before either one writes — without something serializing them, both could get accepted. Every bid, over REST or WebSocket, now goes through one BullMQ queue (`bid-processing`) with **worker concurrency 1**, so bids process strictly one at a time and the second one in any race correctly sees the first one's result. The HTTP/WS caller still gets an immediate response — `AuctionsService.placeBid` enqueues the job and awaits its result via `job.waitUntilFinished()` — so the API contract didn't change, only what happens underneath it. [`backend/test/e2e/queue.e2e-spec.ts`](backend/test/e2e/queue.e2e-spec.ts) fires two identical simultaneous bids at the same auction and asserts exactly one is accepted.

The obvious tradeoff: concurrency 1 means bids for *different* auctions can't process in parallel either. That's a deliberate simplicity-first choice, not a ceiling — the fix at real scale is sharding by `auctionId` across multiple queues/workers so unrelated auctions stop contending, which is straightforward to add once a single worker is actually the bottleneck.

**Auction closing moved from a poll to a precise schedule.** Every auction gets a BullMQ *delayed* job fired at exactly `closesAt` (`AuctionsService.scheduleClose` / `AuctionClosingProcessor`), rescheduled whenever anti-sniping pushes the deadline back. The M3 interval poll (`AuctionsSchedulerService`) stays in place as a safety net — it catches anything the delayed job missed (e.g. Redis losing delayed jobs on a restart) — but it's no longer the primary mechanism. Both call the same idempotent `closeIfStillOpen`, so it's safe for them to occasionally overlap.

**Notifications** are generated from the same domain events the WebSocket gateway already broadcasts from (`auction.bid.outbid`, `auction.closed`) — no separate code path to keep in sync. They're persisted (`GET /notifications`, `POST /notifications/:id/read`) and pushed live: on connection, an authenticated WebSocket client joins a personal `user:{userId}` room and receives a `notification:new` event the moment one is created.

| Trigger | Recipient | Type |
|---|---|---|
| Outbid (English) | The bidder who got outbid | `OUTBID` |
| Auction closes with a winner | Winner | `AUCTION_WON` |
| Auction closes with a winner | Seller | `AUCTION_SOLD` |
| Auction closes with a winner | Every other bidder | `AUCTION_LOST` |
| Auction closes with no winner (reserve not met) | Seller | `AUCTION_UNSOLD` |

## Frontend

A React client that talks to every part of the backend above: register/login, browse and create auctions across all four mechanisms, bid live over WebSocket with a real-time countdown (including watching anti-snipe push the deadline back), and get notifications pushed to a bell dropdown the instant they happen — all without a page reload.

A few deliberate choices worth calling out:
- **Bids go over the WebSocket, not REST**, using the `auction:bid` ack contract — the same real-time path exercised in the backend's e2e tests, not a separate "simple" code path for the demo.
- **Sealed-bid mechanisms (`SEALED_FIRST_PRICE`, `VICKREY`) hide other bidders' amounts** in the live feed while the auction is still open — your own bid is always visible, everyone else's shows as `🔒 hidden` until the auction closes. This mirrors what "sealed" is supposed to mean, even though the current API technically returns full bid data (nothing sensitive — auction bids, not passwords — but worth knowing if you're inspecting network traffic).
- **Dutch auctions currently show a single "Accept for $X" button** rather than a ticking price, matching what the backend actually supports today (see the M2 note on Dutch auctions above) — the UI doesn't pretend to have a live descending clock the API doesn't yet drive.

## Tech stack

- **Backend:** NestJS, TypeScript, PostgreSQL (via Prisma 7 + `pg` driver adapter), JWT auth (Passport), Redis (pub/sub for Socket.io + BullMQ), Socket.io, BullMQ
- **Frontend:** React 19, TypeScript, Vite, Tailwind CSS 4, React Router, Socket.io-client
- **Infra:** Docker Compose, GitHub Actions

## Running it locally

```bash
docker compose up -d          # Postgres + Redis
cd backend
npm install
cp .env.example .env          # defaults already match docker-compose
npx prisma migrate dev        # create the database schema
npm run start:dev             # http://localhost:3000/health to check
```

In a second terminal:

```bash
cd frontend
npm install
npm run dev                   # http://localhost:5173
```

## Running the tests

```bash
cd backend
npx jest                # unit tests — pure domain logic, no infra needed
npm run test:e2e         # full HTTP + WebSocket + database integration tests
                          # (requires `docker compose up -d` first)
```
