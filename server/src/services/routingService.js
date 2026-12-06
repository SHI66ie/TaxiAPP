// Abuja Traffic-Aware Fastest Route Engine
//
// Real road geometry comes from key-less OSM routing servers (Valhalla first,
// because the public OSRM demos only ever return one route). On top of that we
// layer a modelled Abuja traffic score: time-of-day rush-hour profile, live
// surge/demand pressure sampled along the route, and per-segment congestion so
// the map can colour the road by how slow it actually is.
//
// Honest limitation: free routing servers do not publish live incident data, so
// this is a model, not a live traffic feed. Swapping in TomTom/Mapbox/Google
// only changes fetchProviderRoutes() + the scoring inputs.

import { getSurgeZones } from './surgeService.js';

const VALHALLA_URL = process.env.VALHALLA_URL || 'https://valhalla1.openstreetmap.de/route';
const OSRM_MIRRORS = [
  'https://router.project-osrm.org',
  'https://routing.openstreetmap.de/routed-car'
];

const CACHE_TTL_MS = 45 * 1000;
const CACHE_MAX_ENTRIES = 300;
const routeCache = new Map();

// Approximate district centres/radii for the surge zones defined in surgeService.
const ZONE_GEO = {
  maitama: { lat: 9.082, lng: 7.4951, radiusKm: 2.2 },
  wuse2: { lat: 9.0765, lng: 7.4662, radiusKm: 2.5 },
  cbd: { lat: 9.0578, lng: 7.49, radiusKm: 2.4 },
  gwarinpa: { lat: 9.1074, lng: 7.4046, radiusKm: 3.0 },
  airport: { lat: 9.0065, lng: 7.2632, radiusKm: 6.0 },
  utako: { lat: 9.07, lng: 7.457, radiusKm: 2.0 }
};

const TRAFFIC_COLORS = {
  LIGHT: '#22C55E',
  MODERATE: '#F59E0B',
  HEAVY: '#F97316',
  SEVERE: '#EF4444'
};

const round = (n, dp = 1) => Math.round(n * 10 ** dp) / 10 ** dp;
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

export function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Google/OSRM-style polyline decoder — Valhalla returns polyline6 shapes.
export function decodePolyline(encoded, precision = 6) {
  if (typeof encoded !== 'string' || !encoded.length) return [];
  const factor = 10 ** precision;
  const coords = [];
  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length) {
    let byte;
    let shift = 0;
    let result = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    lat += result & 1 ? ~(result >> 1) : result >> 1;

    shift = 0;
    result = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    lng += result & 1 ? ~(result >> 1) : result >> 1;

    coords.push([lat / factor, lng / factor]);
  }
  return coords;
}

// Abuja rush-hour profile. Severity 0..1 drives how much delay traffic adds.
export function getTrafficProfile(departureTime) {
  const date = departureTime ? new Date(departureTime) : new Date();
  const when = Number.isNaN(date.getTime()) ? new Date() : date;
  const hour = when.getHours() + when.getMinutes() / 60;
  const day = when.getDay();
  const isWeekday = day >= 1 && day <= 5;

  let period;
  let label;
  let severity;

  if (isWeekday && ((hour >= 6.5 && hour < 9.5) || (hour >= 16 && hour < 19.5))) {
    period = 'MORNING_PEAK';
    label = 'Heavy';
    severity = 1;
  } else if (isWeekday && hour >= 9.5 && hour < 16) {
    period = 'MIDDAY';
    label = 'Moderate';
    severity = 0.45;
  } else if (hour >= 19.5 && hour < 22.5) {
    period = 'EVENING';
    label = 'Light';
    severity = 0.3;
  } else if (hour >= 22.5 || hour < 5.5) {
    period = 'NIGHT';
    label = 'Free flow';
    severity = 0.08;
  } else {
    period = 'OFF_PEAK';
    label = 'Light';
    severity = 0.22;
  }

  // Weekends are consistently lighter in Abuja.
  if (!isWeekday) severity *= 0.7;

  return {
    period,
    label,
    severity: round(severity, 2),
    isWeekday,
    hour: round(hour, 2),
    description: `${label} traffic (${period.replace(/_/g, ' ').toLowerCase()})`
  };
}

