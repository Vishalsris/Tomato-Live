import { clampSpeedKmh, roadDistanceKm, travelMinutes, type LatLng } from '../../shared/geo.js';

export interface BatchCheckInput {
  activeOrderStatus: 'READY' | 'PICKED_UP';
  activeRestaurant: LatLng;
  activeCustomer: LatLng;
  newRestaurant: LatLng;
  riderLocation: LatLng | null;
  speedKmh: number;
  maxPickupKm?: number;
  maxDetourMinutes?: number;
}

export interface BatchCheckResult {
  eligible: boolean;
  pickup_distance_km: number;
  detour_minutes: number;
  reason: 'ELIGIBLE' | 'PICKUP_TOO_FAR' | 'DETOUR_TOO_HIGH';
}

export function evaluateBatchDetour(input: BatchCheckInput): BatchCheckResult {
  const maxPickupKm = input.maxPickupKm ?? 1.5;
  const maxDetourMinutes = input.maxDetourMinutes ?? 5;
  const speed = clampSpeedKmh(input.speedKmh);

  const pickupDistKm = roadDistanceKm(input.activeRestaurant, input.newRestaurant);
  const origin = input.riderLocation ?? input.activeRestaurant;

  let directDistKm: number;
  let batchedDistKm: number;

  if (input.activeOrderStatus === 'PICKED_UP') {
    directDistKm = roadDistanceKm(origin, input.activeCustomer);
    batchedDistKm =
      roadDistanceKm(origin, input.newRestaurant) +
      roadDistanceKm(input.newRestaurant, input.activeCustomer);
  } else {
    directDistKm =
      roadDistanceKm(origin, input.activeRestaurant) +
      roadDistanceKm(input.activeRestaurant, input.activeCustomer);
    batchedDistKm =
      roadDistanceKm(origin, input.activeRestaurant) +
      roadDistanceKm(input.activeRestaurant, input.newRestaurant) +
      roadDistanceKm(input.newRestaurant, input.activeCustomer);
  }

  const detourMinutes = Math.max(0, travelMinutes(batchedDistKm - directDistKm, speed));
  const roundedPickup = Number(pickupDistKm.toFixed(3));
  const roundedDetour = Number(detourMinutes.toFixed(2));

  if (pickupDistKm > maxPickupKm) {
    return {
      eligible: false,
      pickup_distance_km: roundedPickup,
      detour_minutes: roundedDetour,
      reason: 'PICKUP_TOO_FAR',
    };
  }
  if (detourMinutes >= maxDetourMinutes) {
    return {
      eligible: false,
      pickup_distance_km: roundedPickup,
      detour_minutes: roundedDetour,
      reason: 'DETOUR_TOO_HIGH',
    };
  }

  return {
    eligible: true,
    pickup_distance_km: roundedPickup,
    detour_minutes: roundedDetour,
    reason: 'ELIGIBLE',
  };
}
