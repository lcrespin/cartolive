import './style.css'
import maplibregl from 'maplibre-gl'
import 'maplibre-gl/dist/maplibre-gl.css'
import { connectVehiclesWs, fetchCo2Factors, fetchRoadTraffic, fetchTleGroup } from './api'
import { applyVehicleColorTokens } from './colors'
import {
  co2PerHourKg,
  co2TripPerPassengerKg,
  co2ViewportIntensity,
  ROAD_G_PER_VEH_KM,
  roadSectionCo2KgPerHour,
  roadUnmeasuredCo2KgPerHour,
} from './co2'
import { franceZoneShareInView, initFranceZone, inFranceZone, nearFranceZone } from './franceZone'
import { buildSatrecs, propagateAllAsync, selectSatrecsAsync, type CachedSatrec } from './satellites'
import { registerVehicleIcons, SATELLITE_ICON_IMAGE, VEHICLE_ICON_IMAGE } from './vehicleIcons'
import { trainDisplayState, trainInFrance, trainPopupSpeedKmh } from './trainMotion'
import { CoastTracker, frameIntervalMs, GlideTracker, type LivePoint } from './motion'
import {
  ALL_TYPES,
  LAYER_COLORS,
  LAYER_STACK_ORDER,
  SATELLITE_COLOR,
  SAT_GROUP_LABEL,
  SATELLITE_GROUPS,
  TYPE_LABEL,
  type Co2Factors,
  type RoadStatus,
  type Satellite,
  type SatelliteGroup,
  type Vehicle,
  type VehicleType,
} from './types'

applyVehicleColorTokens()

const app = document.querySelector<HTMLDivElement>('#app')!
app.innerHTML = `
  <div id="map"></div>
  <div class="header">
    <div class="brand">
      <div class="brand-mark">breathe<span>.</span>live</div>
      <div class="brand-tag">live traffic &amp; carbon footprint</div>
    </div>
    <div class="co2-stack">
      <div class="co2-panel" id="co2-panel">
        <div class="co2-label">Cumulative emissions — objects in view</div>
        <div class="co2-value"><span id="co2-total" class="co2-number">0</span><span class="unit">t CO₂e / h</span></div>
        <button type="button" class="co2-toggle" data-breakdown="co2-view-breakdown" aria-expanded="true">Breakdown</button>
        <ul class="co2-breakdown" id="co2-view-breakdown"></ul>
      </div>
      <div class="co2-panel co2-panel--france" id="co2-france-panel">
        <div class="co2-label">Emitted in metropolitan France since you opened the map</div>
        <div class="co2-value"><span id="co2-since" class="co2-number">0 kg</span><span class="unit">CO₂e</span></div>
        <button type="button" class="co2-toggle" data-breakdown="co2-france-breakdown" aria-expanded="true">Breakdown</button>
        <ul class="co2-breakdown" id="co2-france-breakdown"></ul>
      </div>
    </div>
  </div>
  <div class="layers" id="layers">
    ${ALL_TYPES.map(
      (t) => `
      <div class="layer-btn active" data-layer="${t}">
        <span class="layer-dot" style="background: ${LAYER_COLORS[t]}"></span>
        ${layerTitle(t)}
        <span class="layer-count" id="count-${t}">0</span>
      </div>`,
    ).join('')}
    <div class="layer-btn active" data-layer="satellite" id="sat-layer-btn">
      <span class="layer-dot" style="background: ${SATELLITE_COLOR}"></span>
      Satellites
      <span class="layer-count" id="count-satellite">0</span>
    </div>
    <div class="sat-filters open" id="sat-filters">
      ${SATELLITE_GROUPS.map(
        (g) => `
        <span class="sat-chip active" data-sat-group="${g}">${SAT_GROUP_LABEL[g]}</span>`,
      ).join('')}
    </div>
    <div class="layer-btn active" data-layer="road" id="road-layer-btn">
      <span class="layer-dot" style="background: var(--road)"></span>
      Road traffic
      <span class="layer-count" id="count-road">0</span>
    </div>
  </div>
  <div class="live-pill">
    <span class="live-dot off" id="live-dot"></span>
    <span id="obj-count">connecting…</span>
  </div>
  <div class="map-footer">
    <div class="zoom-panel">
      <button type="button" class="zoom-btn" id="zoom-in" aria-label="Zoom in">+</button>
      <button type="button" class="zoom-btn" id="zoom-out" aria-label="Zoom out">−</button>
    </div>
    <div class="source-note" id="source-note"></div>
  </div>
`

const MAP_ATTRIBUTION =
  '<a href="https://openfreemap.org" target="_blank" rel="noopener noreferrer">OpenFreeMap</a> ' +
  '<a href="https://www.openmaptiles.org/" target="_blank" rel="noopener noreferrer">© OpenMapTiles</a> ' +
  'Data from <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a>'

function layerTitle(t: VehicleType): string {
  switch (t) {
    case 'plane':
      return 'Planes'
    case 'train':
      return 'Trains'
    case 'boat':
      return 'Boats'
    case 'bus':
      return 'Buses'
    case 'metro':
      return 'Metro'
  }
}

const STACK_SORT_BASE: Record<VehicleType, number> = {
  boat: 100,
  metro: 200,
  bus: 400,
  train: 410,
  plane: 500,
}

function vehicleSortKey(v: Vehicle): number {
  if (v.type === 'plane' && v.altitudeM != null) return STACK_SORT_BASE.plane + v.altitudeM
  return STACK_SORT_BASE[v.type]
}

function usesDenseDotLayer(type: VehicleType): boolean {
  return type === 'bus' || type === 'metro'
}

