# PropertyOS

Property management for Namibia: sectional title bodies corporate, HOAs and estates, and residential and commercial rentals. Everything runs on one double-entry ledger.

## Who uses it

| User | Where | What they do |
| --- | --- | --- |
| Managing agents | `/app` | Billing, banking, invoices, maintenance, leases, meetings, compliance, messaging |
| Trustees | `/portal/trustee` | Check live balances and arrears, approve supplier invoices (two signatures, Rules r25), follow compliance |
| Owners and tenants | `/portal` | See statements and payment references, log maintenance, read documents, vote and give proxies |

## Built for Namibian law

- Sectional Titles Act 2 of 2009 and Sectional Titles Rules (GN 224/2014):
  - levies split by participation quota
  - AGM within 4 months of year-end, with 14 days' notice
  - quorum tiers by scheme size
  - owners in arrears can't vote, and the managing agent can't hold proxies
  - two-trustee approval
  - February year-end by default
- Trust-account rules: per-property ledgers, monthly reconciliation and an audit trail, ready for the Property Practitioners Act 11 of 2024.
- Amounts are in N$, held as integer cents.

Have a Namibian lawyer confirm the legal references before go-live.

## Stack

- Next.js 15 (App Router, server actions), TypeScript, Tailwind CSS
- PostgreSQL with Prisma 6
- Vitest for unit tests

Integrations are written as adapters. When no API keys are set, each one runs in log mode, so the app works fully without them.

## Run locally

```bash
cp .env.example .env              # set DATABASE_URL and SESSION_SECRET
npm install
npx prisma migrate deploy
npm run db:seed                   # demo agency in Windhoek
npm run dev                       # http://localhost:3000
```

The demo logins all use the password `demo1234`:

- `agent@demo.na`: managing agent
- `trustee@demo.na`: trustee and chairperson at Klein Windhoek Villas
- `owner@demo.na`: owner of Unit 3
- `tenant@demo.na`: tenant in Flat 2, Ludwigsdorf

## Hosted demo (Render, free)

`render.yaml` sets up a free web service and a free PostgreSQL database on Render. Open
https://render.com/deploy?repo=https://github.com/killua-9/propertyos, sign in with GitHub and click **Deploy Blueprint**. On the first start the database is migrated and loaded with the demo data. Later restarts keep existing data.

Limits of the free plan:
- The app sleeps after 15 minutes without visitors, and the first visit afterwards takes about a minute.
- The free database expires after 30 days unless it's upgraded.
- Uploaded documents are lost when the service restarts.

The AI copilot gives fixed answers until `ANTHROPIC_API_KEY` is set.

## Checks

```bash
npm test            # unit tests (ledger, billing, matching, meetings...)
npm run typecheck
npm run lint
```

## Design rules

- All money moves go through `postEntry` in `src/lib/ledger.ts`. Every entry must balance, and entries are immutable. To correct a mistake, reverse the entry.
- Business logic lives in `src/lib`, and pages stay thin.
- Every query is scoped to the viewer's organisation, or to the parties linked to their portal login.
- Every change is written to the audit log.

See the product plan for the roadmap and the integration strategy.
