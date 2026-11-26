// RouteIQ — door-to-door planning OUTSIDE the GO Transit network.
//
// The main planner (findRoutes in app.js) is built around GO stations: every
// option is "get to a GO stop, then ride GO". That's meaningless for someone in
// San Francisco or anywhere else in the US — the nearest GO stop is thousands of
// km away, so every option was either dropped or a multi-day drive to Ontario.
//
// When either end of the trip is outside the GO area, findRoutes hands off to
// buildDirectRoutes() here instead, which plans origin -> destination directly:
//   - Walk / Bike / Drive via the same keyless OSRM router the app already uses
//   - Real public-transit itineraries via Transitous (https://transitous.org), a
//     free, keyless, CORS-enabled MOTIS planner fed by worldwide GTFS (Muni,
//     BART, Caltrain, AC Transit, MTA, CTA, …).
//
// Routes produced here carry `direct: true`; app.js / agent-flow.js /
// navigation.js check that flag to skip GO-only UI (bus schedule, GO fares,
// Metrolinx alerts) and to draw the multi-leg transit line on the map.
//
// Relies on globals from app.js: getDirections, goTransitService, CONFIG, L,
// MAX_ACTIVE_ACCESS_MIN, PEAK_DELAY_FACTOR, overlapsPeak, tripWindowMinutes,
// nowMinutes, hhmmToMin, minToHhmm, humanMinutes, leaveByIsReachable,
// unreachableLeaveByPhrase, clearPlanAlerts, addAlert, destinationPlace,
// ARRIVAL_BUFFER.

// A trip counts as "GO" when both ends are within this distance of a GO hub.
// 120 km keeps the existing GO flow for every GTA/Hamilton/KW/Guelph/London
// trip, while Kingston, Ottawa, the US, etc. are planned door-to-door.
const GO_AREA_RADIUS_M = 120000;

const TRANSITOUS_PLAN_URL = "https://api.transitous.org/api/v5/plan";
const TRANSIT_TIMEOUT_MS = 15000;
const MAX_TRANSIT_OPTIONS = 2;

// Leg modes that are NOT a ride on a public-transit vehicle.
const NON_TRANSIT_LEG_MODES = new Set([
  "WALK",
  "BIKE",
  "CAR",
  "CAR_PARKING",
  "CAR_DROPOFF",
  "RENTAL",
  "FLEX",
  "ODM",
]);

function nearestGoStationMeters(latlng) {
  if (!latlng) return Infinity;
  let best = Infinity;
  for (const s of CONFIG.GO_TRANSIT_STATIONS) {
    const d = latlng.distanceTo(L.latLng(s.lat, s.lng));
    if (d < best) best = d;
  }
  return best;
}

function isInGoArea(latlng) {
  return nearestGoStationMeters(latlng) <= GO_AREA_RADIUS_M;
}

// Plan door-to-door whenever GO can't sensibly serve one of the endpoints.
function shouldPlanDirect(origin, destination) {
  return !isInGoArea(origin) || !isInGoArea(destination);
}

// Google/OTP encoded polyline -> [[lat, lng], …]. Transitous uses precision 6.
function decodePolyline(str, precision = 6) {
  if (!str) return [];
  const factor = Math.pow(10, precision);
  const out = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  while (index < str.length) {
    for (const which of [0, 1]) {
      let result = 0;
      let shift = 0;
      let byte;
      do {
        byte = str.charCodeAt(index++) - 63;
        result |= (byte & 0x1f) << shift;
        shift += 5;
      } while (byte >= 0x20 && index < str.length);
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (which === 0) lat += delta;
      else lng += delta;
    }
    out.push([lat / factor, lng / factor]);
  }
  return out;
}

function polylineMeters(pts) {
  let m = 0;
  for (let i = 1; i < pts.length; i++) {
    m += L.latLng(pts[i - 1]).distanceTo(L.latLng(pts[i]));
  }
  return m;
}

// "14:46" in the trip's own time zone (a SF trip shows SF times even if the
// browser is somewhere else). Falls back to the browser's zone.
function fmtClock(date, tz) {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZone: tz || undefined,
    }).format(date);
  } catch (e) {
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  }
}

