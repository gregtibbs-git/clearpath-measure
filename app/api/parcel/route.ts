import { NextResponse } from "next/server";

type GeoJSONGeometry =
  | { type: "Polygon"; coordinates: number[][][] }
  | { type: "MultiPolygon"; coordinates: number[][][][] }
  | { type: string; coordinates: unknown };

function jsonOk(body: unknown) {
  return NextResponse.json(body, {
    status: 200,
    headers: { "Cache-Control": "no-store" },
  });
}

function jsonErr(message: string, status = 500, extra?: Record<string, unknown>) {
  return NextResponse.json(
    { error: message, ...(extra || {}) },
    { status, headers: { "Cache-Control": "no-store" } }
  );
}

/**
 * Query Jefferson County LOJIC ArcGIS Identify and normalize to GeoJSON Polygon.
 */
async function fetchParcelFromLojic(lat: string, lon: string) {
  const base =
    "https://gis.lojic.org/maps/rest/services/LojicSolutions/OpenDataPVA/MapServer/identify";

  const lonNum = Number(lon);
  const latNum = Number(lat);
  const pad = 0.01;
  const minX = lonNum - pad;
  const minY = latNum - pad;
  const maxX = lonNum + pad;
  const maxY = latNum + pad;

  const params = new URLSearchParams({
    f: "pjson",
    geometry: `${lonNum},${latNum}`,
    geometryType: "esriGeometryPoint",
    sr: "4326",
    layers: "all:1",
    tolerance: "3",
    mapExtent: `${minX},${minY},${maxX},${maxY}`,
    imageDisplay: "800,600,96",
    returnGeometry: "true",
    outSR: "4326",
  });

  const url = `${base}?${params.toString()}`;

  const res = await fetch(url, { cache: "no-store" });
  const data = await res.json();

  const result = data?.results?.[0];
  const rings = result?.geometry?.rings;

  if (!Array.isArray(rings) || rings.length === 0) {
    return { found: false as const, reason: "lojic_not_found" };
  }

  // ArcGIS polygon rings in EPSG:4326 map directly to GeoJSON Polygon coordinates.
  const geometry: GeoJSONGeometry = {
    type: "Polygon",
    coordinates: rings as number[][][],
  };

  return {
    found: true as const,
    source: "lojic",
    geometry,
    properties: result?.attributes || {},
    debug: {
      lojicOutSR: result?.geometry?.spatialReference?.wkid ?? "4326",
      sampleCoord: rings?.[0]?.[0] ?? null,
    },
  };
}

