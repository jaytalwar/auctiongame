# Auction & Matching Engine

A scalable, real-time auction platform implementing multiple auction mechanisms
(English, Dutch, Sealed First-Price, Vickrey) plus a stable-matching engine
(Gale-Shapley) — built to demonstrate applied mechanism design and game theory,
not just CRUD-over-a-database.

## Why this exists

Most auction demos implement one bidding mode with no real economic reasoning
behind it. This project implements four mechanisms behind a common interface,
proves properties about them with tests (e.g. that truthful bidding is a
dominant strategy under Vickrey, that Gale-Shapley output has no blocking
pairs), and is built to actually scale horizontally (stateless API + WebSocket
fan-out via Redis pub/sub, queued bid processing, Postgres for transactional
integrity on money).

## Architecture

```
auction-game/
├── backend/           NestJS + TypeScript API, WebSocket gateway, domain logic
│   └── src/
│       ├── auctions/domain/   Pure, framework-agnostic auction mechanisms
│       └── matching/domain/   Gale-Shapley stable matching
├── frontend/          React + TypeScript client (live bidding UI, dashboards)
└── docker-compose.yml Postgres + Redis for local dev
```

## Roadmap

- [x] **M1** — Project skeleton + auction mechanism domain logic (English, Dutch,
      Sealed First-Price, Vickrey) + Gale-Shapley matching, fully unit tested
- [ ] **M2** — Persistence (Postgres/Prisma), REST API, auth (JWT), wallet/escrow
- [ ] **M3** — Real-time bidding over WebSocket, Redis pub/sub for multi-instance
      fan-out, anti-sniping auto-extend
- [ ] **M4** — Bid processing queue (BullMQ), auction scheduling, notifications
- [ ] **M5** — Fraud/shill-bid detection heuristics, analytics dashboard
- [ ] **M6** — Load testing (k6), Docker Compose, CI, deployment

## Tech stack

Backend: NestJS, TypeScript, PostgreSQL (Prisma), Redis, BullMQ, Socket.io
Frontend: React, TypeScript, Vite
Infra: Docker Compose, GitHub Actions
