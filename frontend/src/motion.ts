import { bearingDeg } from './trainMotion'

export interface LivePoint {
  lon: number
  lat: number
  heading: number
}

const KM_PER_DEG_LAT = 111.32

function kmBetween(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const dLat = (lat2 - lat1) * KM_PER_DEG_LAT
  const dLon = (lon2 - lon1) * KM_PER_DEG_LAT * Math.cos((((lat1 + lat2) / 2) * Math.PI) / 180)
  return Math.hypot(dLat, dLon)
}

function lerpAngle(from: number, to: number, t: number): number {
  const delta = ((to - from + 540) % 360) - 180
  return (from + delta * t + 360) % 360
}

interface Glide {
  fromLon: number
  fromLat: number
  fromHeading: number
  toLon: number
  toLat: number
  toHeading: number
  startMs: number
  durMs: number
  sampleMs: number
}

export interface GlideOptions {
  /** Beyond this gap between two fixes the object jumps instead of gliding */
  maxGapMs: number
  /** Implied speeds above this are treated as bad data and snapped */
  maxKmh: number
}

/**
 * Replays each object between its two latest real fixes over the time that
 * actually separated them, so displayed speed matches measured speed at the
 * cost of roughly one feed interval of delay.
 */
export class GlideTracker {
  private glides = new Map<string, Glide>()

  constructor(private readonly opts: GlideOptions) {}

  ingest(id: string, lon: number, lat: number, sampleMs: number, nowMs: number, heading?: number): void {
    const g = this.glides.get(id)
    if (!g) {
      this.glides.set(id, snapGlide(lon, lat, heading ?? 0, sampleMs, nowMs))
      return
    }
    if (sampleMs <= g.sampleMs) return

    const cur = this.at(id, nowMs)!
    const gapMs = sampleMs - g.sampleMs
    const km = kmBetween(cur.lon, cur.lat, lon, lat)
    const impliedKmh = km / (gapMs / 3_600_000)
    if (gapMs > this.opts.maxGapMs || impliedKmh > this.opts.maxKmh) {
      this.glides.set(id, snapGlide(lon, lat, heading ?? cur.heading, sampleMs, nowMs))
      return
    }

    const toHeading = heading ?? (km > 0.005 ? bearingDeg(cur.lon, cur.lat, lon, lat) : cur.heading)
    this.glides.set(id, {
      fromLon: cur.lon,
      fromLat: cur.lat,
      fromHeading: cur.heading,
      toLon: lon,
      toLat: lat,
      toHeading,
      startMs: nowMs,
      durMs: Math.min(this.opts.maxGapMs, sampleMs > nowMs ? sampleMs - nowMs : gapMs),
      sampleMs,
    })
  }

  at(id: string, nowMs: number): LivePoint | undefined {
    const g = this.glides.get(id)
    if (!g) return undefined
    const t = g.durMs > 0 ? Math.min(1, Math.max(0, (nowMs - g.startMs) / g.durMs)) : 1
    return {
      lon: g.fromLon + t * (g.toLon - g.fromLon),
      lat: g.fromLat + t * (g.toLat - g.fromLat),
      heading: lerpAngle(g.fromHeading, g.toHeading, t),
    }
  }

  retain(ids: Set<string>): void {
    for (const id of this.glides.keys()) if (!ids.has(id)) this.glides.delete(id)
  }

  clear(): void {
    this.glides.clear()
  }
}

function snapGlide(lon: number, lat: number, heading: number, sampleMs: number, nowMs: number): Glide {
  return {
    fromLon: lon,
    fromLat: lat,
    fromHeading: heading,
    toLon: lon,
    toLat: lat,
    toHeading: heading,
    startMs: nowMs,
    durMs: 0,
    sampleMs,
  }
}

export interface CoastFix {
  lon: number
  lat: number
  fixMs: number
  kmh?: number
  courseDeg?: number
  heading?: number
}

interface Coast extends CoastFix {
  offLon: number
  offLat: number
  blendStartMs: number
}

const COAST_MIN_KMH = 0.5 * 1.852
const COAST_MAX_MS = 5 * 60_000
const COAST_BLEND_MS = 2000
const COAST_SNAP_KM = 3

/**
 * Dead-reckons slow, straight-moving objects (ships) from their last fix and
 * blends towards each new fix instead of snapping.
 */
export class CoastTracker {
  private coasts = new Map<string, Coast>()

  ingest(id: string, fix: CoastFix, nowMs: number): void {
    const prev = this.coasts.get(id)
    if (prev && fix.fixMs <= prev.fixMs) return

    let offLon = 0
    let offLat = 0
    if (prev) {
      const shown = this.at(id, nowMs)!
      const predicted = project(fix, nowMs)
      if (kmBetween(shown.lon, shown.lat, predicted.lon, predicted.lat) < COAST_SNAP_KM) {
        offLon = shown.lon - predicted.lon
        offLat = shown.lat - predicted.lat
      }
    }
    this.coasts.set(id, { ...fix, offLon, offLat, blendStartMs: nowMs })
  }

  at(id: string, nowMs: number): LivePoint | undefined {
    const c = this.coasts.get(id)
    if (!c) return undefined
    const p = project(c, nowMs)
    const k = Math.max(0, 1 - (nowMs - c.blendStartMs) / COAST_BLEND_MS)
    return {
      lon: p.lon + c.offLon * k,
      lat: p.lat + c.offLat * k,
      heading: c.heading ?? c.courseDeg ?? 0,
    }
  }

  retain(ids: Set<string>): void {
    for (const id of this.coasts.keys()) if (!ids.has(id)) this.coasts.delete(id)
  }
}

function project(fix: CoastFix, nowMs: number): { lon: number; lat: number } {
  if (fix.kmh == null || fix.courseDeg == null || fix.kmh < COAST_MIN_KMH) {
    return { lon: fix.lon, lat: fix.lat }
  }
  const elapsedMs = Math.min(COAST_MAX_MS, Math.max(0, nowMs - fix.fixMs))
  const km = fix.kmh * (elapsedMs / 3_600_000)
  const rad = (fix.courseDeg * Math.PI) / 180
  const dLat = (km * Math.cos(rad)) / KM_PER_DEG_LAT
  const dLon = (km * Math.sin(rad)) / (KM_PER_DEG_LAT * Math.cos((fix.lat * Math.PI) / 180))
  return { lon: fix.lon + dLon, lat: fix.lat + dLat }
}

const METERS_PER_PIXEL_Z0 = 40_075_016.686 / 512
const MIN_FRAME_MS = 1000 / 30
const MAX_FRAME_MS = 1000
const PIXEL_STEP = 0.2

/** How often a layer needs redrawing so its objects move ~PIXEL_STEP px per frame. */
export function frameIntervalMs(typicalMps: number, zoom: number, lat: number): number {
  const metersPerPixel = (METERS_PER_PIXEL_Z0 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom
  const ms = ((PIXEL_STEP * metersPerPixel) / typicalMps) * 1000
  return Math.min(MAX_FRAME_MS, Math.max(MIN_FRAME_MS, ms))
}
