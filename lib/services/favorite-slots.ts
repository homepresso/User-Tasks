/**
 * The combined order of a person's favourites (side menu Favourites): the
 * rows of app_favorites and report_favorites share one position space per
 * person per workspace. Shared by lib/services/app-favorites.ts,
 * report-favorites.ts and favorites.ts. Service-role client with explicit
 * tenant + user filters, as the callers use.
 */

import { ServiceError, type AnySupabaseClient, type ServiceContext } from './context'
import { dbError } from './_shared'
import { nextSlotPosition, type FavoriteKind, type FavoriteSlot } from '@/lib/favorites/menu'

/* eslint-disable @typescript-eslint/no-explicit-any -- favourite tables are not in database.types */

export const FAVORITE_TABLES: Record<FavoriteKind, { table: string; column: string; migration: string }> = {
  app: { table: 'app_favorites', column: 'app_id', migration: '20270209120000_app_favorites.sql' },
  report: { table: 'report_favorites', column: 'report_id', migration: '20270212100000_report_favorites.sql' },
}

export function isMissingTable(error: unknown, table: string): boolean {
  const e = error as { code?: string; message?: string } | null
  const code = String(e?.code ?? '')
  const message = String(e?.message ?? '')
  return code === '42P01' || code === 'PGRST205' || (message.includes(table) && /(does not exist|not find|schema cache)/i.test(message))
}

export function favoritesPending(kind: FavoriteKind): ServiceError {
  const label = kind === 'app' ? 'Favourite apps' : 'Favourite reports'
  return new ServiceError('internal', `${label} need migration ${FAVORITE_TABLES[kind].migration} (apply it first)`, { status: 503 })
}

/** One kind's stored rows (null: its table is missing). */
export async function storedKindSlots(db: AnySupabaseClient, ctx: ServiceContext, me: string, kind: FavoriteKind): Promise<FavoriteSlot[] | null> {
  const { table, column } = FAVORITE_TABLES[kind]
  const { data, error } = await (db as any).from(table).select(`${column}, position, created_at`).eq('tenant_id', ctx.tenantId).eq('user_id', me).limit(500)
  if (error) {
    if (isMissingTable(error, table)) return null
    throw dbError(error)
  }
  return ((data ?? []) as any[]).map((r) => ({ kind, id: String(r[column]), position: Number(r.position) || 0, created_at: r.created_at ?? null }))
}

/** Both kinds' stored rows; a missing table counts as no rows of that kind (and is reported). */
export async function storedSlots(db: AnySupabaseClient, ctx: ServiceContext, me: string): Promise<{ slots: FavoriteSlot[]; missing: FavoriteKind[] }> {
  const [apps, reports] = await Promise.all([storedKindSlots(db, ctx, me, 'app'), storedKindSlots(db, ctx, me, 'report')])
  const missing: FavoriteKind[] = []
  if (apps === null) missing.push('app')
  if (reports === null) missing.push('report')
  return { slots: [...(apps ?? []), ...(reports ?? [])], missing }
}

/** Store `order` as positions 0…n-1 (only the rows whose position changes are written). */
export async function writeSlotOrder(db: AnySupabaseClient, ctx: ServiceContext, me: string, order: readonly FavoriteSlot[]): Promise<void> {
  const changed = order.map((slot, position) => ({ slot, position })).filter(({ slot, position }) => slot.position !== position)
  const results = await Promise.all(changed.map(({ slot, position }) => {
    const { table, column } = FAVORITE_TABLES[slot.kind]
    return (db as any).from(table).update({ position }).eq('tenant_id', ctx.tenantId).eq('user_id', me).eq(column, slot.id)
  }))
  const failedAt = results.findIndex((r: any) => r?.error)
  if (failedAt >= 0) {
    const { slot } = changed[failedAt]
    const error = (results[failedAt] as any).error
    throw isMissingTable(error, FAVORITE_TABLES[slot.kind].table) ? favoritesPending(slot.kind) : dbError(error)
  }
}

/** The position for a new favourite of either kind: after the last one (renumbering both tables first when the cap is reached). */
export async function claimNextPosition(db: AnySupabaseClient, ctx: ServiceContext, me: string, slots: readonly FavoriteSlot[], sorted: readonly FavoriteSlot[]): Promise<number> {
  const next = nextSlotPosition(slots)
  if (next !== null) return next
  await writeSlotOrder(db, ctx, me, sorted)
  return sorted.length
}
