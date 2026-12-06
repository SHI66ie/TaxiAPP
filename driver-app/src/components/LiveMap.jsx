import React, { useEffect, useState } from 'react';
import { MapContainer, TileLayer, Marker, Popup, Circle, Polyline, useMap } from 'react-leaflet';
import { LocateFixed } from 'lucide-react';
import L from 'leaflet';

// Fastest traffic-aware route from our backend routing engine
// (Valhalla → OSRM fallbacks, ranked by traffic-adjusted minutes).
const API_BASE = import.meta.env.VITE_BACKEND_URL || '';

const TRAFFIC_LABEL = {
  LIGHT: 'Light traffic',
  MODERATE: 'Moderate traffic',
  HEAVY: 'Heavy traffic',
  SEVERE: 'Severe traffic'
};

async function fetchFastestRoute(pickup, dropoff, rideId, signal) {
  const res = await fetch(`${API_BASE}/api/routes/fastest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pickup, dropoff, alternatives: 3, rideId }),
    signal
  });
  if (!res.ok) throw new Error(`Routing API HTTP ${res.status}`);
  const json = await res.json();
  if (!json.success || !json.data) throw new Error(json.error || 'No route returned');
  return json.data;
}

// Instant route for a ride that was already routed at dispatch time.
async function fetchRideRoute(rideId, signal) {
  try {
    const res = await fetch(`${API_BASE}/api/routes/rides/${rideId}`, { signal });
    if (!res.ok) return null;
    const json = await res.json();
    return json.success ? json.data : null;
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    return null;
  }
}

function straightLineRoute(pickup, dropoff) {
  const km =
    Math.hypot((dropoff.lat - pickup.lat) * 111, (dropoff.lng - pickup.lng) * 111 * Math.cos((pickup.lat * Math.PI) / 180));
  return {
    approximate: true,
    traffic: null,
    primary: {
      coordinates: [
        [pickup.lat, pickup.lng],
        [dropoff.lat, dropoff.lng]
      ],
      distanceKm: Math.round(km * 10) / 10,
      durationMin: null,
      trafficLevel: null,
      trafficColor: '#94A3B8',
      segments: []
    },
    alternatives: []
  };
}

// Custom Driver Car DivIcon
const driverCarIcon = L.divIcon({
  className: 'custom-driver-marker',
  html: `
    <div style="
      width: 40px;
      height: 40px;
      background: #10B981;
      border-radius: 50%;
      border: 3px solid #0E131F;
      box-shadow: 0 4px 14px rgba(16, 185, 129, 0.6);
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
    ">
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#0E131F" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
        <path d="M19 17h2c.6 0 1-.4 1-1v-3c0-.9-.7-1.7-1.5-1.9C18.7 10.6 16 10 16 10s-1.3-1.4-2.2-2.3c-.5-.4-1.1-.7-1.8-.7H5c-.6 0-1.1.4-1.4.9l-1.5 2.8C2.1 10.7 2 10.8 2 11v5c0 .6.4 1 1 1h2"/>
        <circle cx="7" cy="17" r="2"/>
        <path d="M9 17h6"/>
        <circle cx="17" cy="17" r="2"/>
      </svg>
    </div>
  `,
  iconSize: [40, 40],
  iconAnchor: [20, 20]
});

// Custom Pickup Icon
const pickupIcon = L.divIcon({
  className: 'custom-pickup-marker',
  html: `
    <div style="
      width: 26px;
      height: 26px;
      background: #FFD428;
      border: 3px solid #0E131F;
      border-radius: 50%;
      box-shadow: 0 0 0 6px rgba(255, 212, 40, 0.35);
      display: flex;
      align-items: center;
      justify-content: center;
    ">
      <div style="width: 8px; height: 8px; border-radius: 50%; background: #0E131F;"></div>
    </div>
  `,
  iconSize: [26, 26],
  iconAnchor: [13, 13]
});

// Custom Dropoff Icon
const dropoffIcon = L.divIcon({
  className: 'custom-dropoff-marker',
  html: `
    <div style="
      width: 32px;
      height: 32px;
      background: #EF4444;
      border-radius: 50% 50% 50% 0;
      transform: rotate(-45deg);
      display: flex;
      align-items: center;
      justify-content: center;
      border: 2px solid #FFFFFF;
      box-shadow: 0 4px 12px rgba(239, 68, 68, 0.6);
    ">
      <div style="width: 10px; height: 10px; background: #FFFFFF; border-radius: 50%; transform: rotate(45deg);"></div>
    </div>
  `,
  iconSize: [32, 32],
  iconAnchor: [16, 32]
});

// Recenter Map Hook
const RecenterMap = ({ center }) => {
  const map = useMap();
  useEffect(() => {
    if (center && center[0] && center[1]) {
      map.setView(center, map.getZoom(), { animate: true });
    }
  }, [center, map]);
  return null;
};

// Driver Map Controller for flyTo
const MapController = ({ targetCenter }) => {
  const map = useMap();
  useEffect(() => {
    if (targetCenter && targetCenter[0] && targetCenter[1]) {
      map.flyTo(targetCenter, 15, { animate: true, duration: 1.2 });
    }
  }, [targetCenter, map]);
  return null;
};

// Auto-fit route bounds
const FitRouteBounds = ({ coordinates }) => {
  const map = useMap();
  useEffect(() => {
    if (coordinates && coordinates.length >= 2) {
      const bounds = L.latLngBounds(coordinates);
      map.fitBounds(bounds, { padding: [50, 50], animate: true, maxZoom: 16 });
    }
  }, [coordinates, map]);
  return null;
};

const LiveMap = ({ driverLocation, surgeZones = [], rideLocations = null, rideStatus = null, rideId = null }) => {
  const [route, setRoute] = useState(null);
  const [routeStatus, setRouteStatus] = useState('idle');
  const [flyTarget, setFlyTarget] = useState(null);
  const routeCoords = route?.primary?.coordinates?.length ? route.primary.coordinates : null;
  const [isLocating, setIsLocating] = useState(false);
  const center = driverLocation ? [driverLocation.lat, driverLocation.lng] : [9.0765, 7.3986];

  // Guidance is phase-aware: drive to the passenger first, then run the trip.
  const toPickup = rideStatus === 'MATCHED' || rideStatus === 'ARRIVING';
  const hasRide = Boolean(rideLocations?.pickup && rideLocations?.dropoff);
  const origin = hasRide && toPickup && driverLocation
    ? { lat: driverLocation.lat, lng: driverLocation.lng }
    : rideLocations?.pickup;
  const destination = hasRide ? (toPickup ? rideLocations.pickup : rideLocations.dropoff) : null;

  const handleGetCurrentLocation = () => {
    if (!navigator.geolocation) {
      alert('Geolocation is not supported by your browser');
      return;
    }
    setIsLocating(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { latitude, longitude } = pos.coords;
        const newCoords = [latitude, longitude];
        setFlyTarget(newCoords);
        setIsLocating(false);
      },
      (err) => {
        console.warn('Geolocation error:', err.message);
        alert('Could not retrieve current location.');
        setIsLocating(false);
      },
      { enableHighAccuracy: true, timeout: 10000 }
    );
  };

  // Fetch the fastest traffic-aware road route for the current leg.
  // Depend on the coordinates (not object identity) so a parent re-render
  // does not wipe or refetch the displayed route, and abort stale requests.
  const legKey = hasRide
    ? `${rideId || ''}:${toPickup ? 'pickup' : 'trip'}:${origin?.lat},${origin?.lng}->${destination?.lat},${destination?.lng}`
    : '';

  useEffect(() => {
    if (!hasRide || !origin || !destination) {
      setRoute(null);
      setRouteStatus('idle');
      return undefined;
    }

    const controller = new AbortController();
    let cancelled = false;
    setRoute(null);
    setRouteStatus('loading');

    (async () => {
      const cached = rideId && !toPickup ? await fetchRideRoute(rideId, controller.signal) : null;
      return cached || fetchFastestRoute(origin, destination, rideId && !toPickup ? rideId : null, controller.signal);
    })()
      .then((data) => {
        if (cancelled) return;
        setRoute(data);
        setRouteStatus('ready');
      })
      .catch((err) => {
        if (cancelled || err.name === 'AbortError') return;
        console.warn('Fastest route unavailable, using straight-line estimate:', err.message);
        setRoute(straightLineRoute(origin, destination));
        setRouteStatus('fallback');
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [legKey]);

  return (
    <div style={{ height: '320px', width: '100%', borderRadius: '16px', overflow: 'hidden', position: 'relative', border: '1px solid rgba(255, 255, 255, 0.1)' }}>
      <MapContainer 
        center={center} 
        zoom={14} 
        zoomControl={false} 
        style={{ height: '100%', width: '100%' }}
      >
        <TileLayer
          url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
          attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
        />

        {!routeCoords && <RecenterMap center={center} />}
        {routeCoords && <FitRouteBounds coordinates={routeCoords} />}
        <MapController targetCenter={flyTarget} />

        {/* Driver Location Marker */}
        {driverLocation && (
          <Marker position={[driverLocation.lat, driverLocation.lng]} icon={driverCarIcon}>
            <Popup>
              <div style={{ color: '#0E131F', fontWeight: 'bold', fontSize: '12px' }}>
                🚕 Your Vehicle Location
              </div>
            </Popup>
          </Marker>
        )}

        {/* Surge Zone Indicators */}
        {surgeZones.map((zone, idx) => (
          <Circle
            key={idx}
            center={[zone.lat || 9.0765, zone.lng || 7.3986]}
            radius={zone.radius || 1200}
            pathOptions={{
              color: zone.multiplier > 1.4 ? '#EF4444' : '#F59E0B',
              fillColor: zone.multiplier > 1.4 ? 'rgba(239, 68, 68, 0.25)' : 'rgba(245, 158, 11, 0.25)',
              fillOpacity: 0.5,
              weight: 2
            }}
          >
            <Popup>
              <div style={{ color: '#0E131F', fontSize: '12px' }}>
                <strong style={{ display: 'block' }}>⚡ {zone.name}</strong>
                <span>Surge Multiplier: {zone.multiplier}x</span>
              </div>
            </Popup>
          </Circle>
        ))}

        {/* Ride Pickup/Dropoff Markers & Route */}
        {rideLocations && (
          <>
            {rideLocations.pickup && (
              <Marker position={[rideLocations.pickup.lat, rideLocations.pickup.lng]} icon={pickupIcon}>
                <Popup>
                  <div style={{ color: '#0E131F', fontSize: '12px' }}>
                    <strong>📍 Pickup</strong><br />{rideLocations.pickupAddress}
                  </div>
                </Popup>
              </Marker>
            )}
            {rideLocations.dropoff && (
              <Marker position={[rideLocations.dropoff.lat, rideLocations.dropoff.lng]} icon={dropoffIcon}>
                <Popup>
                  <div style={{ color: '#0E131F', fontSize: '12px' }}>
                    <strong>🏁 Destination</strong><br />{rideLocations.dropoffAddress}
                  </div>
                </Popup>
              </Marker>
            )}
            {route?.primary && (
              <>
                {/* Slower alternatives drawn first so the winner stays on top */}
                {route.alternatives?.map((alt, idx) => (
                  <Polyline
                    key={`alt-${idx}`}
                    positions={alt.coordinates}
                    color="#94A3B8"
                    weight={3}
                    opacity={0.4}
                    dashArray="2 8"
                  />
                ))}

                {/* Dark casing under the traffic-coloured winner */}
                <Polyline
                  positions={route.primary.coordinates}
                  color="#0E131F"
                  weight={9}
                  opacity={0.55}
                />

                {route.primary.segments?.length > 0 ? (
                  route.primary.segments.map((seg, idx) => (
                    <Polyline
                      key={`seg-${idx}`}
                      positions={seg.coordinates}
                      color={seg.color}
                      weight={5}
                      opacity={0.95}
                    />
                  ))
                ) : (
                  <Polyline
                    positions={route.primary.coordinates}
                    color={route.approximate ? '#94A3B8' : '#FFD428'}
                    weight={5}
                    opacity={0.9}
                    dashArray={route.approximate ? '6 8' : null}
                  />
                )}
              </>
            )}
          </>
        )}
      </MapContainer>

      {/* Driver Current Location Button */}
      <button
        onClick={handleGetCurrentLocation}
        title="Move to current location"
        style={{
          position: 'absolute',
          right: '12px',
          bottom: '12px',
          zIndex: 1000,
          width: '38px',
          height: '38px',
          borderRadius: '50%',
          background: 'rgba(10, 15, 30, 0.92)',
          backdropFilter: 'blur(8px)',
          border: '1.5px solid rgba(16, 185, 129, 0.5)',
          color: isLocating ? '#FFD428' : 'var(--accent-primary)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          cursor: 'pointer',
          boxShadow: '0 4px 14px rgba(0,0,0,0.5)'
        }}
      >
        <LocateFixed size={18} className={isLocating ? 'spin' : ''} />
      </button>

      {/* Route Info Badge for Driver */}
      {routeStatus === 'loading' && (
        <div style={{
          position: 'absolute',
          top: '12px',
          left: '50%',
          transform: 'translateX(-50%)',
          zIndex: 1000,
          background: 'rgba(14, 19, 31, 0.92)',
          border: '1px solid rgba(255, 212, 40, 0.4)',
          borderRadius: '20px',
          padding: '6px 16px',
          fontSize: '12px',
          fontWeight: '700',
          color: '#FFD428',
          whiteSpace: 'nowrap'
        }}>
          🧭 Finding fastest route{toPickup ? ' to pickup' : ''}…
        </div>
      )}

      {route?.primary && (
        <div style={{
          position: 'absolute',
          top: '12px',
          left: '50%',
          transform: 'translateX(-50%)',
          zIndex: 1000,
          background: 'rgba(14, 19, 31, 0.92)',
          backdropFilter: 'blur(10px)',
          border: '1px solid rgba(255, 212, 40, 0.4)',
          borderRadius: '20px',
          padding: '6px 16px',
          display: 'flex',
          alignItems: 'center',
          gap: '12px',
          fontSize: '12px',
          fontWeight: '700',
          color: '#FFFFFF',
          boxShadow: '0 4px 16px rgba(0,0,0,0.5)',
          whiteSpace: 'nowrap'
        }}>
          <span style={{ color: '#94A3B8' }}>{toPickup ? '➜ Pickup' : '➜ Dropoff'}</span>
          <span style={{ width: '1px', height: '12px', background: 'rgba(255,255,255,0.2)' }} />
          <span>🛣️ <span style={{ color: '#FFD428' }}>{route.primary.distanceKm} km</span></span>
          {route.primary.durationMin != null && (
            <>
              <span style={{ width: '1px', height: '12px', background: 'rgba(255,255,255,0.2)' }} />
              <span>⏱ <span style={{ color: '#10B981' }}>~{route.primary.durationMin} min</span></span>
            </>
          )}
          <span style={{ width: '1px', height: '12px', background: 'rgba(255,255,255,0.2)' }} />
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
            <span
              style={{
                width: '8px',
                height: '8px',
                borderRadius: '50%',
                background: route.approximate ? '#94A3B8' : route.primary.trafficColor || '#F59E0B'
              }}
            />
            {route.approximate
              ? 'Approx. route'
              : TRAFFIC_LABEL[route.primary.trafficLevel] || 'Live traffic'}
          </span>
        </div>
      )}
    </div>
  );
};

export default LiveMap;