// Agency colours are tuned for white maps — near-black lines vanish on ours.
function visibleLineColor(hex) {
  const fallback = "#6ea8fe";
  if (!hex || !/^[0-9a-f]{6}$/i.test(hex)) return fallback;
  const n = parseInt(hex, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  return luminance < 0.25 ? fallback : `#${hex}`;
}

function destinationShortName() {
  return (
    (destinationPlace?.formatted_address || "").split(",")[0].trim() ||
    "your destination"
  );
}

// The destination doubles as the route's "station" so code that only needs a
// name + coordinates (map markers, navigation, AI context) keeps working. Empty
// code = not a GO stop (keeps it out of the gamification station count).
function destinationAsStation(destination) {
  return {
    name: destinationShortName(),
    code: "",
    lat: destination.lat,
    lng: destination.lng,
    type: "Destination",
  };
}

// The departure the user asked for in chat ("leave in 30 min"), if any.
function pickerDepartMin() {
  try {
    if (typeof tripPicker !== "undefined" && tripPicker?.departAt) {
      return hhmmToMin(tripPicker.departAt);
    }
  } catch (e) {}
  return null;
}

// Minutes-past-midnight today -> Date; rolls to tomorrow if already past.
function dateForMinutes(min) {
  const d = new Date();
  d.setHours(Math.floor(min / 60), min % 60, 0, 0);
  if (d.getTime() < Date.now() - 60000) d.setDate(d.getDate() + 1);
  return d;
}

// Minutes a zone is ahead of UTC at `date` (e.g. -480 for San Francisco in winter).
function tzOffsetMin(tz, date) {
  try {
    const wall = new Date(date.toLocaleString("en-US", { timeZone: tz }));
    const utc = new Date(date.toLocaleString("en-US", { timeZone: "UTC" }));
    return Math.round((wall - utc) / 60000);
  } catch (e) {
    return -date.getTimezoneOffset();
  }
}

async function requestTransit(params) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TRANSIT_TIMEOUT_MS);
  try {
    const res = await fetch(`${TRANSITOUS_PLAN_URL}?${params}`, {
      signal: ctrl.signal,
    });
    if (!res.ok) return [];
    const data = await res.json();
    return (data.itineraries || []).filter((it) =>
      (it.legs || []).some((l) => !NON_TRANSIT_LEG_MODES.has(l.mode)),
    );
  } catch (err) {
    console.warn("Transit planner unavailable:", err.message);
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTransitItineraries(origin, destination, arrivalMin, departMin) {
  const params = new URLSearchParams({
    fromPlace: `${origin.lat},${origin.lng}`,
    toPlace: `${destination.lat},${destination.lng}`,
    numItineraries: "4",
  });
  let when = null;
  if (Number.isFinite(arrivalMin)) {
    when = dateForMinutes(arrivalMin - ARRIVAL_BUFFER);
    params.set("arriveBy", "true");
  } else if (Number.isFinite(departMin)) {
    when = dateForMinutes(departMin);
  }
  if (when) params.set("time", when.toISOString());

  let its = await requestTransit(params);

  // "Arrive by 08:00" means 08:00 where the trip happens. The first request
  // used the browser's zone; if the trip is in another zone (planning a SF trip
  // from Toronto), shift to the trip's own clock and ask again.
  if (when && its.length) {
    const tripTz = its[0].legs?.find((l) => l.from?.tz)?.from.tz;
    const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tripTz && tripTz !== browserTz) {
      const shift = tzOffsetMin(tripTz, when) - tzOffsetMin(browserTz, when);
      if (shift) {
        params.set("time", new Date(when.getTime() - shift * 60000).toISOString());
        const shifted = await requestTransit(params);
        if (shifted.length) its = shifted;
      }
    }
  }
  return its;
}

