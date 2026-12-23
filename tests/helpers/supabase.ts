import type { PGlite } from '@electric-sql/pglite'
import { queryAs, type Caller } from './db'

type Row = Record<string, unknown>
type Result = { count?: number; data: unknown; error: { message: string; code?: string } | null }

const quote = (name: string) => `"${name.trim()}"`

/** The part of the supabase-js query builder that the API routes use, run against a test database. */
class Query implements PromiseLike<Result> {
  private action: 'select' | 'insert' | 'update' | 'delete' = 'select'
  private countOnly = false
  private ordering = ''
  private columns: string | null = null
  private rows: Row[] = []
  private conflict: string | null = null
  private filters: { sql: (index: number) => string; value: unknown }[] = []
  private maxRows: number | null = null
  private cardinality: 'many' | 'single' | 'maybeSingle' = 'many'

  constructor(private db: PGlite, private caller: Caller, private table: string) {}

  select(columns = '*', options?: { count: 'exact'; head: true }) {
    this.columns = columns
    this.countOnly = !!options?.head
    return this
  }
  insert(rows: Row | Row[]) { this.action = 'insert'; this.rows = [rows].flat(); return this }
  upsert(rows: Row | Row[], options: { onConflict: string }) { this.conflict = options.onConflict; return this.insert(rows) }
  update(values: Row) { this.action = 'update'; this.rows = [values]; return this }
  delete() { this.action = 'delete'; return this }
  eq(column: string, value: unknown) { this.filters.push({ sql: (i) => `${quote(column)} = $${i}`, value }); return this }
  neq(column: string, value: unknown) { this.filters.push({ sql: (i) => `${quote(column)} <> $${i}`, value }); return this }
  gte(column: string, value: unknown) { this.filters.push({ sql: (i) => `${quote(column)} >= $${i}`, value }); return this }
  in(column: string, values: unknown[]) { this.filters.push({ sql: (i) => `${quote(column)}::text = ANY($${i}::text[])`, value: values }); return this }
  limit(count: number) { this.maxRows = count; return this }
  single<T = unknown>() { this.cardinality = 'single'; return this as unknown as PromiseLike<{ data: T | null; error: Result['error'] }> }
  maybeSingle<T = unknown>() { this.cardinality = 'maybeSingle'; return this as unknown as PromiseLike<{ data: T | null; error: Result['error'] }> }

  lt(column: string, value: unknown) { this.filters.push({ sql: (i) => `${quote(column)} < $${i}`, value }); return this }
  order(column: string, { ascending = true } = {}) { this.ordering = ` ORDER BY ${quote(column)} ${ascending ? 'ASC' : 'DESC'}`; return this }

  then<A = Result, B = never>(resolve?: ((value: Result) => A | PromiseLike<A>) | null, reject?: ((reason: unknown) => B | PromiseLike<B>) | null) {
    return this.run().then(resolve, reject)
  }

  private async run(): Promise<Result> {
    const params: unknown[] = []
    const bind = (value: unknown) => `$${params.push(value)}`
    const table = quote(this.table)
    const where = () => this.filters.length
      ? ` WHERE ${this.filters.map((filter) => { params.push(filter.value); return filter.sql(params.length) }).join(' AND ')}`
      : ''
    const columns = this.columns === null || this.columns === '*' ? '*' : this.columns.split(',').map(quote).join(', ')

    let sql: string
    if (this.action === 'select') {
      sql = `SELECT ${columns} FROM ${table}${where()}${this.maxRows === null ? '' : ` LIMIT ${this.maxRows}`}`
    } else if (this.action === 'delete') {
      sql = `DELETE FROM ${table}${where()}`
    } else if (this.action === 'update') {
      sql = `UPDATE ${table} SET ${Object.entries(this.rows[0]).map(([key, value]) => `${quote(key)} = ${bind(value)}`).join(', ')}${where()}`
    } else {
      const keys = Object.keys(this.rows[0])
      sql = `INSERT INTO ${table} (${keys.map(quote).join(', ')}) VALUES ${this.rows.map((row) => `(${keys.map((key) => bind(row[key])).join(', ')})`).join(', ')}`
      if (this.conflict) {
        sql += ` ON CONFLICT (${quote(this.conflict)}) DO UPDATE SET ${keys.map((key) => `${quote(key)} = EXCLUDED.${quote(key)}`).join(', ')}`
      }
    }
    if (this.ordering) sql += this.ordering
    if (this.action !== 'select' && this.columns !== null) sql += ` RETURNING ${columns}`

    try {
      const rows = await queryAs<Row>(this.db, this.caller, sql, params)
      if (this.countOnly) return { count: rows.length, data: null, error: null }
      if (this.cardinality === 'many') return { data: this.columns === null ? null : rows, error: null }
      if (rows.length > 1 || (rows.length === 0 && this.cardinality === 'single')) {
        return { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } }
      }
      return { data: rows[0] ?? null, error: null }
    } catch (error) {
      return { data: null, error: { message: (error as Error).message, code: (error as { code?: string }).code } }
    }
  }
}

/** A supabase-js stand-in. Like the real client, it reports a failure in `error` and never throws. */
export function fakeSupabase(db: PGlite, caller: Caller) {
  return {
    auth: {
      getUser: async () => ({
        data: { user: caller.role === 'authenticated' ? { id: caller.userId, email: 'ann@example.test' } : null },
        error: null,
      }),
    },
    from: (table: string) => new Query(db, caller, table),
    rpc: async (name: string, args: Row): Promise<Result> => {
      const keys = Object.keys(args)
      const list = keys.map((key, index) => `${quote(key)} => $${index + 1}`).join(', ')
      try {
        const rows = await queryAs<{ result: unknown }>(db, caller, `SELECT ${quote(name)}(${list}) AS result`, Object.values(args))
        return { data: rows[0]?.result ?? null, error: null }
      } catch (error) {
        return { data: null, error: { message: (error as Error).message } }
      }
    },
  }
}
