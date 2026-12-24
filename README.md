# ClipStack - Budget in Style

A Next.js 14+ PWA for barbers and beauty professionals to manage irregular income using a bucket-based budgeting system.

## Features

- 🔐 Magic Link Authentication
- 💰 Quick Income Entry (sub-5-second flow)
- 🪣 Automatic Bucket Allocation
- 📊 Stability Meter
- 📈 Weekly Income Charts
- 🏠 Booth Rent Reminders
- 💵 Quarterly Tax Estimates
- ⚡ Connection status indicator
- 📱 PWA - Install on Home Screen

## Tech Stack

- Next.js 14+ with App Router
- TypeScript
- Tailwind CSS
- shadcn/ui
- Supabase (Auth, Postgres, Realtime)
- next-pwa
- Zustand (state management)
- Recharts (charts)

## Getting Started

### 1. Clone and Install

```bash
git clone <repo-url>
cd clipstack
npm install
```

### 2. Set up Supabase

1. Create a new Supabase project
2. Run the migrations in `supabase/migrations/`
3. Copy your project URL and anon key

### 3. Environment Variables

```bash
cp .env.example .env.local
```

Fill in your Supabase credentials:
```
NEXT_PUBLIC_SUPABASE_URL=your-supabase-url
NEXT_PUBLIC_SUPABASE_ANON_KEY=your-supabase-anon-key
SUPABASE_SERVICE_ROLE_KEY=your-supabase-secret-key
```

### 4. Run Locally

```bash
npm run dev
```

### 5. Deploy Edge Functions

```bash
# Tax estimate function
supabase functions deploy tax-estimate

# Booth rent reminder function
supabase functions deploy booth-rent-reminder

# Daily tracking reminder function
supabase functions deploy daily-tracking-reminder
```

Deploy from the repo root so the CLI applies `supabase/config.toml` and bundles `supabase/functions/_shared/`.

The functions read their admin key from `SUPABASE_SECRET_KEYS`, which Supabase injects, and fall back to the legacy `SUPABASE_SERVICE_ROLE_KEY`. They run with `verify_jwt = false` and only accept a caller that sends one of those keys in the `apikey` header.

Run the function tests with `deno test supabase/functions/`.

Run the app and database tests with `npm test`. They apply every file in `supabase/migrations/` to an in-memory Postgres, so they need no Supabase project and no Docker.

### 6. Set up Cron Jobs

- `daily-tracking-reminder` is called every hour by the Vercel cron in `vercel.json`, through `/api/cron/daily-reminders`. The route sends the app's `SUPABASE_SERVICE_ROLE_KEY`, which can hold a secret key or the legacy `service_role` key. The app needs `CRON_SECRET` in its environment: Vercel sends it with the call, and the route refuses every call without it.
- `booth-rent-reminder` has a commented `pg_cron` example in section 8 of `supabase/migrations/20260226000000_complete_setup.sql`. With a secret key, send it in an `apikey` header read from Vault instead of the `Authorization` header shown there.

## Database Schema

### Tables

- `profiles` - User profiles with booth rent settings
- `bucket_configs` - Bucket configuration (Essentials, Taxes, Savings, Fun)
- `income_entries` - Income records
- `bucket_transactions` - Deposits, withdrawals, transfers
- `weekly_snapshots` - Historical weekly data
- `notifications` - User notifications

### Views

- `bucket_balances` - Real-time bucket balance calculations

### Functions

- `allocate_income_to_buckets()` - Auto-allocates income on insert
- `get_stability_score()` - Calculates user's stability score

## Architecture

```
┌─────────────────┐     ┌──────────────┐     ┌─────────────────┐
│   Next.js App   │────▶│  Supabase    │────▶│  Postgres DB    │
│   (PWA)         │     │  (Auth/API)  │     │  + Realtime     │
└─────────────────┘     └──────────────┘     └─────────────────┘
         │                                              │
         │              ┌──────────────┐                │
         └─────────────▶│ Edge Functions│◀───────────────┘
                        │ - tax-estimate│
                        │ - booth-rent  │
                        └──────────────┘
```

Send a bodyless POST to `/api/coach/generate`. The server builds the prompt from the signed-in account. The optional `X-Time-Zone` header sets the local Sunday and month for the recap. Free accounts get two insights per refresh and up to 20 refreshes per UTC day. The server records each Free attempt before counting. If simultaneous requests push the count above 20, all of them may be declined. Pro, trial and admin accounts get four insights per refresh with unlimited refreshes.

## Bucket System

Default allocation (customizable):
- **Essentials** (50%) - Booth rent, supplies, necessities
- **Taxes** (25%) - Quarterly tax payments
- **Savings** (15%) - Emergency fund, goals
- **Fun** (10%) - Personal spending

## Reviewing bank entries

In **Needs review**, choose **Ignore** to leave an entry out of your jars. Open **All** and choose **Undo** to review it again. A pending entry stays ignored when it posts for the same amount. If the amount changes, check it again.

When you link a bank again, the inbox asks about possible repeats before changing your jars, even if you kept the earlier connection. The inbox also asks when a familiar payment on another account posts a day earlier or later, or when its amount changes. You can still record separate purchases on neighbouring days. Shop names keep their punctuation. Choose **Ignore** for the same payment or **Record separately** for a different one. The earlier entry stays in your history either way.

## Offline use

The app shows when you lose your connection. You must be online to save income or expenses.
The entry forms do not queue offline changes. After reconnecting, check recent transactions
before retrying a save.

## License

MIT
// Deployment trigger Thu Feb 26 12:34:00 AM CST 2026
