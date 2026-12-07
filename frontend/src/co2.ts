import type { Co2Factors, Vehicle, VehicleType } from './types'

function co2FactorGPerKm(type: VehicleType, factors: Co2Factors): number {
  if (type === 'metro') return factors.bus
  return factors[type]
}

export function co2PerHourKg(v: Vehicle, factors: Co2Factors): number {
  const factor = co2FactorGPerKm(v.type, factors)
  const passengers = v.passengers ?? defaultPassengers(v.type)
  const kmh = v.speedKmh ?? defaultSpeed(v.type)
  return (factor * kmh * passengers) / 1000
}

export function co2TripPerPassengerKg(v: Vehicle, factors: Co2Factors): number | null {
  if (v.distanceKm == null) return null
  return (co2FactorGPerKm(v.type, factors) * v.distanceKm) / 1000
}

function defaultPassengers(type: VehicleType): number {
  switch (type) {
    case 'plane':
      return 150
    case 'train':
      return 300
    case 'boat':
      return 400
    case 'bus':
    case 'metro':
      return 30
  }
}

function defaultSpeed(type: VehicleType): number {
  switch (type) {
    case 'plane':
      return 800
    case 'train':
      return 200
    case 'boat':
      return 30
    case 'bus':
    case 'metro':
      return 25
  }
}

/**
 * SDES "Bilan annuel des transports en 2024": 607.9 bn vehicle·km on metropolitan roads,
 * road transport = 94 % of the sector's 124.9 Mt CO₂e.
 */
const ROAD_VEH_KM_PER_YEAR = 607.9e9
const ROAD_CO2_KG_PER_YEAR = 0.94 * 124.9e9
export const ROAD_G_PER_VEH_KM = (ROAD_CO2_KG_PER_YEAR * 1000) / ROAD_VEH_KM_PER_YEAR
/** Share of national road traffic seen by the Bison Futé DIR sensors (measured ≈ 3.1 M of ~69 M veh·km/h). */
const ROAD_MEASURED_SHARE = 0.045

export function roadSectionCo2KgPerHour(flowVehH: number | undefined, lengthKm: number | undefined): number {
  if (flowVehH == null || lengthKm == null) return 0
  return (flowVehH * lengthKm * ROAD_G_PER_VEH_KM) / 1000
}

/** Flat yearly average for roads without live sensors. */
export function roadUnmeasuredCo2KgPerHour(): number {
  return (ROAD_CO2_KG_PER_YEAR / 8760) * (1 - ROAD_MEASURED_SHARE)
}

/** 0–1 visual weight for the live viewport CO₂ panel (log-scaled kg CO₂e/h). */
export function co2ViewportIntensity(kgPerHour: number): number {
  if (!Number.isFinite(kgPerHour) || kgPerHour <= 0) return 0
  const x = Math.log10(kgPerHour + 1)
  return Math.min(1, Math.max(0, (x - 0.4) / 4.4))
}