function itineraryToRoute(it, index, station) {
  const legs = (it.legs || []).map((l) => {
    const geometry = decodePolyline(
      l.legGeometry?.points,
      Number(l.legGeometry?.precision) || 6,
    );
    const transit = !NON_TRANSIT_LEG_MODES.has(l.mode);
    return {
      mode: l.mode,
      transit,
      line: l.routeShortName || l.displayName || l.routeLongName || l.mode,
      headsign: l.headsign || "",
      agency: l.agencyName || "",
      color: transit ? visibleLineColor(l.routeColor) : "#a6a2d4",
      from: l.from?.name === "START" ? "your start" : l.from?.name || "",
      to: l.to?.name === "END" ? destinationShortName() : l.to?.name || "",
      start: new Date(l.startTime),
      end: new Date(l.endTime),
      tz: l.from?.tz || l.to?.tz || null,
      meters: Number.isFinite(l.distance) ? l.distance : polylineMeters(geometry),
      realTime: !!l.realTime,
      geometry,
    };
  });

  const rides = legs.filter((l) => l.transit);
  const first = rides[0];
  const tz = first?.tz || legs[0]?.tz || null;
  const start = new Date(it.startTime);
  const end = new Date(it.endTime);
  const durationMin = Math.max(1, Math.round((end - start) / 60000));

  const walkKm = legs.filter((l) => !l.transit).reduce((s, l) => s + l.meters, 0) / 1000;
  const rideKm = rides.reduce((s, l) => s + l.meters, 0) / 1000;
  const totalKm = walkKm + rideKm;
  const lines = rides.map((l) => l.line);
  const agencies = [...new Set(rides.map((l) => l.agency).filter(Boolean))];

  return {
    direct: true,
    key: `DIRECT-TRANSIT-${index}`,
    toStation: {
      duration: durationMin,
      distance: `${totalKm.toFixed(1)} km`,
      distanceMeters: totalKm * 1000,
      steps: [],
      geometry: legs.flatMap((l) => l.geometry),
    },
    fromStation: null,
    goTransitData: null,
    station,
    transitLegs: legs,
    lines,
    agencies,
    tz,
    leaveAt: start,
    arriveAt: end,
    boardAt: first ? first.start : start,
    // Cards label this "Leave" — the time to set off, not the boarding time.
    busTime: fmtClock(start, tz),
    schedule: [],
    isLive: legs.some((l) => l.realTime),
    travelMode: "TRANSIT",
    totalDuration: durationMin,
    totalKm,
    peak: false,
    traffic: "low",
    summary: `Transit ${lines.join(" → ")} to ${station.name} • leave ${fmtClock(start, tz)}, arrive ${fmtClock(end, tz)}`,
    co2: goTransitService.calculateJourneyCO2Savings(walkKm, rideKm, "WALKING"),
  };
}

// Build every door-to-door option. Pushes nothing (returns []) when nothing
// routable was found; the caller shows the "No Routes Found" alert.
async function buildDirectRoutes(origin, destination, selectedMode, plannedArrivalMin) {
  const station = destinationAsStation(destination);
  const departMin = pickerDepartMin();
  const out = [];

  const [roadRoutes, itineraries] = await Promise.all([
    Promise.all(
      ["WALKING", "BICYCLING", "DRIVING"].map(async (mode) => ({
        mode,
        r: await getDirections(origin, destination, mode),
      })),
    ),
    fetchTransitItineraries(origin, destination, plannedArrivalMin, departMin),
  ]);

  for (const { mode, r } of roadRoutes) {
    if (!r) continue;
    if ((mode === "WALKING" || mode === "BICYCLING") && r.duration > MAX_ACTIVE_ACCESS_MIN) {
      continue;
    }
    const km = r.distanceMeters / 1000;

    const { startMin, endMin } = tripWindowMinutes(
      Number.isFinite(plannedArrivalMin) ? plannedArrivalMin : null,
      r.duration,
    );
    const peak = overlapsPeak(startMin, endMin);
    const factor = peak ? PEAK_DELAY_FACTOR[mode] ?? 1 : 1;
    if (factor !== 1) {
      r.freeFlowDuration = r.duration;
      r.duration = Math.max(1, Math.round(r.duration * factor));
    }

    // Leave/arrive: back-solve from the arrival target, else from the chosen
    // departure, else "now".
    let leaveMin;
    if (Number.isFinite(plannedArrivalMin)) {
      leaveMin = plannedArrivalMin - ARRIVAL_BUFFER - r.duration;
    } else if (Number.isFinite(departMin)) {
      leaveMin = departMin;
    } else {
      leaveMin = nowMinutes();
    }

    out.push({
      direct: true,
      key: `DIRECT-${mode}`,
      toStation: r,
      fromStation: null,
      goTransitData: null,
      station,
      leaveMin,
      arriveMin: leaveMin + r.duration,
      busTime:
        !Number.isFinite(plannedArrivalMin) && !Number.isFinite(departMin)
          ? "Now"
          : minToHhmm(leaveMin),
      schedule: [],
      isLive: false,
      travelMode: mode,
      totalDuration: r.duration,
      totalKm: km,
      peak,
      traffic: peak && mode === "DRIVING" ? "heavy" : "low",
      summary: `${mode} directly to ${station.name} (${r.distance})`,
      co2: goTransitService.calculateJourneyCO2Savings(km, 0, mode),
    });
  }

  itineraries
    .slice()
    .sort((a, b) => a.duration - b.duration)
    .slice(0, MAX_TRANSIT_OPTIONS)
    .forEach((it, i) => out.push(itineraryToRoute(it, i, station)));

  return out;
}

