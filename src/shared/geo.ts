export interface LatLng {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_KM = 6371;
export const ROAD_DETOUR_FACTOR = 1.3;
export const MIN_SPEED_KMH = 10;
export const MAX_SPEED_KMH = 35;
export const DEFAULT_SPEED_KMH = 20;

export function haversineKm(a: LatLng, b: LatLng): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function roadDistanceKm(a: LatLng, b: LatLng): number {
  return haversineKm(a, b) * ROAD_DETOUR_FACTOR;
}

export function clampSpeedKmh(speedKmh: number): number {
  if (!Number.isFinite(speedKmh)) return DEFAULT_SPEED_KMH;
  return Math.max(MIN_SPEED_KMH, Math.min(MAX_SPEED_KMH, speedKmh));
}

export function smoothSpeedKmh(prevSpeed: number, measuredSpeed: number, alpha = 0.35): number {
  const clampedPrev = clampSpeedKmh(prevSpeed);
  const clampedMeasured = clampSpeedKmh(measuredSpeed);
  return clampSpeedKmh(alpha * clampedMeasured + (1 - alpha) * clampedPrev);
}

export function travelMinutes(distanceKm: number, speedKmh: number): number {
  const speed = clampSpeedKmh(speedKmh);
  return (distanceKm / speed) * 60;
}

export function offsetPointNear(origin: LatLng, maxRadiusKm = 1.2, seed?: number): LatLng {
  const r = seed !== undefined ? ((Math.sin(seed * 91.7) + 1) / 2) * maxRadiusKm : Math.random() * maxRadiusKm;
  const theta = seed !== undefined ? ((Math.cos(seed * 53.3) + 1) / 2) * 2 * Math.PI : Math.random() * 2 * Math.PI;
  const dLat = (r / 111.32) * Math.cos(theta);
  const cosLat = Math.max(0.1, Math.cos((origin.lat * Math.PI) / 180));
  const dLng = (r / (111.32 * cosLat)) * Math.sin(theta);
  return {
    lat: Number((origin.lat + dLat).toFixed(6)),
    lng: Number((origin.lng + dLng).toFixed(6)),
  };
}