const map = new maplibregl.Map({
  container: 'map',
  style: 'https://tiles.openfreemap.org/styles/dark',
  center: [2.5, 46.8],
  zoom: 5.4,
  attributionControl: false,
  // Moving symbols are re-matched by position; fast ones fail and would restart the fade every frame
  fadeDuration: 0,
})

let satellites: Satellite[] = []
let satrecs: CachedSatrec[] = []
let factors: Co2Factors = {
  plane: 224.2,
  train: 2.3,
  boat: 18.7,
  bus: 113.5,
  source: 'Snapshot loading…',
  updatedAt: new Date().toISOString(),
}
const activeLayers = new Set<VehicleType>(ALL_TYPES)
let satellitesOn = true
const satGroups = new Set<SatelliteGroup>(SATELLITE_GROUPS)
let roadOn = true
let roadSegmentCount = 0
let roadSections: Array<{ lon: number; lat: number; kgPerHour: number }> = []
let popup: maplibregl.Popup | null = null
let layersReady = false
let factorSource = 'Base Empreinte® ADEME via Impact CO2'
let statsRaf = 0
let statsDebounceTimer: ReturnType<typeof setTimeout> | undefined
let satTickTimer: ReturnType<typeof setInterval> | undefined
let satTickGen = 0
let satCandidates: CachedSatrec[] = []
let satSweepAt = 0
let satSweepRunning = false
const SAT_TICK_MS = 1000
const SAT_LEAD_MS = 2 * SAT_TICK_MS
const SAT_SWEEP_MS = 30_000
/** LEO ground tracks cover < 0.1°/s, so 6° outlasts a sweep interval with room to spare. */
const SAT_SWEEP_MARGIN_DEG = 6
let vehicleRefreshRaf = 0
let viewportRefreshTimer: ReturnType<typeof setTimeout> | undefined
let motionRaf = 0
const lastLayerFrameMs = new Map<VehicleType | 'satellite', number>()

const emptyByType = (): Record<VehicleType, Vehicle[]> => ({ plane: [], train: [], boat: [], bus: [], metro: [] })
let vehiclesByType = emptyByType()
let vehicleIndex = new Map<string, Vehicle>()

/** Typical cruising speed (m/s) used to throttle redraws when objects move < 1 px. */
const TYPICAL_MPS: Record<VehicleType | 'satellite', number> = {
  plane: 220,
  train: 40,
  boat: 6,
  bus: 7,
  metro: 10,
  satellite: 7500,
}

const glideTrackers: Record<'plane' | 'train' | 'bus' | 'metro', GlideTracker> = {
  plane: new GlideTracker({ maxGapMs: 90_000, maxKmh: 1500 }),
  train: new GlideTracker({ maxGapMs: 180_000, maxKmh: 400 }),
  bus: new GlideTracker({ maxGapMs: 180_000, maxKmh: 200 }),
  metro: new GlideTracker({ maxGapMs: 180_000, maxKmh: 200 }),
}
const boatTracker = new CoastTracker()
const satTracker = new GlideTracker({ maxGapMs: 10_000, maxKmh: Infinity })

interface ViewBox {
  minLon: number
  maxLon: number
  minLat: number
  maxLat: number
}

function paddedView(): ViewBox | null {
  if (!layersReady) return null
  const bounds = map.getBounds()
  const sw = bounds.getSouthWest()
  const ne = bounds.getNorthEast()
  const padLat = (ne.lat - sw.lat) * 0.12 + 0.05
  const padLon = (ne.lng - sw.lng) * 0.12 + 0.05
  return { minLon: sw.lng - padLon, maxLon: ne.lng + padLon, minLat: sw.lat - padLat, maxLat: ne.lat + padLat }
}

function inView(view: ViewBox | null, lon: number, lat: number): boolean {
  if (!view) return true
  return lon >= view.minLon && lon <= view.maxLon && lat >= view.minLat && lat <= view.maxLat
}

function sampleMs(v: Vehicle): number {
  return Date.parse(v.positionAt ?? v.updatedAt)
}

function ingestVehicles(next: Vehicle[]): void {
  const nowMs = Date.now()
  const byType = emptyByType()
  const index = new Map<string, Vehicle>()
  for (const v of next) {
    const inFrance = v.type === 'train' ? trainInFrance(v, inFranceZone) : inFranceZone(v.lon, v.lat)
    if (!inFrance) continue
    byType[v.type].push(v)
    index.set(`${v.type}:${v.id}`, v)
    const t = sampleMs(v)
    if (!Number.isFinite(t)) continue
    if (v.type === 'boat') {
      boatTracker.ingest(
        v.id,
        { lon: v.lon, lat: v.lat, fixMs: t, kmh: v.speedKmh, courseDeg: v.courseDeg, heading: v.heading },
        nowMs,
      )
    } else if (!(v.type === 'train' && v.motion)) {
      glideTrackers[v.type].ingest(v.id, v.lon, v.lat, t, nowMs, v.heading)
    }
  }
  for (const type of ALL_TYPES) {
    const ids = new Set(byType[type].map((v) => v.id))
    if (type === 'boat') boatTracker.retain(ids)
    else glideTrackers[type].retain(ids)
  }
  vehiclesByType = byType
  vehicleIndex = index
}

function vehicleMapPoint(v: Vehicle, nowMs = Date.now()): LivePoint {
  if (v.type === 'train' && v.motion) return trainDisplayState(v, nowMs)
  const live = v.type === 'boat' ? boatTracker.at(v.id, nowMs) : glideTrackers[v.type].at(v.id, nowMs)
  return live ?? { lon: v.lon, lat: v.lat, heading: v.heading ?? 0 }
}