function zoneExposureAt(lat, lng, zones) {
  let exposure = 0;
  for (const zone of zones) {
    const geo = ZONE_GEO[zone.id];
    if (!geo) continue;
    const dist = haversineKm(lat, lng, geo.lat, geo.lng);
    if (dist > geo.radiusKm) continue;
    const proximity = 1 - dist / geo.radiusKm;
    const multiplier = zone.multiplier || 1;
    // Demand pressure above 1x is what actually congests a district.
    exposure += proximity * clamp((multiplier - 1) / 1.2, 0, 1);
  }
  return clamp(exposure, 0, 1.5);
}

function routeSurgeExposure(coords, zones) {
  if (!coords.length) return 0;
  const step = Math.max(1, Math.floor(coords.length / 28));
  let total = 0;
  let samples = 0;
  for (let i = 0; i < coords.length; i += step) {
    total += zoneExposureAt(coords[i][0], coords[i][1], zones);
    samples += 1;
  }
  return samples ? total / samples : 0;
}

// Deterministic per-segment variation so the colouring looks like real traffic
// rather than a uniform tint, without changing the route's total ETA much.
function segmentJitter(lat, lng) {
  const h = Math.abs(Math.sin(lat * 12.9898 + lng * 78.233) * 43758.5453) % 1;
  return (h - 0.5) * 0.12;
}

function levelForFactor(factor) {
  if (factor < 1.08) return 'LIGHT';
  if (factor < 1.2) return 'MODERATE';
  if (factor < 1.35) return 'HEAVY';
  return 'SEVERE';
}

function buildSegments(coords, congestion, zones, baseSpeedKmh) {
  if (coords.length < 2) return [];
  const segmentCount = clamp(Math.round(coords.length / 12), 3, 24);
  const chunkSize = Math.ceil(coords.length / segmentCount);
  const segments = [];

  for (let start = 0; start < coords.length - 1; start += chunkSize) {
    const chunk = coords.slice(start, Math.min(start + chunkSize + 1, coords.length));
    if (chunk.length < 2) continue;

    let km = 0;
    for (let i = 1; i < chunk.length; i += 1) {
      km += haversineKm(chunk[i - 1][0], chunk[i - 1][1], chunk[i][0], chunk[i][1]);
    }

    const mid = chunk[Math.floor(chunk.length / 2)];
    const localExposure = zoneExposureAt(mid[0], mid[1], zones);
    const factor =
      1 + congestion * 0.45 * (0.55 + localExposure) + segmentJitter(mid[0], mid[1]);
    const level = levelForFactor(factor);

    segments.push({
      coordinates: chunk,
      distanceKm: round(km, 2),
      factor: round(factor, 3),
      level,
      color: TRAFFIC_COLORS[level],
      durationMin: round((km / baseSpeedKmh) * 60 * factor, 2)
    });
  }

  return segments;
}

function scoreCandidate({ coordinates, distanceKm, baseDurationMin, provider }, profile, zones) {
  const exposure = routeSurgeExposure(coordinates, zones);
  const congestion = clamp(profile.severity * (0.55 + 0.45 * exposure), 0, 1);
  const baseSpeedKmh = Math.max(12, (distanceKm / Math.max(baseDurationMin, 0.1)) * 60);
  const segments = buildSegments(coordinates, congestion, zones, baseSpeedKmh);
  const durationMin = segments.length
    ? segments.reduce((sum, seg) => sum + seg.durationMin, 0)
    : baseDurationMin * (1 + congestion * 0.45);

  const avgFactor = durationMin / Math.max(baseDurationMin, 0.1);
  const level = levelForFactor(avgFactor);

  return {
    provider,
    coordinates,
    distanceKm: round(distanceKm),
    baseDurationMin: Math.round(baseDurationMin),
    durationMin: Math.max(1, Math.round(durationMin)),
    delayMin: Math.max(0, Math.round(durationMin - baseDurationMin)),
    trafficLevel: level,
    trafficColor: TRAFFIC_COLORS[level],
    congestion: round(congestion, 2),
    surgeExposure: round(exposure, 2),
    segments
  };
}

