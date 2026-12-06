// Driver Dispatch and Safety SOS Service
import { INITIAL_DRIVERS, INITIAL_RIDES, INITIAL_KYC_DOCS } from '../data/mockStore.js';
import { calculateDistance } from './fareService.js';
import { computeCarpoolSplit } from './carpoolService.js';

let drivers = [...INITIAL_DRIVERS];
let rides = [...INITIAL_RIDES];
let kycDocs = [...INITIAL_KYC_DOCS];
let pendingCarpoolRequests = [];

export function getDrivers() {
  return drivers;
}

export function getRides() {
  return rides;
}

export function getKycDocs() {
  return kycDocs;
}

// How long a dispatched offer holds its driver. Matches the driver app's offer
// window with headroom; a reservation that outlives it is treated as expired.
const OFFER_RESERVATION_MS = 45 * 1000;

// Nobody answered the offer in time: cancel the ride so the rider is told,
// and hand the driver back to the pool. The rider must never be left waiting
// on a driver who never accepted.
function expireOffer(ride) {
  ride.status = 'CANCELLED';
  ride.cancelledReason = 'OFFER_EXPIRED';
  const driver = drivers.find(d => d.id === ride.driverId);
  releaseDriverReservation(driver, ride.id);
  return ride;
}

function isOfferExpired(ride, now = Date.now()) {
  return !!ride.reservedUntil && now > new Date(ride.reservedUntil).getTime();
}

// A driver stays AVAILABLE while an offer is open, so they need an explicit
// reservation to avoid being offered a second ride before they answer this one.
// The reservation rides on the dispatched ride, and lapses with it.
function activeReservation(driver) {
  if (!driver.reservedRideId) return null;
  const ride = rides.find(r => r.id === driver.reservedRideId);
  if (!ride || !['MATCHED', 'ARRIVING'].includes(ride.status)) {
    driver.reservedRideId = null;
    return null;
  }
  if (isOfferExpired(ride)) {
    expireOffer(ride);
    return null;
  }
  return ride;
}

// Server-side sweep for offers that timed out while no driver app was open to
// decline them. Safe to call as often as needed; returns rides that expired.
export function sweepExpiredOffers(now = Date.now()) {
  const expired = [];
  for (const ride of rides) {
    if (ride.status !== 'MATCHED' || !isOfferExpired(ride, now)) continue;
    expired.push(expireOffer(ride));
  }
  return expired;
}

function reserveDriverForRide(driver, ride) {
  if (!driver || !ride) return;
  driver.reservedRideId = ride.id;
  ride.reservedUntil = new Date(Date.now() + OFFER_RESERVATION_MS).toISOString();
}

function releaseDriverReservation(driver, rideId) {
  if (driver && driver.reservedRideId === rideId) driver.reservedRideId = null;
}

// Pick a driver for a new offer without ever stealing one who already holds an
// open offer (the plain driver fallback used to double-dispatch the same driver).
function pickDriver(nearby) {
  return (
    nearby[0] ||
    drivers.find(d => d.status === 'AVAILABLE' && d.kycStatus === 'VERIFIED' && !activeReservation(d)) ||
    null
  );
}

export function findNearbyDrivers(pickupCoords, vehicleType = 'standard', radiusKm = 8) {
  return drivers.filter(driver => {
    if (driver.status !== 'AVAILABLE' || driver.kycStatus !== 'VERIFIED') return false;
    // Already holding an open offer for another ride.
    if (activeReservation(driver)) return false;
    if (vehicleType && driver.type !== vehicleType && vehicleType !== 'standard') return false;
    
    const dist = calculateDistance(
      pickupCoords.lat, pickupCoords.lng,
      driver.location.lat, driver.location.lng
    );
    return dist <= radiusKm;
  }).sort((a, b) => {
    const distA = calculateDistance(pickupCoords.lat, pickupCoords.lng, a.location.lat, a.location.lng);
    const distB = calculateDistance(pickupCoords.lat, pickupCoords.lng, b.location.lat, b.location.lng);
    return distA - distB;
  });
}

export function bookRide(rideData) {
  if (rideData.isCarpool) {
    // Check pending queue for a match
    for (let i = 0; i < pendingCarpoolRequests.length; i++) {
      const waitingPartner = pendingCarpoolRequests[i];
      const splitResult = computeCarpoolSplit(waitingPartner, rideData);
      
      if (splitResult.isCompatible) {
        // Match found! Remove from queue
        pendingCarpoolRequests.splice(i, 1);
        
        // Find driver
        const nearby = findNearbyDrivers(rideData.pickupCoords, rideData.vehicleType);
        const assignedDriver = pickDriver(nearby);
        
        const ride1 = createRideRecord(waitingPartner, splitResult.passenger1.carpoolFare, assignedDriver, rideData.passengerName || 'Matched Commuter');
        const ride2 = createRideRecord(rideData, splitResult.passenger2.carpoolFare, assignedDriver, waitingPartner.passengerName || 'Matched Commuter');
        
        rides.unshift(ride1, ride2);

        // Driver stays AVAILABLE but is reserved for the matched carpool so no
        // other booking can be dispatched to them while the offer is open.
        reserveDriverForRide(assignedDriver, ride1);
        ride2.reservedUntil = ride1.reservedUntil;

        return { 
          status: 'CARPOOL_MATCHED',
          rides: [ride1, ride2], 
          assignedDriver 
        };
      }
    }
    
    // No match found, add to queue
    const queueData = { ...rideData, id: `req_${Date.now().toString().slice(-4)}` };
    pendingCarpoolRequests.push(queueData);
    return { status: 'WAITING_FOR_MATCH', request: queueData };
  } else {
    // Solo ride
    const nearby = findNearbyDrivers(rideData.pickupCoords, rideData.vehicleType);
    const assignedDriver = pickDriver(nearby);
    
    const newRide = createRideRecord(rideData, rideData.fare, assignedDriver, null);
    
    rides.unshift(newRide);

    // Driver stays AVAILABLE until the offer is accepted (status ARRIVING/IN_PROGRESS),
    // but the ride reserves them so they cannot be double-dispatched.
    reserveDriverForRide(assignedDriver, newRide);

    return { status: 'MATCHED', ride: newRide, assignedDriver };
  }
}