function trainLegInView(v: Vehicle, view: ViewBox | null): boolean {
  if (!v.motion) return false
  if (inView(view, v.motion.fromLon, v.motion.fromLat)) return true
  if (inView(view, v.motion.toLon, v.motion.toLat)) return true
  return inView(view, (v.motion.fromLon + v.motion.toLon) / 2, (v.motion.fromLat + v.motion.toLat) / 2)
}

function geojsonFor(type: VehicleType, nowMs = Date.now(), view = paddedView()): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = []
  for (const v of vehiclesByType[type]) {
    const pt = vehicleMapPoint(v, nowMs)
    if (!inView(view, pt.lon, pt.lat) && !(type === 'train' && trainLegInView(v, view))) continue
    features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [pt.lon, pt.lat] },
      properties: {
        id: v.id,
        type: v.type,
        heading: pt.heading,
        sortKey: vehicleSortKey(v),
      },
    })
  }
  return { type: 'FeatureCollection', features }
}

function satMapPoint(s: Satellite, nowMs = Date.now()): { lon: number; lat: number } {
  return satTracker.at(s.id, nowMs) ?? s
}

function satGeojson(nowMs = Date.now(), view = paddedView()): GeoJSON.FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: satellites
      .map((s) => ({ s, pt: satMapPoint(s, nowMs) }))
      .filter(({ pt }) => inView(view, pt.lon, pt.lat))
      .map(({ s, pt }) => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [pt.lon, pt.lat] },
        properties: {
        id: s.id,
        name: s.name,
        group: s.group,
        altitudeKm: s.altitudeKm,
        sortKey: 600 + s.altitudeKm,
      },
      })),
  }
}

function buildPopupHTML(v: Vehicle): string {
  const factor = v.type === 'metro' ? factors.bus : factors[v.type]
  const tripPax = co2TripPerPassengerKg(v, factors)
  const rows: string[] = []
  if (v.from || v.to) {
    rows.push(
      `<div class="pop-row"><span class="k">Trip</span><span class="v">${v.from ?? '—'} → ${v.to ?? '—'}</span></div>`,
    )
  }
  if (v.type === 'train' && v.motion) {
    rows.push(
      `<div class="pop-row"><span class="k">Position</span><span class="v">Interpolated along line (GTFS-RT)</span></div>`,
    )
  }
  if (v.distanceKm != null) {
    rows.push(
      `<div class="pop-row"><span class="k">Distance</span><span class="v">${Math.round(v.distanceKm)} km</span></div>`,
    )
  }
  if (v.type === 'train') {
    const speed = trainPopupSpeedKmh(v)
    if (speed) {
      const label = speed.estimated ? 'Speed (est.)' : 'Speed'
      rows.push(
        `<div class="pop-row"><span class="k">${label}</span><span class="v">${Math.round(speed.kmh)} km/h</span></div>`,
      )
    }
  } else if (v.speedKmh != null) {
    rows.push(
      `<div class="pop-row"><span class="k">Speed</span><span class="v">${Math.round(v.speedKmh)} km/h</span></div>`,
    )
  }
  if (v.passengers != null) {
    rows.push(
      `<div class="pop-row"><span class="k">Passengers (est.)</span><span class="v">${v.passengers}</span></div>`,
    )
  }

  const co2Value = tripPax != null ? `${tripPax.toFixed(1)} kg` : `${factor} g/pax·km`
  const co2Label = tripPax != null ? 'CO₂ / passenger' : 'CO₂ factor'
  const co2Detail =
    tripPax != null
      ? `Based on ${factor} gCO₂e / passenger·km (ADEME / Impact CO2).`
      : `Emission factor from ADEME / Impact CO2.`

  return `
    <div class="pop">
      <div class="pop-head">
        <div class="pop-type" style="color: ${LAYER_COLORS[v.type]}">${TYPE_LABEL[v.type]}</div>
        <div class="pop-title">${escapeHtml(v.label)}</div>
      </div>
      <div class="pop-body">
        ${rows.join('')}
        <div class="pop-co2">
          <div class="pop-co2-top">
            <span class="pop-co2-label">${co2Label}</span>
            <span class="pop-co2-value">${co2Value}</span>
          </div>
          <div class="pop-co2-compare">${co2Detail}</div>
        </div>
      </div>
    </div>
  `
}

function roadStatusLabel(status: RoadStatus): string {
  switch (status) {
    case 'fluid':
      return 'Fluid band (≥ 70 km/h)'
    case 'heavy':
      return 'Moderate band (40–69 km/h)'
    case 'congested':
      return 'Slow band (&lt; 40 km/h)'
  }
}

