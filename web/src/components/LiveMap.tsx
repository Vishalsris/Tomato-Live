import React, { useEffect, useRef } from 'react';
import L from 'leaflet';

export interface MapMarkerPoint {
  id: string;
  lat: number;
  lng: number;
  label: string;
  kind: 'rider' | 'restaurant' | 'customer' | 'pulse';
}

interface LiveMapProps {
  center?: [number, number];
  zoom?: number;
  markers: MapMarkerPoint[];
  polyline?: Array<[number, number]>;
  large?: boolean;
}

export const LiveMap: React.FC<LiveMapProps> = ({
  center = [12.9735, 77.615],
  zoom = 13,
  markers,
  polyline,
  large = false,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const markerMapRef = useRef<Map<string, L.Marker>>(new Map());
  const rafMapRef = useRef<Map<string, number>>(new Map());
  const lineRef = useRef<L.Polyline | null>(null);

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;
    const map = L.map(containerRef.current, {
      center,
      zoom,
      zoomControl: true,
    });
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(map);
    mapRef.current = map;

    return () => {
      for (const id of rafMapRef.current.values()) cancelAnimationFrame(id);
      rafMapRef.current.clear();
      markerMapRef.current.clear();
      map.remove();
      mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const activeIds = new Set(markers.map((m) => m.id));
    for (const [id, marker] of markerMapRef.current.entries()) {
      if (!activeIds.has(id)) {
        const pendingRaf = rafMapRef.current.get(id);
        if (pendingRaf) cancelAnimationFrame(pendingRaf);
        marker.remove();
        markerMapRef.current.delete(id);
      }
    }

    for (const m of markers) {
      const existing = markerMapRef.current.get(m.id);
      if (existing) {
        existing.setTooltipContent(m.label);
        const start = existing.getLatLng();
        const target = L.latLng(m.lat, m.lng);
        if (Math.abs(start.lat - target.lat) > 0.00001 || Math.abs(start.lng - target.lng) > 0.00001) {
          if (m.kind === 'rider') {
            // Smoothly glide rider markers over 650ms
            const prevRaf = rafMapRef.current.get(m.id);
            if (prevRaf) cancelAnimationFrame(prevRaf);
            const t0 = performance.now();
            const duration = 650;
            const step = (now: number) => {
              const p = Math.min(1, (now - t0) / duration);
              const eased = 1 - Math.pow(1 - p, 3);
              existing.setLatLng([
                start.lat + (target.lat - start.lat) * eased,
                start.lng + (target.lng - start.lng) * eased,
              ]);
              if (p < 1) {
                rafMapRef.current.set(m.id, requestAnimationFrame(step));
              }
            };
            rafMapRef.current.set(m.id, requestAnimationFrame(step));
          } else {
            existing.setLatLng(target);
          }
        }
      } else {
        const html =
          m.kind === 'rider'
            ? '<div class="rider-marker">R</div>'
            : m.kind === 'restaurant'
              ? '<div class="rest-marker">K</div>'
              : m.kind === 'pulse'
                ? '<div class="pulse-dot"></div>'
                : '<div class="rider-marker" style="background: var(--ink)">C</div>';

        const icon = L.divIcon({
          className: '',
          html,
          iconSize: m.kind === 'pulse' ? [18, 18] : [24, 24],
          iconAnchor: m.kind === 'pulse' ? [9, 9] : [12, 12],
        });
        const created = L.marker([m.lat, m.lng], { icon }).addTo(map).bindTooltip(m.label);
        markerMapRef.current.set(m.id, created);
      }
    }

    if (polyline && polyline.length >= 2) {
      if (lineRef.current) {
        lineRef.current.setLatLngs(polyline);
      } else {
        lineRef.current = L.polyline(polyline, {
          color: '#e03c28',
          weight: 3,
          dashArray: '6 6',
        }).addTo(map);
      }
    } else if (lineRef.current) {
      lineRef.current.remove();
      lineRef.current = null;
    }
  }, [markers, polyline]);

  return <div ref={containerRef} className={large ? 'map-frame map-frame-lg' : 'map-frame'} />;
};