// The one-line "when to leave" instruction for a door-to-door option. Replaces
// the GO flow's recommendForArrival / calculateLeaveTime for direct routes.
function directPlanAlert(route) {
  clearPlanAlerts();
  const dest = destinationShortName();
  const arrivalField = document.getElementById("arrival-time")?.value || "";
  const target = /^\d{1,2}:\d{2}$/.test(arrivalField) ? arrivalField : null;

  if (route.transitLegs) {
    const first = route.transitLegs.find((l) => l.transit);
    const leave = fmtClock(route.leaveAt, route.tz);
    const arrive = fmtClock(route.arriveAt, route.tz);
    const ride = first
      ? `catch the ${first.line}${first.headsign ? ` toward ${first.headsign}` : ""} at ${first.from} (${fmtClock(first.start, route.tz)})`
      : "take transit";
    const late = target && hhmmToMin(arrive) > hhmmToMin(target);
    addAlert(
      late ? "warning" : "info",
      late ? `Arrives after ${target}` : `Leave by ${leave}`,
      `Leave at ${leave}, ${ride}, and reach ${dest} around ${arrive}` +
        (route.lines.length > 1 ? ` (${route.lines.join(" → ")}).` : "."),
      "plan",
    );
    return;
  }

  const modeDef = CONFIG.TRAVEL_MODES.find((m) => m.value === route.travelMode);
  const verb = (modeDef ? modeDef.label : route.travelMode).toLowerCase();

  if (route.busTime === "Now") {
    addAlert(
      "info",
      `Arrive around ${minToHhmm(route.arriveMin)}`,
      `${verb.charAt(0).toUpperCase() + verb.slice(1)} ${humanMinutes(route.totalDuration)} to ${dest} if you leave now.`,
      "plan",
    );
    return;
  }

  if (!leaveByIsReachable(route.leaveMin)) {
    addAlert(
      "warning",
      target ? `Can't make ${target} by ${verb}` : "That departure has passed",
      `The ${verb} takes ${humanMinutes(route.totalDuration)}, so ${unreachableLeaveByPhrase(route.leaveMin)}. Try a faster option.`,
      "plan",
    );
    return;
  }

  addAlert(
    "info",
    `Leave by ${minToHhmm(route.leaveMin)}`,
    `${verb.charAt(0).toUpperCase() + verb.slice(1)} ${humanMinutes(route.totalDuration)} and reach ${dest} around ${minToHhmm(route.arriveMin)}` +
      (target ? ` — ${ARRIVAL_BUFFER} min before ${target}.` : "."),
    "plan",
  );
}