function buildRoadPopup(props: {
  status?: RoadStatus
  speedKmh?: number
  flowVehH?: number
  lengthKm?: number
  label?: string
  statusDetail?: string
}): string {
  const status = (props.status ?? 'heavy') as RoadStatus
  const kgPerHour = roadSectionCo2KgPerHour(props.flowVehH, props.lengthKm)
  const flowRow =
    props.flowVehH != null
      ? `<div class="pop-row"><span class="k">Flow</span><span class="v">${Math.round(props.flowVehH).toLocaleString('en-US')} vehicles / h</span></div>`
      : ''
  const co2Block =
    props.flowVehH != null
      ? `<div class="pop-co2-top">
            <span class="pop-co2-label">CO₂ on this section</span>
            <span class="pop-co2-value">${Math.round(kgPerHour).toLocaleString('en-US')} kg / h</span>
          </div>
          <div class="pop-co2-compare">Flow × ${(props.lengthKm ?? 0).toFixed(1)} km × ${Math.round(ROAD_G_PER_VEH_KM)} gCO₂e / vehicle·km (French fleet average, SDES 2024).</div>`
      : ''
  const detail =
    props.statusDetail ??
    (props.speedKmh != null
      ? `Measured ${Math.round(props.speedKmh)} km/h.`
      : 'No speed reading in feed.')
  const axis = props.label ? escapeHtml(props.label) : 'Road segment'
  return `
    <div class="pop">
      <div class="pop-head">
        <div class="pop-type">Road traffic · Bison Futé</div>
        <div class="pop-title">${axis}</div>
      </div>
      <div class="pop-body">
        <div class="pop-row"><span class="k">Color band</span><span class="v">${roadStatusLabel(status)}</span></div>
        <div class="pop-row"><span class="k">Detail</span><span class="v">${escapeHtml(detail)}</span></div>
        ${flowRow}
        <div class="pop-co2">
          ${co2Block}
          <div class="pop-co2-compare">Segment geometry is a straight chord between counting stations, not the exact carriageway.</div>
        </div>
      </div>
    </div>
  `
}