async function fetchValhallaRoutes(pickup, dropoff, alternatives) {
  const body = {
    locations: [
      { lat: pickup.lat, lon: pickup.lng },
      { lat: dropoff.lat, lon: dropoff.lng }
    ],
    costing: 'auto',
    alternates: clamp(alternatives, 1, 3),
    directions_options: { units: 'kilometers' }
  };

  const res = await fetch(VALHALLA_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(7000)
  });
  if (!res.ok) throw new Error(`Valhalla HTTP ${res.status}`);
  const json = await res.json();
  if (!json.trip) throw new Error(json.error || 'Valhalla returned no trip');

  const toCandidate = (trip) => ({
    provider: 'valhalla',
    coordinates: trip.legs.flatMap((leg) => decodePolyline(leg.shape, 6)),
    distanceKm: trip.summary.length,
    baseDurationMin: trip.summary.time / 60
  });

  return [toCandidate(json.trip), ...(json.alternates || []).map((alt) => toCandidate(alt.trip))];
}

async function fetchOsrmRoutes(mirror, pickup, dropoff) {
  const url =
    `${mirror}/route/v1/driving/` +
    `${pickup.lng},${pickup.lat};${dropoff.lng},${dropoff.lat}` +
    `?overview=full&geometries=geojson&alternatives=3&steps=false`;

  const res = await fetch(url, { signal: AbortSignal.timeout(7000) });
  if (!res.ok) throw new Error(`OSRM HTTP ${res.status}`);
  const json = await res.json();
  if (json.code !== 'Ok' || !json.routes?.length) throw new Error('OSRM returned no route');

  return json.routes.map((route) => ({
    provider: 'osrm',
    coordinates: route.geometry.coordinates.map(([lng, lat]) => [lat, lng]),
    distanceKm: route.distance / 1000,
    baseDurationMin: route.duration / 60
  }));
}

async function fetchProviderRoutes(pickup, dropoff, alternatives) {
  try {
    const routes = await fetchValhallaRoutes(pickup, dropoff, alternatives);
    if (routes.length) return routes;
  } catch (err) {
    console.warn('[routing] Valhalla unavailable:', err.message);
  }

  for (const mirror of OSRM_MIRRORS) {
    try {
      const routes = await fetchOsrmRoutes(mirror, pickup, dropoff);
      if (routes.length) return routes;
    } catch (err) {
      console.warn(`[routing] ${mirror} unavailable:`, err.message);
    }
  }

  return null;
}

function cacheKey(pickup, dropoff, alternatives, departureTime) {
  const bucket = Math.floor((departureTime ? new Date(departureTime).getTime() : Date.now()) / 600000);
  const p = (n) => n.toFixed(4);
  return `${p(pickup.lat)},${p(pickup.lng)}->${p(dropoff.lat)},${p(dropoff.lng)}|${alternatives}|${bucket}`;
}

function remember(key, value) {
  if (routeCache.size >= CACHE_MAX_ENTRIES) {
    const oldest = routeCache.keys().next().value;
    routeCache.delete(oldest);
  }
  routeCache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
}

// Routes pinned to a ride id so every screen (driver, customer, offer card)
// reads the same geometry instead of re-querying the provider.
const rideRouteCache = new Map();
const RIDE_ROUTE_TTL_MS = 10 * 60 * 1000;

