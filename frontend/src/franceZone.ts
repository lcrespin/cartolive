import booleanPointInPolygon from '@turf/boolean-point-in-polygon'
import { point } from '@turf/helpers'

type ZoneGeometry =
  | { type: 'Polygon'; coordinates: number[][][] }
  | { type: 'MultiPolygon'; coordinates: number[][][][] }

interface ZoneFeature {
  type: 'Feature'
  properties: Record<string, unknown>
  geometry: ZoneGeometry
}

interface ZonePart {
  feature: ZoneFeature
  minLon: number
  minLat: number
  maxLon: number
  maxLat: number
}

let parts: ZonePart[] = []
let bounds = { minLon: -180, minLat: -90, maxLon: 180, maxLat: 90 }
let ready = false

function walkBbox(coords: unknown, acc: number[][]): void {
  if (!Array.isArray(coords)) return
  if (coords.length >= 2 && typeof coords[0] === 'number' && typeof coords[1] === 'number') {
    acc.push(coords as number[])
    return
  }
  for (const c of coords) walkBbox(c, acc)
}

function bboxOfFeature(f: ZoneFeature): { minLon: number; minLat: number; maxLon: number; maxLat: number } {
  const pts: number[][] = []
  walkBbox(f.geometry.coordinates, pts)
  let minLon = Infinity
  let minLat = Infinity
  let maxLon = -Infinity
  let maxLat = -Infinity
  for (const [lon, lat] of pts) {
    if (lon < minLon) minLon = lon
    if (lat < minLat) minLat = lat
    if (lon > maxLon) maxLon = lon
    if (lat > maxLat) maxLat = lat
  }
  return { minLon, minLat, maxLon, maxLat }
}

export async function initFranceZone(): Promise<void> {
  const res = await fetch('/api/geo/france-zone')
  if (!res.ok) throw new Error(`France zone ${res.status}`)
  const collection = (await res.json()) as { features: ZoneFeature[] }
  parts = []
  let minLon = Infinity
  let minLat = Infinity
  let maxLon = -Infinity
  let maxLat = -Infinity
  for (const f of collection.features) {
    if (f.geometry.type !== 'Polygon' && f.geometry.type !== 'MultiPolygon') continue
    const bb = bboxOfFeature(f)
    parts.push({ feature: f, ...bb })
    minLon = Math.min(minLon, bb.minLon)
    minLat = Math.min(minLat, bb.minLat)
    maxLon = Math.max(maxLon, bb.maxLon)
    maxLat = Math.max(maxLat, bb.maxLat)
  }
  bounds = { minLon, minLat, maxLon, maxLat }
  ready = true
}

export function franceZoneReady(): boolean {
  return ready
}

/** Cheap bbox test around the zone, padded by marginDeg on every side. */
export function nearFranceZone(lon: number, lat: number, marginDeg: number): boolean {
  if (!ready) return false
  return (
    lon >= bounds.minLon - marginDeg &&
    lon <= bounds.maxLon + marginDeg &&
    lat >= bounds.minLat - marginDeg &&
    lat <= bounds.maxLat + marginDeg
  )
}

/** Share of the metropolitan-France bbox currently on screen, 0–1. */
export function franceZoneShareInView(
  minLon: number,
  minLat: number,
  maxLon: number,
  maxLat: number,
): number {
  if (!ready) return 0
  const west = Math.max(bounds.minLon, minLon)
  const east = Math.min(bounds.maxLon, maxLon)
  const south = Math.max(bounds.minLat, minLat)
  const north = Math.min(bounds.maxLat, maxLat)
  if (east <= west || north <= south) return 0
  const viewMid = ((south + north) / 2) * Math.PI / 180
  const franceMid = ((bounds.minLat + bounds.maxLat) / 2) * Math.PI / 180
  const viewArea = (east - west) * Math.cos(viewMid) * (north - south)
  const franceArea =
    (bounds.maxLon - bounds.minLon) * Math.cos(franceMid) * (bounds.maxLat - bounds.minLat)
  if (franceArea <= 0) return 0
  return Math.min(1, viewArea / franceArea)
}

export function inFranceZone(lon: number, lat: number): boolean {
  if (!ready || parts.length === 0) return false
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return false
  if (lon < bounds.minLon || lon > bounds.maxLon || lat < bounds.minLat || lat > bounds.maxLat) return false
  const pt = point([lon, lat])
  for (const part of parts) {
    if (lon < part.minLon || lon > part.maxLon || lat < part.minLat || lat > part.maxLat) continue
    if (booleanPointInPolygon(pt, part.feature as Parameters<typeof booleanPointInPolygon>[1])) return true
  }
  return false
}