function buildSatPopup(s: Satellite): string {
  return `
    <div class="pop">
      <div class="pop-head">
        <div class="pop-type" style="color: ${SATELLITE_COLOR}">Satellite · ${escapeHtml(SAT_GROUP_LABEL[s.group])}</div>
        <div class="pop-title">${escapeHtml(s.name)}</div>
      </div>
      <div class="pop-body">
        <div class="pop-row"><span class="k">Altitude</span><span class="v">${Math.round(s.altitudeKm).toLocaleString('en-US')} km</span></div>
        <div class="pop-co2">
          <div class="pop-co2-compare">No ADEME / Impact CO2 factor for orbital objects.</div>
        </div>
      </div>
    </div>
  `
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function setLayerVisibility(type: VehicleType, visible: boolean): void {
  const v = visible ? 'visible' : 'none'
  if (map.getLayer(`${type}-halo`)) map.setLayoutProperty(`${type}-halo`, 'visibility', v)
  if (map.getLayer(`${type}-icon`)) map.setLayoutProperty(`${type}-icon`, 'visibility', v)
  if (usesDenseDotLayer(type) && map.getLayer(`${type}-dot`)) {
    map.setLayoutProperty(`${type}-dot`, 'visibility', v)
  }
  if (visible) {
    lastLayerFrameMs.delete(type)
    scheduleMotionLoop()
  }
}

function setSatVisibility(visible: boolean): void {
  const v = visible ? 'visible' : 'none'
  if (map.getLayer('satellite-icon')) map.setLayoutProperty('satellite-icon', 'visibility', v)
  if (map.getLayer('satellite-halo')) map.setLayoutProperty('satellite-halo', 'visibility', v)
}

function setRoadVisibility(visible: boolean): void {
  const v = visible ? 'visible' : 'none'
  if (map.getLayer('road-halo')) map.setLayoutProperty('road-halo', 'visibility', v)
  if (map.getLayer('road-lines')) map.setLayoutProperty('road-lines', 'visibility', v)
}

/** Forces every layer to redraw on the next animation frame. */
function refreshAllLayers(): void {
  lastLayerFrameMs.clear()
  scheduleMotionLoop()
}

function refreshSatellites(): void {
  lastLayerFrameMs.delete('satellite')
  scheduleMotionLoop()
}

function scheduleStats(): void {
  if (statsRaf) return
  statsRaf = requestAnimationFrame(() => {
    statsRaf = 0
    updateStats()
  })
}

function scheduleStatsDebounced(): void {
  if (statsDebounceTimer !== undefined) clearTimeout(statsDebounceTimer)
  statsDebounceTimer = setTimeout(() => {
    statsDebounceTimer = undefined
    scheduleStats()
  }, 120)
}

function scheduleVehicleLayerRefresh(): void {
  if (vehicleRefreshRaf) return
  vehicleRefreshRaf = requestAnimationFrame(() => {
    vehicleRefreshRaf = 0
    refreshAllLayers()
    scheduleStats()
  })
}

function hasAnimatedContent(): boolean {
  if (!layersReady) return false
  if (satellitesOn && satellites.length > 0) return true
  return ALL_TYPES.some((t) => activeLayers.has(t) && vehiclesByType[t].length > 0)
}

function scheduleMotionLoop(): void {
  if (motionRaf || !layersReady) return
  motionRaf = requestAnimationFrame(motionFrame)
}

/**
 * Single render loop for every moving layer. Each layer is redrawn only as
 * often as its objects visibly move at the current zoom, and only in view.
 */
function motionFrame(frameMs: number): void {
  motionRaf = 0
  if (!layersReady) return
  const nowMs = Date.now()
  const zoom = map.getZoom()
  const lat = map.getCenter().lat
  let view: ViewBox | null | undefined

  for (const type of LAYER_STACK_ORDER) {
    const last = lastLayerFrameMs.get(type)
    const visible = activeLayers.has(type)
    if (last !== undefined && (!visible || vehiclesByType[type].length === 0)) continue
    if (last !== undefined && frameMs - last < frameIntervalMs(TYPICAL_MPS[type], zoom, lat)) continue
    view ??= paddedView()
    const src = map.getSource(type) as maplibregl.GeoJSONSource | undefined
    src?.setData(geojsonFor(type, nowMs, view))
    lastLayerFrameMs.set(type, frameMs)
  }

  const lastSat = lastLayerFrameMs.get('satellite')
  const satDue =
    lastSat === undefined ||
    (satellitesOn &&
      satellites.length > 0 &&
      frameMs - lastSat >= frameIntervalMs(TYPICAL_MPS.satellite, zoom, lat))
  if (satDue) {
    view ??= paddedView()
    const src = map.getSource('satellite') as maplibregl.GeoJSONSource | undefined
    src?.setData(satGeojson(nowMs, view))
    lastLayerFrameMs.set('satellite', frameMs)
  }

  followPopup(nowMs)
  if (hasAnimatedContent()) scheduleMotionLoop()
}

type PopupTarget = { kind: 'vehicle'; key: string } | { kind: 'satellite'; id: string }
let popupTarget: PopupTarget | null = null

function openPopup(at: [number, number], html: string, target: PopupTarget | null): void {
  popup?.remove()
  const next = new maplibregl.Popup({ offset: 12, closeButton: true }).setLngLat(at).setHTML(html).addTo(map)
  next.on('close', () => {
    if (popup === next) popupTarget = null
  })
  popup = next
  popupTarget = target
}

function followPopup(nowMs: number): void {
  if (!popup || !popupTarget) return
  if (popupTarget.kind === 'vehicle') {
    const v = vehicleIndex.get(popupTarget.key)
    if (!v) return
    const pt = vehicleMapPoint(v, nowMs)
    popup.setLngLat([pt.lon, pt.lat])
  } else {
    const id = popupTarget.id
    const s = satellites.find((sat) => sat.id === id)
    if (!s) return
    const pt = satMapPoint(s, nowMs)
    popup.setLngLat([pt.lon, pt.lat])
  }
}

function scheduleViewportRefresh(): void {
  if (viewportRefreshTimer !== undefined) clearTimeout(viewportRefreshTimer)
  viewportRefreshTimer = setTimeout(() => {
    viewportRefreshTimer = undefined
    refreshAllLayers()
  }, 160)
}

function bindVehicleMapEvents(type: VehicleType): void {
  const onClick = (e: maplibregl.MapLayerMouseEvent) => {
    const id = e.features?.[0]?.properties?.id as string | undefined
    const key = `${type}:${id}`
    const v = vehicleIndex.get(key)
    if (!v) return
    const pt = vehicleMapPoint(v)
    openPopup([pt.lon, pt.lat], buildPopupHTML(v), { kind: 'vehicle', key })
  }
  const onEnter = () => {
    map.getCanvas().style.cursor = 'pointer'
  }
  const onLeave = () => {
    map.getCanvas().style.cursor = ''
  }
  const layerIds = usesDenseDotLayer(type) ? [`${type}-icon`, `${type}-dot`] : [`${type}-icon`]
  for (const layerId of layerIds) {
    map.on('click', layerId, onClick)
    map.on('mouseenter', layerId, onEnter)
    map.on('mouseleave', layerId, onLeave)
  }
}

function updateSourceNote(): void {
  const note = document.getElementById('source-note')
  if (!note) return
  const extras: string[] = []
  if (satellitesOn) extras.push('orbits: <strong>CelesTrak</strong> TLE + SGP4')
  if (roadOn) {
    extras.push('roads: <strong>Bison Futé</strong> (green ≥70 · orange 40–69 · red &lt;40 km/h, measured speed)')
  }
  note.innerHTML = `Map: ${MAP_ATTRIBUTION}<br>Emission factors: <strong>${escapeHtml(factorSource)}</strong>${
    extras.length ? `<br>${extras.join(' · ')}` : ''
  }`
}

function updateStats(): void {
  const counts: Record<VehicleType, number> = { plane: 0, train: 0, boat: 0, bus: 0, metro: 0 }
  let inViewCount = 0
  const inView = emptyCo2()
  const france = emptyCo2()
  const bounds = layersReady ? map.getBounds() : null

  for (const v of vehicleIndex.values()) {
    counts[v.type]++
    const kg = co2PerHourKg(v, factors)
    france[v.type] += kg
    if (!bounds || !activeLayers.has(v.type)) continue
    if (!bounds.contains([v.lon, v.lat])) continue
    inViewCount++
    inView[v.type] += kg
  }

  france.roadEstimated = roadUnmeasuredCo2KgPerHour()
  for (const r of roadSections) {
    france.roadMeasured += r.kgPerHour
    if (roadOn && bounds?.contains([r.lon, r.lat])) inView.roadMeasured += r.kgPerHour
  }
  if (roadOn && bounds) {
    const sw = bounds.getSouthWest()
    const ne = bounds.getNorthEast()
    inView.roadEstimated =
      france.roadEstimated * franceZoneShareInView(sw.lng, sw.lat, ne.lng, ne.lat)
  }
  const co2Total = sumCo2(inView)
  inViewRateByCat = inView
  franceRateByCat = france
  renderBreakdown('co2-view-breakdown', inView, (kg) => `${formatEmittedKg(kg)} / h`)

  for (const type of ALL_TYPES) {
    const el = document.getElementById(`count-${type}`)
    if (el) el.textContent = String(counts[type])
  }
  const satEl = document.getElementById('count-satellite')
  if (satEl) satEl.textContent = String(satellitesOn ? satellites.length : 0)
  const roadEl = document.getElementById('count-road')
  if (roadEl) roadEl.textContent = String(roadOn ? roadSegmentCount : 0)

  if (satellitesOn && bounds) {
    for (const s of satellites) {
      if (bounds.contains([s.lon, s.lat])) inViewCount++
    }
  }

  const obj = document.getElementById('obj-count')
  if (obj) obj.textContent = `${inViewCount.toLocaleString('en-US')} objects in view`

  const totalEl = document.getElementById('co2-total')
  if (totalEl) {
    const tons = co2Total / 1000
    totalEl.textContent = tons.toLocaleString('en-US', {
      maximumFractionDigits: tons >= 10 ? 1 : 2,
      minimumFractionDigits: 0,
    })
  }
  updateCo2PanelVisual(co2Total)
}

type Co2Category = VehicleType | 'roadMeasured' | 'roadEstimated'

const CO2_CATEGORIES: Co2Category[] = ['plane', 'train', 'bus', 'metro', 'boat', 'roadMeasured', 'roadEstimated']

function co2CategoryLabel(c: Co2Category): string {
  if (c === 'roadMeasured') return 'Roads (live sensors)'
  if (c === 'roadEstimated') return 'Other roads (national estimate)'
  return layerTitle(c)
}

function co2CategoryColor(c: Co2Category): string {
  if (c === 'roadMeasured') return 'var(--road)'
  if (c === 'roadEstimated') return 'var(--text-faint)'
  return LAYER_COLORS[c]
}

function emptyCo2(): Record<Co2Category, number> {
  return { plane: 0, train: 0, bus: 0, metro: 0, boat: 0, roadMeasured: 0, roadEstimated: 0 }
}

function sumCo2(values: Record<Co2Category, number>): number {
  return CO2_CATEGORIES.reduce((acc, c) => acc + values[c], 0)
}

let inViewRateByCat = emptyCo2()
let franceRateByCat = emptyCo2()
const emittedByCat = emptyCo2()
let co2LastTickMs = Date.now()

function renderBreakdown(listId: string, values: Record<Co2Category, number>, format: (kg: number) => string): void {
  const list = document.getElementById(listId)
  if (!list || list.hidden) return
  const total = sumCo2(values)
  list.innerHTML = CO2_CATEGORIES.filter((c) => values[c] > 0)
    .sort((a, b) => values[b] - values[a])
    .map((c) => {
      const pct = total > 0 ? (values[c] / total) * 100 : 0
      return `<li>
        <span class="co2-bd-dot" style="background: ${co2CategoryColor(c)}"></span>
        <span class="co2-bd-label">${co2CategoryLabel(c)}</span>
        <span class="co2-bd-value">${format(values[c])}</span>
        <span class="co2-bd-pct">${pct < 1 ? '<1' : Math.round(pct)}%</span>
      </li>`
    })
    .join('') || '<li class="co2-bd-empty">Nothing emitting yet</li>'
}

/** Integrates each metropolitan-France rate (all tracked objects, any layer) over wall time. */
function tickCo2Since(): void {
  const nowMs = Date.now()
  const hours = (nowMs - co2LastTickMs) / 3_600_000
  for (const c of CO2_CATEGORIES) emittedByCat[c] += franceRateByCat[c] * hours
  co2LastTickMs = nowMs
  const el = document.getElementById('co2-since')
  if (el) el.textContent = formatEmittedKg(sumCo2(emittedByCat))
  renderBreakdown('co2-france-breakdown', emittedByCat, formatEmittedKg)
}

document.querySelectorAll<HTMLButtonElement>('.co2-toggle').forEach((btn) => {
  btn.addEventListener('click', () => {
    const list = document.getElementById(btn.dataset.breakdown ?? '')
    if (!list) return
    list.hidden = !list.hidden
    btn.setAttribute('aria-expanded', String(!list.hidden))
    if (list.id === 'co2-view-breakdown') {
      renderBreakdown(list.id, inViewRateByCat, (kg) => `${formatEmittedKg(kg)} / h`)
    } else {
      renderBreakdown(list.id, emittedByCat, formatEmittedKg)
    }
  })
})

function formatEmittedKg(kg: number): string {
  if (kg < 1000) return `${Math.floor(kg).toLocaleString('en-US')} kg`
  const tons = kg / 1000
  const digits = tons < 100 ? 2 : tons < 10_000 ? 1 : 0
  return `${tons.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })} t`
}

setInterval(tickCo2Since, 200)

let co2PanelAlert = false

function updateCo2PanelVisual(kgPerHour: number): void {
  const panel = document.getElementById('co2-panel')
  if (!panel) return
  const intensity = co2ViewportIntensity(kgPerHour)
  panel.style.setProperty('--co2-intensity', intensity.toFixed(3))
  const alert = intensity >= 0.72
  if (alert !== co2PanelAlert) {
    co2PanelAlert = alert
    panel.classList.toggle('co2-panel--alert', alert)
  }
  panel.classList.toggle('co2-panel--active', kgPerHour > 0)
}

function resetSatTickInterval(): void {
  if (satTickTimer !== undefined) clearInterval(satTickTimer)
  satTickTimer = setInterval(() => void tickSats(), SAT_TICK_MS)
}

/**
 * Full catalogue pass, run rarely: keeps only satellites close enough to reach
 * the zone before the next pass, so ticks propagate a few hundred, not ~20k.
 */
async function sweepSatCandidates(): Promise<void> {
  if (satSweepRunning) return
  satSweepRunning = true
  satSweepAt = Date.now()
  try {
    const source = satrecs
    const picked = await selectSatrecsAsync(source, new Date(), (lon, lat) =>
      nearFranceZone(lon, lat, SAT_SWEEP_MARGIN_DEG),
    )
    if (source === satrecs) satCandidates = picked
  } finally {
    satSweepRunning = false
  }
}

/** Propagates two ticks ahead so the next target is ready before the current glide ends. */
async function tickSats(): Promise<void> {
  if (!satellitesOn || satrecs.length === 0) {
    satellites = []
    satCandidates = []
    satTracker.clear()
    refreshSatellites()
    scheduleStats()
    return
  }
  if (Date.now() - satSweepAt > SAT_SWEEP_MS) void sweepSatCandidates()
  const gen = ++satTickGen
  const atMs = Date.now() + SAT_LEAD_MS
  const result = await propagateAllAsync(satCandidates, { at: new Date(atMs), keep: inFranceZone })
  if (gen !== satTickGen) return
  const nowMs = Date.now()
  for (const s of result) satTracker.ingest(s.id, s.lon, s.lat, atMs, nowMs)
  satTracker.retain(new Set(result.map((s) => s.id)))
  satellites = result
  refreshSatellites()
  scheduleStats()
}

const tleCache = new Map<SatelliteGroup, CachedSatrec[]>()

async function loadSatGroup(group: SatelliteGroup): Promise<void> {
  const cached = tleCache.get(group)
  if (cached && cached.length > 0) return
  const chip = document.querySelector(`[data-sat-group="${group}"]`)
  chip?.classList.add('loading')
  try {
    const records = await fetchTleGroup(group)
    tleCache.set(group, buildSatrecs(group, records))
  } finally {
    chip?.classList.remove('loading')
  }
}

async function syncSatrecs(): Promise<void> {
  if (!satellitesOn) {
    satrecs = []
    void tickSats()
    return
  }
  const wanted = [...satGroups]
  await Promise.all(
    wanted.map(async (g) => {
      try {
        await loadSatGroup(g)
      } catch (err) {
        console.warn('TLE load failed', g, err)
      }
    }),
  )
  satrecs = wanted.flatMap((g) => tleCache.get(g) ?? [])
  satCandidates = []
  await sweepSatCandidates()
  resetSatTickInterval()
  void tickSats()
}

async function loadRoads(): Promise<void> {
  if (!layersReady) return
  try {
    const data = await fetchRoadTraffic()
    const features = data.features.filter((f) => {
      const coords = f.geometry.coordinates
      if (coords.length === 0) return false
      const mid =
        coords.length === 1
          ? coords[0]
          : [(coords[0][0] + coords[coords.length - 1][0]) / 2, (coords[0][1] + coords[coords.length - 1][1]) / 2]
      return inFranceZone(mid[0], mid[1])
    })
    roadSegmentCount = features.length
    roadSections = features.map((f) => {
      const c = f.geometry.coordinates
      return {
        lon: (c[0][0] + c[c.length - 1][0]) / 2,
        lat: (c[0][1] + c[c.length - 1][1]) / 2,
        kgPerHour: roadSectionCo2KgPerHour(f.properties.flowVehH, f.properties.lengthKm),
      }
    })
    scheduleStats()
    const src = map.getSource('road') as maplibregl.GeoJSONSource | undefined
    src?.setData({
      type: 'FeatureCollection',
      features,
    })
    const el = document.getElementById('count-road')
    if (el) el.textContent = String(roadOn ? roadSegmentCount : 0)
  } catch (err) {
    console.warn('road traffic', err)
  }
}

const franceZoneReady = initFranceZone().catch((err) => {
  console.warn('France zone load failed', err)
})

function addVehicleTypeLayers(type: VehicleType): void {
  map.addSource(type, { type: 'geojson', data: geojsonFor(type), promoteId: 'id' })
  map.addLayer({
    id: `${type}-halo`,
    type: 'circle',
    source: type,
    maxzoom: 9,
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 5, 11, 8, 7],
      'circle-color': LAYER_COLORS[type],
      'circle-opacity': ['interpolate', ['linear'], ['zoom'], 5, 0.18, 8.5, 0],
    },
  })
  if (usesDenseDotLayer(type)) {
    map.addLayer({
      id: `${type}-dot`,
      type: 'circle',
      source: type,
      maxzoom: 10,
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 5, 2.8, 9, 3.6],
        'circle-color': LAYER_COLORS[type],
        'circle-opacity': 0.85,
        'circle-stroke-width': 1,
        'circle-stroke-color': '#0a0e14',
      },
    })
  }
  map.addLayer({
    id: `${type}-icon`,
    type: 'symbol',
    source: type,
    minzoom: usesDenseDotLayer(type) ? 10 : 5,
    layout: {
      'icon-image': VEHICLE_ICON_IMAGE[type],
      'icon-size': ['interpolate', ['linear'], ['zoom'], 5, 0.36, 8, 0.5, 12, 0.68],
      'icon-rotate': ['coalesce', ['get', 'heading'], 0],
      'icon-rotation-alignment': 'map',
      'icon-pitch-alignment': 'map',
      'icon-allow-overlap': type === 'plane' || type === 'boat' || type === 'train',
      'icon-ignore-placement': type === 'plane' || type === 'boat' || type === 'train',
      'symbol-sort-key': ['get', 'sortKey'],
    },
  })
  bindVehicleMapEvents(type)
}