export function rememberRideRoute(rideId, route) {
  if (!rideId || !route) return;
  if (rideRouteCache.size >= CACHE_MAX_ENTRIES) {
    rideRouteCache.delete(rideRouteCache.keys().next().value);
  }
  rideRouteCache.set(rideId, { route, expiresAt: Date.now() + RIDE_ROUTE_TTL_MS });
}

export function getRideRoute(rideId) {
  const entry = rideRouteCache.get(rideId);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    rideRouteCache.delete(rideId);
    return null;
  }
  return entry.route;
}

export function forgetRideRoute(rideId) {
  rideRouteCache.delete(rideId);
}

export function getCurrentTrafficProfile() {
  const profile = getTrafficProfile();
  return {
    ...profile,
    zones: getSurgeZones().map((zone) => ({
      id: zone.id,
      name: zone.name,
      multiplier: zone.multiplier,
      level: zone.level,
      centre: ZONE_GEO[zone.id] || null
    }))
  };
}

export async function computeFastestRoute({ pickup, dropoff, alternatives = 3, departureTime }) {
  if (!pickup || !dropoff) throw new Error('pickup and dropoff coordinates are required');
  for (const point of [pickup, dropoff]) {
    if (!Number.isFinite(Number(point.lat)) || !Number.isFinite(Number(point.lng))) {
      throw new Error('pickup and dropoff must include numeric lat and lng');
    }
  }

  const start = { lat: Number(pickup.lat), lng: Number(pickup.lng) };
  const end = { lat: Number(dropoff.lat), lng: Number(dropoff.lng) };
  const wanted = clamp(Number(alternatives) || 1, 1, 3);
  const key = cacheKey(start, end, wanted, departureTime);

  const cached = routeCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return { ...cached.value, cached: true };
  }

  const profile = getTrafficProfile(departureTime);
  const zones = getSurgeZones();
  const rawRoutes = await fetchProviderRoutes(start, end, wanted);

  if (!rawRoutes?.length) {
    // Last-resort estimate so the driver map never shows a bare straight line
    // without saying so.
    const km = haversineKm(start.lat, start.lng, end.lat, end.lng);
    const approxMin = (km / 28) * 60;
    return {
      provider: 'estimate',
      approximate: true,
      note: 'Routing servers unreachable — straight-line estimate only.',
      traffic: profile,
      primary: {
        provider: 'estimate',
        distanceKm: round(km),
        baseDurationMin: Math.round(approxMin),
        durationMin: Math.round(approxMin * (1 + profile.severity * 0.2)),
        delayMin: 0,
        trafficLevel: 'MODERATE',
        trafficColor: TRAFFIC_COLORS.MODERATE,
        congestion: 0,
        surgeExposure: 0,
        coordinates: [
          [start.lat, start.lng],
          [end.lat, end.lng]
        ],
        segments: []
      },
      alternatives: [],
      generatedAt: new Date().toISOString(),
      cached: false
    };
  }

  const scored = rawRoutes
    .map((route) => scoreCandidate(route, profile, zones))
    .sort((a, b) => a.durationMin - b.durationMin || a.distanceKm - b.distanceKm);

  const [best, ...others] = scored;

  const result = {
    provider: best.provider,
    approximate: false,
    traffic: profile,
    primary: {
      provider: best.provider,
      distanceKm: best.distanceKm,
      baseDurationMin: best.baseDurationMin,
      durationMin: best.durationMin,
      delayMin: best.delayMin,
      trafficLevel: best.trafficLevel,
      trafficColor: best.trafficColor,
      congestion: best.congestion,
      surgeExposure: best.surgeExposure,
      coordinates: best.coordinates,
      segments: best.segments
    },
    alternatives: others.slice(0, 2).map((route) => ({
      provider: route.provider,
      distanceKm: route.distanceKm,
      durationMin: route.durationMin,
      trafficLevel: route.trafficLevel,
      trafficColor: route.trafficColor,
      coordinates: route.coordinates
    })),
    generatedAt: new Date().toISOString(),
    cached: false
  };

  remember(key, result);
  return result;
}
