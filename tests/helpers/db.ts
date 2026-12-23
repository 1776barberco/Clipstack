import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PGlite, types } from '@electric-sql/pglite'
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto'

const MIGRATIONS = join(process.cwd(), 'supabase/migrations')

// What a hosted Supabase project provides before the migrations run.
const SUPABASE_STUB = `
  CREATE ROLE anon NOLOGIN;
  CREATE ROLE authenticated NOLOGIN;
  CREATE ROLE service_role NOLOGIN BYPASSRLS;
  CREATE SCHEMA auth;
  CREATE TABLE auth.users (id uuid PRIMARY KEY, email text);
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
    $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS
    $$ SELECT nullif(current_setting('request.jwt.claim.role', true), '') $$;
  GRANT USAGE ON SCHEMA auth, public TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
  CREATE PUBLICATION supabase_realtime;
`

export type Caller = { role: 'authenticated'; userId: string } | { role: 'anon' } | { role: 'service_role' }

export const ANN = 'aaaaaaaa-0000-4000-8000-000000000001'
export const BOB = 'bbbbbbbb-0000-4000-8000-000000000002'

/** An in-memory Postgres with every migration in supabase/migrations applied, and two users. */
export async function createDatabase() {
  const db = await PGlite.create({
    extensions: { pgcrypto },
    parsers: { [types.NUMERIC]: Number, [types.DATE]: (value: string) => value },
  })
  await db.exec(SUPABASE_STUB)
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'))
  }
  for (const [id, name] of [[ANN, 'Ann'], [BOB, 'Bob']]) {
    await db.query('INSERT INTO auth.users VALUES ($1, $2)', [id, `${name.toLowerCase()}@example.test`])
    await db.query('INSERT INTO profiles (id, email, full_name) VALUES ($1, $2, $3)', [id, `${name.toLowerCase()}@example.test`, name])
  }
  return db
}

/** Runs one statement the way PostgREST does: as the caller's role, with the caller's id in the JWT claims. */
export async function queryAs<T>(db: PGlite, caller: Caller, sql: string, params: unknown[] = []) {
  return db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', $2, true)`, [
      caller.role === 'authenticated' ? caller.userId : '',
      caller.role,
    ])
    await tx.exec(`SET LOCAL ROLE ${caller.role}`)
    return (await tx.query<T>(sql, params)).rows
  })
}

export async function addJar(db: PGlite, userId: string, name: string, percentage: number, priority = 0) {
  const { rows } = await db.query<{ id: string }>(
    'INSERT INTO bucket_configs (user_id, name, percentage, priority) VALUES ($1, $2, $3, $4) RETURNING id',
    [userId, name, percentage, priority]
  )
  return rows[0].id
}

export async function jarBalances(db: PGlite, userId: string) {
  const { rows } = await db.query<{ bucket_name: string; current_balance: number }>(
    'SELECT bucket_name, current_balance FROM bucket_balances WHERE user_id = $1',
    [userId]
  )
  return Object.fromEntries(rows.map((row) => [row.bucket_name, row.current_balance]))
}