function addRoadMapLayers(): void {
  map.addSource('road', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
  map.addLayer({
    id: 'road-halo',
    type: 'line',
    source: 'road',
    layout: { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-width': ['interpolate', ['linear'], ['zoom'], 4, 12, 7, 7, 11, 4],
      'line-color': '#0a0e14',
      'line-opacity': 0.55,
    },
  })
  map.addLayer({
    id: 'road-lines',
    type: 'line',
    source: 'road',
    layout: { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-width': ['interpolate', ['linear'], ['zoom'], 4, 7.5, 7, 4, 11, 2.4],
      'line-color': [
        'match',
        ['get', 'status'],
        'fluid',
        '#3ed9c4',
        'heavy',
        '#f2a65a',
        'congested',
        '#e85d4c',
        '#8b95a5',
      ],
      'line-opacity': 0.85,
    },
  })
  const onRoadClick = (e: maplibregl.MapLayerMouseEvent) => {
    const p = e.features?.[0]?.properties as {
      status?: RoadStatus
      speedKmh?: number
      flowVehH?: number
      lengthKm?: number
      label?: string
      statusDetail?: string
    }
    if (!p || !e.lngLat) return
    openPopup([e.lngLat.lng, e.lngLat.lat], buildRoadPopup(p), null)
  }
  const onRoadEnter = () => {
    map.getCanvas().style.cursor = 'pointer'
  }
  const onRoadLeave = () => {
    map.getCanvas().style.cursor = ''
  }
  for (const layerId of ['road-lines', 'road-halo']) {
    map.on('click', layerId, onRoadClick)
    map.on('mouseenter', layerId, onRoadEnter)
    map.on('mouseleave', layerId, onRoadLeave)
  }
}

function addSatelliteLayers(): void {
  map.addSource('satellite', { type: 'geojson', data: satGeojson() })
  map.addLayer({
    id: 'satellite-halo',
    type: 'circle',
    source: 'satellite',
    maxzoom: 9,
    paint: {
      'circle-radius': 12,
      'circle-color': SATELLITE_COLOR,
      'circle-opacity': ['interpolate', ['linear'], ['zoom'], 5, 0.22, 8.5, 0],
    },
  })
  map.addLayer({
    id: 'satellite-icon',
    type: 'symbol',
    source: 'satellite',
    minzoom: 5,
    layout: {
      'icon-image': SATELLITE_ICON_IMAGE,
      'icon-size': ['interpolate', ['linear'], ['zoom'], 5, 0.38, 9, 0.52, 12, 0.64],
      'icon-allow-overlap': true,
      'icon-ignore-placement': true,
      'symbol-sort-key': ['get', 'sortKey'],
    },
  })
  map.on('click', 'satellite-icon', (e) => {
    const p = e.features?.[0]?.properties
    if (!p) return
    const s = satellites.find((sat) => sat.id === p.id)
    if (!s) return
    const pt = satMapPoint(s)
    openPopup([pt.lon, pt.lat], buildSatPopup(s), { kind: 'satellite', id: s.id })
  })
  map.on('mouseenter', 'satellite-icon', () => {
    map.getCanvas().style.cursor = 'pointer'
  })
  map.on('mouseleave', 'satellite-icon', () => {
    map.getCanvas().style.cursor = ''
  })
}

async function initMapLayers(): Promise<void> {
  await registerVehicleIcons(map)

  for (const type of LAYER_STACK_ORDER) {
    addVehicleTypeLayers(type)
    if (type === 'metro') addRoadMapLayers()
  }

  addSatelliteLayers()

  layersReady = true
  setRoadVisibility(roadOn)
  void franceZoneReady.then(() => {
    refreshAllLayers()
    scheduleStats()
    updateSourceNote()
    requestAnimationFrame(() => void syncSatrecs())
    void loadRoads()
  })
}

map.on('load', () => {
  void initMapLayers()
})

document.querySelectorAll('.layer-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const layer = (btn as HTMLElement).dataset.layer
    if (layer === 'satellite') {
      satellitesOn = !satellitesOn
      btn.classList.toggle('active', satellitesOn)
      document.getElementById('sat-filters')?.classList.toggle('open', satellitesOn)
      setSatVisibility(satellitesOn)
      requestAnimationFrame(() => void syncSatrecs())
      updateSourceNote()
      scheduleStats()
      return
    }
    if (layer === 'road') {
      roadOn = !roadOn
      btn.classList.toggle('active', roadOn)
      setRoadVisibility(roadOn)
      updateSourceNote()
      scheduleStats()
      return
    }
    const type = layer as VehicleType
    if (activeLayers.has(type)) {
      activeLayers.delete(type)
      btn.classList.remove('active')
      setLayerVisibility(type, false)
    } else {
      activeLayers.add(type)
      btn.classList.add('active')
      setLayerVisibility(type, true)
    }
    scheduleStats()
  })
})