// Map drawing for door-to-door options: walk legs dashed, each transit ride in
// its line colour, with a marker where you board each vehicle.
function drawDirectRoute(route) {
  const modeDef =
    CONFIG.TRAVEL_MODES.find((m) => m.value === route.travelMode) ||
    CONFIG.TRAVEL_MODES[0];
  const layers = [];
  const allPts = [];
  const dot = (pt, color, label, radius = 7) =>
    L.circleMarker(pt, {
      radius,
      color: "#0b0d14",
      weight: 3,
      fillColor: color,
      fillOpacity: 1,
    }).bindTooltip(label);

  if (route.transitLegs) {
    route.transitLegs.forEach((leg) => {
      if (!leg.geometry.length) return;
      allPts.push(...leg.geometry);
      layers.push(
        L.polyline(leg.geometry, {
          color: leg.color,
          weight: leg.transit ? 6 : 4,
          opacity: 0.95,
          lineCap: "round",
          lineJoin: "round",
          dashArray: leg.transit ? undefined : "2 10",
        }).bindTooltip(
          leg.transit
            ? `${leg.line}${leg.headsign ? ` → ${leg.headsign}` : ""}${leg.agency ? ` · ${leg.agency}` : ""}`
            : `Walk to ${leg.to}`,
          { sticky: true },
        ),
      );
      if (leg.transit) {
        layers.push(
          dot(
            leg.geometry[0],
            leg.color,
            `Board ${leg.line} at ${leg.from} · ${fmtClock(leg.start, leg.tz)}`,
            6,
          ),
        );
      }
    });
  } else if (route.toStation?.geometry?.length) {
    allPts.push(...route.toStation.geometry);
    layers.push(
      L.polyline(route.toStation.geometry, {
        color: modeDef.color || "#8257e6",
        weight: 5,
        opacity: 0.95,
        lineCap: "round",
        lineJoin: "round",
      }).bindTooltip(`${modeDef.label} to ${route.station.name}`, { sticky: true }),
    );
  }

  const startPt = allPts[0] || (currentLocation && [currentLocation.lat, currentLocation.lng]);
  if (startPt) layers.push(dot(startPt, "#7c74ff", "Start"));
  layers.push(dot([route.station.lat, route.station.lng], "#f0637a", `Destination · ${route.station.name}`));

  routeLayer = L.layerGroup(layers).addTo(map);
  if (allPts.length) map.fitBounds(L.latLngBounds(allPts), { padding: [60, 60] });

  // Legend
  let el = document.getElementById("route-legend");
  if (!el) {
    el = document.createElement("div");
    el.id = "route-legend";
    el.className = "route-legend";
    (document.querySelector(".map-container") || document.body).appendChild(el);
  }
  const esc = typeof escapeHtml === "function" ? escapeHtml : (s) => s;
  const rows = [];
  if (route.transitLegs) {
    rows.push(`<div class="rl-row"><span class="rl-swatch rl-dash" style="background:#a6a2d4"></span>Walk</div>`);
    const seen = new Set();
    route.transitLegs
      .filter((l) => l.transit && !seen.has(l.line) && seen.add(l.line))
      .forEach((l) =>
        rows.push(
          `<div class="rl-row"><span class="rl-swatch" style="background:${l.color}"></span>${esc(l.line)}${l.agency ? ` · ${esc(l.agency)}` : ""}</div>`,
        ),
      );
  } else {
    rows.push(
      `<div class="rl-row"><span class="rl-swatch" style="background:${modeDef.color}"></span>${modeDef.label} to destination</div>`,
    );
  }
  el.innerHTML = rows.join("");
  el.style.display = "block";
}

// Short chat summary of the selected door-to-door option (agent-flow.js).
function directTripSummary(route) {
  const dest = destinationShortName();
  if (route.transitLegs) {
    return `Best transit option: ${route.lines.join(" → ")} — leave at ${fmtClock(route.leaveAt, route.tz)}, arrive ${dest} around ${fmtClock(route.arriveAt, route.tz)} (${humanMinutes(route.totalDuration)}). The other cards compare walking, biking and driving.`;
  }
  const label = (CONFIG.TRAVEL_MODES.find((m) => m.value === route.travelMode)?.label || route.travelMode).toLowerCase();
  return `Fastest way there: ${label}, about ${humanMinutes(route.totalDuration)} to ${dest}. Check the cards on the left for the other options.`;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { decodePolyline, visibleLineColor };
}