function createRideRecord(rideData, fare, assignedDriver, carpoolPartner) {
  return {
    id: rideData.id || `ride_${Date.now().toString().slice(-4)}_${Math.floor(Math.random()*100)}`,
    passengerName: rideData.passengerName || 'Abuja Commuter',
    passengerPhone: rideData.passengerPhone || '+234 800 000 0000',
    pickupLocation: rideData.pickupLocation,
    dropoffLocation: rideData.dropoffLocation,
    pickupCoords: rideData.pickupCoords,
    dropoffCoords: rideData.dropoffCoords,
    vehicleType: rideData.vehicleType || 'standard',
    isCarpool: !!rideData.isCarpool,
    carpoolPartner: carpoolPartner,
    status: 'MATCHED',
    fare: fare,
    originalFare: rideData.originalFare || rideData.fare,
    driverId: assignedDriver ? assignedDriver.id : null,
    driverName: assignedDriver ? assignedDriver.name : 'Pending Driver',
    driverPhone: assignedDriver ? assignedDriver.phone : '',
    driverVehicle: assignedDriver ? assignedDriver.vehicle : '',
    qrCode: `ABJ-QR-${Math.floor(1000 + Math.random() * 9000)}`,
    paymentMethod: rideData.paymentMethod || 'Paystack',
    createdAt: new Date().toISOString()
  };
}

export function updateRideStatus(rideId, status, driverId = null) {
  const ride = rides.find(r => r.id === rideId);
  if (ride) {
    ride.status = status;
    // Claim the ride for the driver who accepted it so it stays on their map
    if (driverId) ride.driverId = driverId;

    const driver = drivers.find(d => d.id === ride.driverId);
    if (driver) {
      // Accepting (arriving/in progress) is what takes a driver off the market.
      if (status === 'ARRIVING' || status === 'IN_PROGRESS') {
        driver.status = 'BUSY';
        releaseDriverReservation(driver, ride.id);
      }
      if (status === 'COMPLETED' || status === 'CANCELLED') {
        driver.status = 'AVAILABLE';
        releaseDriverReservation(driver, ride.id);
        if (status === 'COMPLETED') {
          driver.walletBalance += Math.round(ride.fare * 0.85);
          driver.tripsCompleted += 1;
        }
      }
    }
  }
  return ride;
}

// Declining or letting an offer expire releases the ride and the driver,
// instead of leaving a MATCHED ghost trip pinned to the driver.
export function declineRide(rideId, driverId = null) {
  const ride = rides.find(r => r.id === rideId);
  if (!ride) throw new Error('Ride not found');
  if (!['MATCHED', 'ARRIVING'].includes(ride.status)) {
    throw new Error(`Cannot decline a ${ride.status} ride`);
  }
  if (driverId && ride.driverId && ride.driverId !== driverId) {
    throw new Error('Ride is assigned to another driver');
  }

  ride.status = 'CANCELLED';
  const driver = drivers.find(d => d.id === ride.driverId);
  if (driver) {
    driver.status = 'AVAILABLE';
    releaseDriverReservation(driver, ride.id);
  }
  return ride;
}

export function submitKyc(driverId, kycData) {
  const driver = drivers.find(d => d.id === driverId);
  if (!driver) throw new Error('Driver not found');

  const newKyc = {
    driverId,
    driverName: driver.name,
    submittedAt: new Date().toISOString(),
    status: 'PENDING',
    ...kycData
  };

  // Replace or add to kyc docs
  const existingIdx = kycDocs.findIndex(k => k.driverId === driverId);
  if (existingIdx >= 0) {
    kycDocs[existingIdx] = newKyc;
  } else {
    kycDocs.push(newKyc);
  }

  driver.kycStatus = 'SUBMITTED';
  driver.status = 'PENDING_APPROVAL';

  return newKyc;
}

export function approveDriverKyc(driverId) {
  const driver = drivers.find(d => d.id === driverId);
  const kyc = kycDocs.find(k => k.driverId === driverId);
  if (driver) {
    driver.kycStatus = 'VERIFIED';
    driver.status = 'AVAILABLE';
  }
  if (kyc) {
    kyc.status = 'APPROVED';
  }
  return { driver, kyc };
}