document.querySelectorAll('.sat-chip').forEach((chip) => {
  chip.addEventListener('click', (ev) => {
    ev.stopPropagation()
    const group = (chip as HTMLElement).dataset.satGroup as SatelliteGroup
    if (satGroups.has(group)) {
      if (satGroups.size === 1) return
      satGroups.delete(group)
      chip.classList.remove('active')
    } else {
      satGroups.add(group)
      chip.classList.add('active')
    }
    requestAnimationFrame(() => void syncSatrecs())
  })
})

const liveDot = document.getElementById('live-dot')!

document.getElementById('zoom-in')?.addEventListener('click', () => map.zoomIn())
document.getElementById('zoom-out')?.addEventListener('click', () => map.zoomOut())

updateSourceNote()

connectVehiclesWs((next) => {
  liveDot.classList.remove('off')
  void franceZoneReady.then(() => {
    ingestVehicles(next)
    scheduleVehicleLayerRefresh()
  })
})

void fetchCo2Factors()
  .then((f) => {
    factors = f
    factorSource = f.source
    updateSourceNote()
    scheduleStats()
  })
  .catch(() => {
    /* keep fallback */
  })

function onMapViewChange(): void {
  scheduleStatsDebounced()
  scheduleViewportRefresh()
}

map.on('moveend', onMapViewChange)
map.on('zoomend', onMapViewChange)
resetSatTickInterval()
setInterval(() => {
  void loadRoads()
}, 6 * 60_000)
function refreshTleCache(): void {
  tleCache.clear()
  if (satellitesOn) void syncSatrecs()
}

setInterval(refreshTleCache, 2 * 60 * 60_000)
window.addEventListener('focus', refreshTleCache)