function normalizeText(value: unknown) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function geometryCenter(geometry: GeoJSONGeometry): [number, number] | null {
  const pushPoint = (pt: unknown, acc: number[][]) => {
    if (!Array.isArray(pt) || pt.length < 2) return;
    const lon = Number(pt[0]);
    const lat = Number(pt[1]);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return;
    acc.push([lon, lat]);
  };

  const points: number[][] = [];
  if (geometry.type === "Polygon") {
    for (const ring of geometry.coordinates as any[]) {
      for (const pt of ring ?? []) pushPoint(pt, points);
    }
  } else if (geometry.type === "MultiPolygon") {
    for (const poly of geometry.coordinates as any[]) {
      for (const ring of poly ?? []) {
        for (const pt of ring ?? []) pushPoint(pt, points);
      }
    }
  } else {
    return null;
  }
  if (!points.length) return null;

  let minLon = points[0][0];
  let maxLon = points[0][0];
  let minLat = points[0][1];
  let maxLat = points[0][1];
  for (const [lon, lat] of points) {
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  return [(minLon + maxLon) / 2, (minLat + maxLat) / 2];
}

function extractRegridLabel(feature: any) {
  const p = feature?.properties ?? {};
  return (
    p?.address ||
    p?.full_address ||
    p?.site_address ||
    p?.address_line1 ||
    p?.line1 ||
    p?.formatted_address ||
    p?.ll_address ||
    ""
  );
}

function scoreAddressMatch(queryAddress: string, feature: any) {
  const q = normalizeText(queryAddress);
  if (!q) return 0;
  const candidate = normalizeText(extractRegridLabel(feature));
  if (!candidate) return 0;
  if (candidate === q) return 200;
  if (candidate.includes(q) || q.includes(candidate)) return 120;

  const qTokens = new Set(q.split(" ").filter(Boolean));
  const cTokens = new Set(candidate.split(" ").filter(Boolean));
  if (!qTokens.size || !cTokens.size) return 0;
  let overlap = 0;
  for (const t of qTokens) if (cTokens.has(t)) overlap++;
  const ratio = overlap / Math.max(qTokens.size, cTokens.size);
  return ratio * 100;
}

async function fetchParcelFromRegridWithMatch(lat: string, lon: string, queryAddress: string) {
  const token = process.env.REGRID_TOKEN;
  if (!token) return { found: false as const, reason: "regrid_missing_token" };

  const url = `https://app.regrid.com/api/v1/search.json?lat=${encodeURIComponent(
    lat
  )}&lon=${encodeURIComponent(lon)}&token=${encodeURIComponent(token)}`;

  const res = await fetch(url, { cache: "no-store" });
  const text = await res.text();

  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    // Regrid occasionally returns non-JSON errors.
  }

  if (!res.ok) {
    return {
      found: false as const,
      reason: "regrid_http_error",
      status: res.status,
      details: data ?? text?.slice(0, 400),
    };
  }

  if (data?.error || data?.message) {
    return {
      found: false as const,
      reason: "regrid_error_payload",
      details: data,
    };
  }

  const features = Array.isArray(data?.features) ? data.features : [];
  if (!features.length) {
    return { found: false as const, reason: "regrid_not_found" };
  }

  const qLon = Number(lon);
  const qLat = Number(lat);
  const scored = features
    .map((feature: any) => {
      const geometry: GeoJSONGeometry | undefined = feature?.geometry;
      if (!geometry) return null;
      const geomType = geometry?.type;
      if (geomType !== "Polygon" && geomType !== "MultiPolygon") return null;

      const center = geometryCenter(geometry);
      if (!center) return null;

      const dLon = center[0] - qLon;
      const dLat = center[1] - qLat;
      const distScore = -(dLon * dLon + dLat * dLat) * 10_000_000;
      const addrScore = scoreAddressMatch(queryAddress, feature);
      const total = distScore + addrScore;

      return { feature, geometry, total, distScore, addrScore, center };
    })
    .filter(Boolean)
    .sort((a: any, b: any) => b.total - a.total);

  const best = scored[0];
  if (!best?.geometry) {
    return { found: false as const, reason: "regrid_no_polygon_match" };
  }

  return {
    found: true as const,
    source: "regrid",
    geometry: best.geometry,
    properties: best.feature?.properties || {},
    debug: {
      candidates: scored.slice(0, 3).map((c: any) => ({
        total: c.total,
        distScore: c.distScore,
        addrScore: c.addrScore,
        center: c.center,
        label: extractRegridLabel(c.feature),
      })),
    },
  };
}

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const lat = searchParams.get("lat");
  const lon = searchParams.get("lon");
  const address = searchParams.get("address") ?? "";

  if (!lat || !lon) return jsonErr("Missing coordinates", 400);

  const lojicEnabled = (
    process.env.PARCEL_LOJIC_ENABLED ??
    process.env.PARCEL_LOGIC_ENABLED ??
    "false"
  )
    .trim()
    .toLowerCase() === "true";
  const regridEnabled = (
    process.env.PARCEL_REGRID_ENABLED ??
    process.env.REGRID_ENABLED ??
    "true"
  )
    .trim()
    .toLowerCase() === "true";

  try {
    let lojic: any = { found: false, reason: "lojic_not_run" };
    let regrid: any = { found: false, reason: "regrid_not_run" };

    if (regridEnabled) {
      regrid = await fetchParcelFromRegridWithMatch(lat, lon, address);
      if (regrid?.found) {
        return jsonOk({
          found: true,
          source: "regrid",
          geometry: regrid.geometry,
          properties: regrid.properties ?? {},
          debug: regrid.debug ?? {},
        });
      }
    }

    if (lojicEnabled) {
      lojic = await fetchParcelFromLojic(lat, lon);
      if (lojic?.found) {
        return jsonOk({
          found: true,
          source: "lojic",
          geometry: lojic.geometry,
          properties: lojic.properties ?? {},
          debug: lojic.debug ?? {},
        });
      }
    }

    console.warn("Parcel lookup: no match", { lat, lon, address, regrid, lojic });
    return jsonOk({
      found: false,
      source: "none",
      debug: { lojic, regrid },
    });
  } catch (err: any) {
    return jsonErr("Parcel lookup failed", 500, {
      details: err?.message || String(err),
    });
  }
}
