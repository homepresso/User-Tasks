/**
 * The workspace's uploaded app icons (SVG, PNG or WebP) and app header
 * images. Icons are a small library reused across apps
 * (tenants.settings.apps.icons — no migration). Uploading needs edit access
 * to an app (its editors, or apps.manage); anyone who can open apps lists
 * them (they are drawn on app cards, menus and buttons). Files are checked
 * and cleaned (lib/apps/media.ts: type by content, size, square icons, SVG
 * sanitised, raster metadata stripped), stored through the storage provider
 * and served by /files (nosniff, sandboxing CSP) from the public task-files
 * bucket under unguessable names, so every viewer of the app — read-only
 * audience members, embeds and public sign-in pages — can load them:
 *
 *  - icons          task-files/app-icons/<tenant>/<uuid>.<svg|png|webp>
 *  - header images  task-files/app-banners/<tenant>/<uuid>.<png|jpg|webp|svg>
 *
 * Audited.
 */

import { MAX_LIBRARY_ICONS, customIconToken } from '@/lib/apps/icon-svg'
import { validateAppMedia, type AppMediaFormat } from '@/lib/apps/media'
import { getStorageProvider } from '@/lib/providers/storage'
import { fileRefFields } from '@/lib/storage/persist'
import { hasPerm, ServiceError, type ServiceContext } from './context'
import { audit, dbError, serviceRoleClient } from './_shared'
import { getAppAccess } from './apps'

/* eslint-disable @typescript-eslint/no-explicit-any -- tenants JSON */

export interface AppIcon {
  id: string; token: string; name: string; url: string
  /** Drawn in the theme / app colour (a CSS mask): single-colour SVGs only. */
  tint: boolean
  /** svg (default when absent: icons uploaded before PNG / WebP support), png or webp. */
  format?: 'svg' | 'png' | 'webp'
  /** Fills the whole app tile (a logo) instead of sitting on the app colour. Default: true for PNG / WebP. */
  fill?: boolean
  created_at: string
}

async function loadLibrary(ctx: ServiceContext) {
  const db = await serviceRoleClient(ctx)
  const { data, error } = await (db as any).from('tenants').select('id, settings').eq('id', ctx.tenantId).maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound('Workspace not found')
  const settings = (data.settings && typeof data.settings === 'object' ? data.settings : {}) as Record<string, any>
  const apps = (settings.apps && typeof settings.apps === 'object' ? settings.apps : {}) as Record<string, any>
  const icons = (Array.isArray(apps.icons) ? apps.icons : []) as AppIcon[]
  return { db, settings, apps, icons }
}

export async function listAppIcons(ctx: ServiceContext): Promise<AppIcon[]> {
  if (!hasPerm(ctx, 'apps.view') && !hasPerm(ctx, 'apps.manage')) return []
  return (await loadLibrary(ctx)).icons
}

export async function uploadAppIcon(ctx: ServiceContext, input: { app: string; name: string; type: string; bytes: Uint8Array; tint?: boolean; fill?: boolean }): Promise<AppIcon> {
  if ((await getAppAccess(ctx, input.app)) !== 'edit') throw ServiceError.forbidden('Only an app’s editors can upload icons')
  const checked = validateAppMedia('icon', { type: input.type, bytes: input.bytes })
  if (!checked.ok) throw new ServiceError('validation_error', checked.error, { status: checked.status ?? 400 })
  const lib = await loadLibrary(ctx)
  if (lib.icons.length >= MAX_LIBRARY_ICONS) throw ServiceError.validation(`The icon library is full (${MAX_LIBRARY_ICONS} icons)`)
  const id = crypto.randomUUID()
  const format = checked.format as 'svg' | 'png' | 'webp'
  const path = `app-icons/${ctx.tenantId}/${id}.${checked.ext}`
  const url = await put(path, checked.bytes, checked.contentType)
  const raster = format !== 'svg'
  const icon: AppIcon = {
    id, token: customIconToken(id), name: String(input.name || 'Icon').replace(/\.(svg|png|webp)$/i, '').slice(0, 60), url,
    // A raster image can't take the theme colour (a mask would draw a silhouette).
    tint: raster ? false : !!input.tint,
    ...(raster ? { format } : {}),
    ...(input.fill ?? raster ? { fill: true } : {}),
    created_at: new Date().toISOString(),
  }
  const { error } = await (lib.db as any).from('tenants').update({ settings: { ...lib.settings, apps: { ...lib.apps, icons: [...lib.icons, icon] } } }).eq('id', ctx.tenantId)
  if (error) throw dbError(error)
  await audit(ctx, { objectType: 'workspace', objectId: ctx.tenantId, action: 'update', summary: `Uploaded app icon "${icon.name}"`, metadata: { icon_id: id, format } })
  return icon
}

/** Store bytes in task-files; the value to persist (a storage:// reference under non-Supabase providers, else the public URL). */
async function put(path: string, bytes: Uint8Array, contentType: string): Promise<string> {
  const storage = await getStorageProvider()
  try {
    await storage.put('task-files', path, bytes, { contentType })
  } catch (error) {
    throw dbError(error as { message?: string }, 'Upload failed')
  }
  return fileRefFields('task-files', path, storage.id).ref ?? storage.publicUrl('task-files', path)
}

export interface AppBannerImage { url: string; format: AppMediaFormat; width: number | null; height: number | null; name: string }

/**
 * An app header (banner) image: PNG, JPEG, WebP (≤ 2 MB) or SVG (≤ 512 KB,
 * sanitised). Edit access to the app. Returns the URL to put in the app's
 * nav.banner_url (app.brand.banner_url in a spec); the app itself is not
 * changed. Audited on the app.
 */
export async function uploadAppBanner(ctx: ServiceContext, input: { app: string; name: string; type: string; bytes: Uint8Array }): Promise<AppBannerImage> {
  if ((await getAppAccess(ctx, input.app)) !== 'edit') throw ServiceError.forbidden('Only an app’s editors can upload header images')
  const checked = validateAppMedia('banner', { type: input.type, bytes: input.bytes })
  if (!checked.ok) throw new ServiceError('validation_error', checked.error, { status: checked.status ?? 400 })
  const id = crypto.randomUUID()
  const url = await put(`app-banners/${ctx.tenantId}/${id}.${checked.ext}`, checked.bytes, checked.contentType)
  const name = String(input.name || 'Header image').slice(0, 120)
  await audit(ctx, { objectType: 'workspace', objectId: ctx.tenantId, action: 'update', summary: `Uploaded an app header image "${name}"`, metadata: { app: input.app, file: id, format: checked.format } })
  return { url, format: checked.format, width: checked.width, height: checked.height, name }
}
