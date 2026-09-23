import type { SupabaseClient } from '@supabase/supabase-js'

// In-memory stand-in for the PostgREST builder, covering the subset the
// mutation helpers use: select/insert/update/upsert/delete with eq, is, in,
// order, limit, and the maybeSingle/single/await terminators. Rows are plain
// objects; `id` is auto-filled on insert when absent.
//
// It exists so tenant scoping (`.eq('user_id', …)`) and write shapes can be
// asserted without a database — the MCP server runs on a service-role client,
// so a missing user filter is a cross-tenant leak, not a failed query.

export type FakeRow = Record<string, unknown>

let idCounter = 0
function nextId(): string {
  idCounter += 1
  return `fake-id-${idCounter}`
}

export interface FakeDb {
  client: SupabaseClient
  tables: Record<string, FakeRow[]>
  rows: (table: string) => FakeRow[]
}

export function createFakeSupabase(seed: Record<string, FakeRow[]> = {}): FakeDb {
  const tables: Record<string, FakeRow[]> = Object.fromEntries(
    Object.entries(seed).map(([name, rows]) => [name, rows.map((r) => ({ ...r }))]),
  )
  const table = (name: string): FakeRow[] => (tables[name] ??= [])

  function builder(name: string) {
    const filters: Array<(row: FakeRow) => boolean> = []
    let mode: 'select' | 'insert' | 'update' | 'delete' = 'select'
    let patch: FakeRow = {}
    let inserted: FakeRow[] = []
    // Chained .order() calls sort by each key in turn, like PostgREST.
    const sorts: Array<{ column: string; ascending: boolean }> = []
    let max: number | null = null
    const matches = (row: FakeRow) => filters.every((f) => f(row))

    function result(): { data: FakeRow[]; error: null } {
      if (mode === 'insert') return { data: inserted, error: null }
      const rows = table(name)
      if (mode === 'update') {
        const touched: FakeRow[] = []
        rows.forEach((row, i) => {
          if (!matches(row)) return
          rows[i] = { ...row, ...patch }
          touched.push(rows[i])
        })
        return { data: touched, error: null }
      }
      if (mode === 'delete') {
        const removed = rows.filter(matches)
        tables[name] = rows.filter((row) => !matches(row))
        return { data: removed, error: null }
      }
      let data = rows.filter(matches)
      if (sorts.length > 0) {
        data = [...data].sort((a, b) => {
          for (const { column, ascending } of sorts) {
            const av = a[column] as string | number
            const bv = b[column] as string | number
            if (av !== bv) return (av > bv ? 1 : -1) * (ascending ? 1 : -1)
          }
          return 0
        })
      }
      if (max !== null) data = data.slice(0, max)
      return { data, error: null }
    }

    const api = {
      select() {
        return api
      },
      insert(rows: FakeRow | FakeRow[]) {
        mode = 'insert'
        inserted = (Array.isArray(rows) ? rows : [rows]).map((row) => ({ id: row.id ?? nextId(), ...row }))
        table(name).push(...inserted)
        return api
      },
      upsert(rows: FakeRow | FakeRow[], opts?: { onConflict?: string }) {
        mode = 'insert'
        const key = opts?.onConflict?.split(',')[0]
        inserted = []
        for (const row of Array.isArray(rows) ? rows : [rows]) {
          const existing = key ? table(name).find((r) => r[key] === row[key]) : undefined
          if (existing) {
            Object.assign(existing, row)
            inserted.push(existing)
          } else {
            const created = { id: row.id ?? nextId(), ...row }
            table(name).push(created)
            inserted.push(created)
          }
        }
        return api
      },
      update(next: FakeRow) {
        mode = 'update'
        patch = next
        return api
      },
      delete() {
        mode = 'delete'
        return api
      },
      eq(column: string, value: unknown) {
        filters.push((row) => row[column] === value)
        return api
      },
      neq(column: string, value: unknown) {
        filters.push((row) => row[column] !== value)
        return api
      },
      is(column: string, value: unknown) {
        filters.push((row) => (row[column] ?? null) === value)
        return api
      },
      in(column: string, values: unknown[]) {
        filters.push((row) => values.includes(row[column]))
        return api
      },
      order(column: string, opts?: { ascending?: boolean }) {
        sorts.push({ column, ascending: opts?.ascending ?? true })
        return api
      },
      limit(n: number) {
        max = n
        return api
      },
      async maybeSingle() {
        const { data } = result()
        return { data: data[0] ?? null, error: null }
      },
      async single() {
        const { data } = result()
        if (!data[0]) return { data: null, error: { message: 'no rows returned' } }
        return { data: data[0], error: null }
      },
      then(resolve: (value: unknown) => unknown, reject?: (e: unknown) => unknown) {
        return Promise.resolve(result()).then(resolve, reject)
      },
    }
    return api
  }

  return {
    client: { from: (name: string) => builder(name) } as unknown as SupabaseClient,
    tables,
    rows: table,
  }
}
