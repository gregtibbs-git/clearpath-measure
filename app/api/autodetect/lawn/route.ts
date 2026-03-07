import { NextResponse } from "next/server";
import * as turf from "@turf/turf";
import { inflateSync } from "node:zlib";
import sharp from "sharp";

type BBox = [number, number, number, number];
type FeatureCollection = { type: "FeatureCollection"; features: any[] };
type RgbaImage = { width: number; height: number; data: Uint8Array };
type LawnDetectionStats = {
  vegetationPixelCount: number;
  polygonsGeneratedBeforeFiltering: number;
  polygonsRemainingAfterFiltering: number;
  fallbackTriggered: boolean;
  fallbackPolygonArea: number;
  fallbackRejectedReason: string | null;
  hardscapePixelCount: number;
  hardscapePolygonsGenerated: number;
  hardscapeAreaSqft: number;
  landscapeBedsPixelCount: number;
  landscapeBedsPolygonsGenerated: number;
  landscapeBedsSqft: number;
  drivewayPolygonsGenerated: number;
  drivewaySqft: number;
  sidewalkPolygonsGenerated: number;
  sidewalkSqft: number;
  finalLawnSqft: number;
};

const MAPBOX_TOKEN = process.env.MAPBOX_TOKEN || process.env.NEXT_PUBLIC_MAPBOX_TOKEN;
const SEGMENTATION_API_URL = process.env.SEGMENTATION_API_URL || process.env.AUTODETECT_SEGMENTATION_URL;
const SEGMENTATION_API_TOKEN = process.env.SEGMENTATION_API_TOKEN || process.env.AUTODETECT_SEGMENTATION_TOKEN;

type SegClassName =
  | "grass"
  | "roof"
  | "driveway"
  | "sidewalk"
  | "landscape_beds"
  | "tree_canopy"
  | "road";

function toErrDetails(err: unknown) {
  if (err instanceof Error) {
    return {
      message: err.message,
      stack: err.stack,
    };
  }
  return { message: String(err), stack: undefined };
}

function jsonOk(body: unknown) {
  return NextResponse.json(body, {
    status: 200,
    headers: { "Cache-Control": "no-store" },
  });
}

function emptyLawnResponse(reason: string, extra?: Record<string, unknown>) {
  return jsonOk({
    found: false,
    source: "mapbox-static-vegetation",
    reason,
    lawnGeoJSON: { type: "FeatureCollection", features: [] },
    hardscapeGeoJSON: { type: "FeatureCollection", features: [] },
    landscapeBedsGeoJSON: { type: "FeatureCollection", features: [] },
    drivewayGeoJSON: { type: "FeatureCollection", features: [] },
    sidewalkGeoJSON: { type: "FeatureCollection", features: [] },
    featureCollection: { type: "FeatureCollection", features: [] },
    estimatedLawnSqft: 0,
    landscapeBedsSqft: 0,
    drivewaySqft: 0,
    sidewalkSqft: 0,
    ...(extra || {}),
  });
}

function toBBox(input: unknown): BBox | null {
  if (!Array.isArray(input) || input.length !== 4) return null;
  const nums = input.map((v) => Number(v));
  if (nums.some((v) => !Number.isFinite(v))) return null;
  return [nums[0], nums[1], nums[2], nums[3]];
}

function toParcelFeatureCollection(body: any): FeatureCollection | null {
  const fc = body?.parcelFC;
  if (fc?.type === "FeatureCollection" && Array.isArray(fc.features) && fc.features.length > 0) {
    return fc as FeatureCollection;
  }
  const geom = body?.parcelGeometry;
  if (geom?.type && geom?.coordinates) {
    return {
      type: "FeatureCollection",
      features: [{ type: "Feature", properties: {}, geometry: geom }],
    };
  }
  return null;
}

function getRequestBBox(body: any, parcelFc: FeatureCollection | null): BBox | null {
  const direct = toBBox(body?.bbox);
  if (direct) return direct;
  if (parcelFc?.features?.length) {
    return turf.bbox(parcelFc as any) as BBox;
  }
  return null;
}

async function fetchMapboxStaticImage(bbox: BBox): Promise<{ buffer: Buffer; contentType: string }> {
  if (!MAPBOX_TOKEN) throw new Error("Missing Mapbox token. Set MAPBOX_TOKEN or NEXT_PUBLIC_MAPBOX_TOKEN.");
  const bboxArg = `${bbox[0]},${bbox[1]},${bbox[2]},${bbox[3]}`;
  // Use a style endpoint that reliably returns PNG for static renders.
  const url = `https://api.mapbox.com/styles/v1/mapbox/satellite-streets-v12/static/[${bboxArg}]/512x512?logo=false&attribution=false&access_token=${encodeURIComponent(
    MAPBOX_TOKEN
  )}`;
  const res = await fetch(url, {
    cache: "no-store",
    headers: {
      Accept: "image/png",
    },
  });
  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  console.log("[lawn-api] image fetch response", {
    status: res.status,
    contentType: contentType || null,
  });
  if (!res.ok) throw new Error(`Mapbox static image fetch failed (${res.status})`);
  return {
    buffer: Buffer.from(await res.arrayBuffer()),
    contentType,
  };
}

async function decodeImageRgba(buffer: Buffer, contentType: string): Promise<RgbaImage> {
  const ct = (contentType || "").toLowerCase();
  if (ct.includes("image/png")) {
    console.log("[lawn-api] decoder used", { decoder: "png" });
    const img = parsePngRgba(buffer);
    console.log("[lawn-api] decode succeeded", { decoder: "png", width: img.width, height: img.height });
    return img;
  }
  if (ct.includes("image/jpeg") || ct.includes("image/jpg")) {
    console.log("[lawn-api] decoder used", { decoder: "jpeg" });
    const out = await sharp(buffer)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const img: RgbaImage = {
      width: out.info.width,
      height: out.info.height,
      data: new Uint8Array(out.data),
    };
    console.log("[lawn-api] decode succeeded", { decoder: "jpeg", width: img.width, height: img.height });
    return img;
  }
  throw new Error(`Unsupported image format from Mapbox: ${contentType || "unknown"}`);
}

function parsePngRgba(buffer: Buffer): RgbaImage {
  const sig = "89504e470d0a1a0a";
  if (buffer.subarray(0, 8).toString("hex") !== sig) {
    throw new Error("Unsupported image format; PNG required");
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks: Buffer[] = [];

  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    offset += 4;
    const type = buffer.subarray(offset, offset + 4).toString("ascii");
    offset += 4;
    const data = buffer.subarray(offset, offset + length);
    offset += length;
    offset += 4;

    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      break;
    }
  }

  if (!width || !height) throw new Error("Invalid PNG dimensions");
  if (bitDepth !== 8) throw new Error("Unsupported PNG bit depth");
  if (colorType !== 6 && colorType !== 2) throw new Error("Unsupported PNG color type");

  const channels = colorType === 6 ? 4 : 3;
  const scanlineLen = width * channels;
  const decompressed = inflateSync(Buffer.concat(idatChunks));
  const out = new Uint8Array(width * height * 4);

  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };

  let inPtr = 0;
  let outPtr = 0;
  const prev = new Uint8Array(scanlineLen);
  const curr = new Uint8Array(scanlineLen);

  for (let y = 0; y < height; y++) {
    const filter = decompressed[inPtr++];
    curr.set(decompressed.subarray(inPtr, inPtr + scanlineLen));
    inPtr += scanlineLen;

    for (let i = 0; i < scanlineLen; i++) {
      const left = i >= channels ? curr[i - channels] : 0;
      const up = prev[i];
      const upLeft = i >= channels ? prev[i - channels] : 0;
      if (filter === 1) curr[i] = (curr[i] + left) & 0xff;
      else if (filter === 2) curr[i] = (curr[i] + up) & 0xff;
      else if (filter === 3) curr[i] = (curr[i] + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) curr[i] = (curr[i] + paeth(left, up, upLeft)) & 0xff;
    }

    for (let x = 0; x < width; x++) {
      const p = x * channels;
      out[outPtr++] = curr[p];
      out[outPtr++] = curr[p + 1];
      out[outPtr++] = curr[p + 2];
      out[outPtr++] = channels === 4 ? curr[p + 3] : 255;
    }
    prev.set(curr);
  }

  return { width, height, data: out };
}

function convexHull(points: Array<[number, number]>) {
  if (points.length <= 1) return points;
  const pts = [...points].sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const cross = (o: [number, number], a: [number, number], b: [number, number]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: Array<[number, number]> = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Array<[number, number]> = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function pixelToLngLat(x: number, y: number, width: number, height: number, bbox: BBox): [number, number] {
  const [minLon, minLat, maxLon, maxLat] = bbox;
  const lon = minLon + (x / (width - 1)) * (maxLon - minLon);
  const lat = maxLat - (y / (height - 1)) * (maxLat - minLat);
  return [lon, lat];
}

function splitBboxIntoTiles(bbox: BBox, cols = 2, rows = 2): BBox[] {
  const [minLon, minLat, maxLon, maxLat] = bbox;
  const lonStep = (maxLon - minLon) / cols;
  const latStep = (maxLat - minLat) / rows;
  const tiles: BBox[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const tileMinLon = minLon + c * lonStep;
      const tileMaxLon = c === cols - 1 ? maxLon : tileMinLon + lonStep;
      const tileMinLat = minLat + r * latStep;
      const tileMaxLat = r === rows - 1 ? maxLat : tileMinLat + latStep;
      tiles.push([tileMinLon, tileMinLat, tileMaxLon, tileMaxLat]);
    }
  }
  return tiles;
}

function mergeFeatureCollections(...collections: Array<FeatureCollection | null | undefined>): FeatureCollection {
  const out: any[] = [];
  for (const fc of collections) {
    if (!fc?.features?.length) continue;
    out.push(...fc.features);
  }
  return { type: "FeatureCollection", features: out };
}

function normalizeMask2d(rawMask: any, width: number, height: number): Uint8Array | null {
  if (!rawMask) return null;
  const out = new Uint8Array(width * height);
  if (Array.isArray(rawMask) && rawMask.length === height && Array.isArray(rawMask[0])) {
    for (let y = 0; y < height; y++) {
      const row = rawMask[y];
      if (!Array.isArray(row)) return null;
      for (let x = 0; x < width; x++) {
        out[y * width + x] = Number(row[x]) > 0 ? 1 : 0;
      }
    }
    return out;
  }
  if (Array.isArray(rawMask) && rawMask.length === width * height) {
    for (let i = 0; i < rawMask.length; i++) out[i] = Number(rawMask[i]) > 0 ? 1 : 0;
    return out;
  }
  if (rawMask && Array.isArray(rawMask.data)) {
    const w = Number(rawMask.width ?? width);
    const h = Number(rawMask.height ?? height);
    if (w !== width || h !== height || rawMask.data.length !== width * height) return null;
    for (let i = 0; i < rawMask.data.length; i++) out[i] = Number(rawMask.data[i]) > 0 ? 1 : 0;
    return out;
  }
  return null;
}

function countMaskPixels(mask: Uint8Array | undefined) {
  if (!mask) return 0;
  let n = 0;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i]) n += 1;
  }
  return n;
}

async function requestSemanticSegmentationMasks(
  image: RgbaImage,
  imageBuffer: Buffer,
  contentType: string
): Promise<Partial<Record<SegClassName, Uint8Array>> | null> {
  if (!SEGMENTATION_API_URL) return null;
  const payload = {
    imageBase64: imageBuffer.toString("base64"),
    imageContentType: contentType || "image/png",
    width: image.width,
    height: image.height,
    classes: [
      "grass",
      "roof",
      "driveway",
      "sidewalk",
      "landscape_beds",
      "tree_canopy",
      "road",
    ],
  };
  const resp = await fetch(SEGMENTATION_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(SEGMENTATION_API_TOKEN ? { Authorization: `Bearer ${SEGMENTATION_API_TOKEN}` } : {}),
    },
    body: JSON.stringify(payload),
    cache: "no-store",
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`Segmentation API failed (${resp.status}): ${body.slice(0, 200)}`);
  }
  const json = await resp.json();
  const masks = (json?.masks || {}) as Record<string, unknown>;
  const normalized: Partial<Record<SegClassName, Uint8Array>> = {};
  const classNames: SegClassName[] = [
    "grass",
    "roof",
    "driveway",
    "sidewalk",
    "landscape_beds",
    "tree_canopy",
    "road",
  ];
  for (const className of classNames) {
    const mask = normalizeMask2d(masks[className], image.width, image.height);
    if (mask) normalized[className] = mask;
  }
  return normalized;
}

function maskToParcelClippedPolygons(
  mask: Uint8Array,
  width: number,
  height: number,
  bbox: BBox,
  parcelFc: FeatureCollection,
  role: string,
  minSqft: number
): FeatureCollection {
  const visited = new Uint8Array(mask.length);
  const parcelFeatures = (parcelFc.features ?? []).filter((f) => {
    const t = f?.geometry?.type;
    return t === "Polygon" || t === "MultiPolygon";
  });
  if (!parcelFeatures.length) return { type: "FeatureCollection", features: [] };
  const bboxPoly = turf.bboxPolygon(bbox as any);
  const bboxSqft = turf.area(bboxPoly as any) * 10.763910416709722;
  const sqftPerPixel = bboxSqft / Math.max(1, width * height);
  const minPixels = Math.max(4, Math.ceil(minSqft / Math.max(sqftPerPixel, 0.000001)));
  const dirs = [-1, 0, 1];
  const features: any[] = [];

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (!mask[idx] || visited[idx]) continue;
      const queue = [idx];
      visited[idx] = 1;
      const component: number[] = [];
      while (queue.length) {
        const cur = queue.pop() as number;
        component.push(cur);
        const cx = cur % width;
        const cy = Math.floor(cur / width);
        for (const dy of dirs) {
          for (const dx of dirs) {
            if (!dx && !dy) continue;
            const nx = cx + dx;
            const ny = cy + dy;
            if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
            const nidx = ny * width + nx;
            if (!visited[nidx] && mask[nidx]) {
              visited[nidx] = 1;
              queue.push(nidx);
            }
          }
        }
      }
      if (component.length < minPixels) continue;
      const boundaryPoints: Array<[number, number]> = [];
      for (const pIdx of component) {
        const px = pIdx % width;
        const py = Math.floor(pIdx / width);
        let boundary = false;
        for (const dy of dirs) {
          for (const dx of dirs) {
            if (!dx && !dy) continue;
            const nx = px + dx;
            const ny = py + dy;
            if (nx < 0 || ny < 0 || nx >= width || ny >= height || !mask[ny * width + nx]) boundary = true;
          }
        }
        if (boundary) boundaryPoints.push([px, py]);
      }
      if (boundaryPoints.length < 3) continue;
      const hull = convexHull(boundaryPoints);
      if (hull.length < 3) continue;
      const ring = hull
        .map(([px, py]) => pixelToLngLat(px, py, width, height, bbox))
        .filter((pt) => Number.isFinite(pt[0]) && Number.isFinite(pt[1]));
      if (ring.length < 3) continue;
      ring.push(ring[0]);
      let raw: any = null;
      try {
        raw = turf.polygon([ring], { role, source: "semantic-segmentation" });
      } catch {
        raw = null;
      }
      if (!raw) continue;
      for (const parcelFeature of parcelFeatures) {
        let clipped: any = null;
        try {
          clipped = turf.intersect(turf.featureCollection([raw as any, parcelFeature as any]) as any);
        } catch {
          clipped = null;
        }
        if (!clipped) continue;
        const areaSqft = turf.area(clipped as any) * 10.763910416709722;
        if (areaSqft < minSqft) continue;
        features.push({
          ...clipped,
          properties: { ...(clipped as any).properties, role, source: "semantic-segmentation" },
        });
      }
    }
  }
  return { type: "FeatureCollection", features };
}

const LAWN_DETECT_CONFIG = {
  hardscapeBrightGrayMin: 175,
  hardscapeChromaMax: 34,
  darkGrayMin: 20,
  exgMin: -8,
  greenBiasR: 0.88,
  greenBiasB: 0.82,
  chromaMin: 4,
  minSqft: 60,
  hardscapeFallbackMinPixels: 18,
  hardscapeMinSqft: 150,
  landscapeBedsMinSqft: 50,
  drivewayMinSqft: 120,
  sidewalkMinSqft: 80,
};

function getRgbMetrics(r: number, g: number, b: number) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const saturation = max - min;
  const brightness = (r + g + b) / 3;
  return { saturation, brightness, max, min };
}

function isVegetationLikeForHardscape(r: number, g: number, b: number) {
  const exg = 2 * g - r - b;
  const strongGreenDominance = g >= r * 1.1 && g >= b * 1.08;
  return strongGreenDominance && exg >= 14;
}

function isRoofLikePixel(r: number, g: number, b: number) {
  if (isVegetationLikeForHardscape(r, g, b)) return false;
  const { saturation, brightness } = getRgbMetrics(r, g, b);
  const greenDominant = g >= r * LAWN_DETECT_CONFIG.greenBiasR && g >= b * LAWN_DETECT_CONFIG.greenBiasB;
  // Roof/structure only: darker low-chroma surfaces, avoid pavement-like brights.
  const darkRoof = brightness >= 45 && brightness <= 145 && saturation <= 40;
  return darkRoof && !greenDominant;
}

function isHardscapeLikePixel(r: number, g: number, b: number) {
  // Hardscape channel in this route is reserved for roof/structure polygons.
  return isRoofLikePixel(r, g, b);
}

function isStructureLikePixel(r: number, g: number, b: number) {
  return isRoofLikePixel(r, g, b);
}

function isPavedLikePixel(r: number, g: number, b: number) {
  if (isVegetationLikeForHardscape(r, g, b)) return false;
  if (isRoofLikePixel(r, g, b)) return false;
  const { saturation, brightness } = getRgbMetrics(r, g, b);
  const maxDelta = Math.max(Math.abs(r - g), Math.abs(r - b), Math.abs(g - b));
  const veryLowChroma = saturation <= 22 && maxDelta <= 22;
  const concreteLike = brightness >= 130 && brightness <= 245 && r >= 108 && g >= 108 && b >= 108;
  const asphaltLike = brightness >= 65 && brightness <= 125 && saturation <= 18;
  return veryLowChroma && (concreteLike || asphaltLike);
}

function localBrightnessStd(
  data: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  radius = 1
) {
  let sum = 0;
  let sumSq = 0;
  let n = 0;
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
      const p = (ny * width + nx) * 4;
      const b = (data[p] + data[p + 1] + data[p + 2]) / 3;
      sum += b;
      sumSq += b * b;
      n += 1;
    }
  }
  if (n <= 1) return 0;
  const mean = sum / n;
  const variance = Math.max(0, sumSq / n - mean * mean);
  return Math.sqrt(variance);
}

function neighborhoodVegetationRatio(
  data: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  radius: number
) {
  let total = 0;
  let veg = 0;
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
      const p = (ny * width + nx) * 4;
      total += 1;
      if (isVegetationPixel(data[p], data[p + 1], data[p + 2])) veg += 1;
    }
  }
  return total > 0 ? veg / total : 0;
}

function isVegetationHardscapeSuppressor(r: number, g: number, b: number) {
  // Keep vegetation detector behavior stable by only suppressing bright neutral hardscape.
  const chroma = Math.max(r, g, b) - Math.min(r, g, b);
  const gray = 0.299 * r + 0.587 * g + 0.114 * b;
  return gray >= LAWN_DETECT_CONFIG.hardscapeBrightGrayMin && chroma <= LAWN_DETECT_CONFIG.hardscapeChromaMax;
}

function isVegetationPixel(r: number, g: number, b: number) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const chroma = max - min;
  const gray = 0.299 * r + 0.587 * g + 0.114 * b;
  const exg = 2 * g - r - b;
  const brightNeutral = isVegetationHardscapeSuppressor(r, g, b);
  if (brightNeutral) return false;
  if (gray < LAWN_DETECT_CONFIG.darkGrayMin) return false;

  // Looser vegetation gate so desaturated/lighter turf still qualifies.
  const greenDominant =
    g >= r * LAWN_DETECT_CONFIG.greenBiasR && g >= b * LAWN_DETECT_CONFIG.greenBiasB;
  const exgPass = exg >= LAWN_DETECT_CONFIG.exgMin;
  const chromaPass = chroma >= LAWN_DETECT_CONFIG.chromaMin;
  const dryGrassPass = g >= 70 && r >= 65 && g >= b * 1.01 && exg >= -18;
  return (greenDominant && (exgPass || chromaPass)) || dryGrassPass;
}

function detectLawnPolygons(
  img: RgbaImage,
  bbox: BBox,
  parcelFc: FeatureCollection,
  minSqft = LAWN_DETECT_CONFIG.minSqft
): { featureCollection: FeatureCollection; stats: LawnDetectionStats } {
  const { width, height, data } = img;
  const mask = new Uint8Array(width * height);
  const visited = new Uint8Array(width * height);
  let vegetationPixelCount = 0;
  let vegMinX = width;
  let vegMinY = height;
  let vegMaxX = -1;
  let vegMaxY = -1;
  let hardMinX = width;
  let hardMinY = height;
  let hardMaxX = -1;
  let hardMaxY = -1;
  let hardscapePixelCount = 0;
  let fallbackTriggered = false;
  let fallbackPolygonArea = 0;
  let fallbackRejectedReason: string | null = null;
  const parcelFeatures = (parcelFc.features ?? []).filter((f) => {
    const t = f?.geometry?.type;
    return t === "Polygon" || t === "MultiPolygon";
  });
  if (!parcelFeatures.length) {
    return {
      featureCollection: { type: "FeatureCollection", features: [] },
      stats: {
        vegetationPixelCount: 0,
        polygonsGeneratedBeforeFiltering: 0,
        polygonsRemainingAfterFiltering: 0,
        fallbackTriggered: false,
        fallbackPolygonArea: 0,
        fallbackRejectedReason: "no_parcel_features",
        hardscapePixelCount: 0,
        hardscapePolygonsGenerated: 0,
        hardscapeAreaSqft: 0,
        landscapeBedsPixelCount: 0,
        landscapeBedsPolygonsGenerated: 0,
        landscapeBedsSqft: 0,
        drivewayPolygonsGenerated: 0,
        drivewaySqft: 0,
        sidewalkPolygonsGenerated: 0,
        sidewalkSqft: 0,
        finalLawnSqft: 0,
      },
    };
  }

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const p = idx * 4;
      if (!isVegetationPixel(data[p], data[p + 1], data[p + 2])) continue;
      const [lon, lat] = pixelToLngLat(x + 0.5, y + 0.5, width, height, bbox);
      const pt = turf.point([lon, lat]);
      let inside = false;
      for (const feature of parcelFeatures) {
        if (turf.booleanPointInPolygon(pt, feature as any)) {
          inside = true;
          break;
        }
      }
      if (inside) {
        mask[idx] = 1;
        vegetationPixelCount += 1;
        if (x < vegMinX) vegMinX = x;
        if (y < vegMinY) vegMinY = y;
        if (x > vegMaxX) vegMaxX = x;
        if (y > vegMaxY) vegMaxY = y;
      }
      if (inside && isHardscapeLikePixel(data[p], data[p + 1], data[p + 2])) {
        hardscapePixelCount += 1;
        if (x < hardMinX) hardMinX = x;
        if (y < hardMinY) hardMinY = y;
        if (x > hardMaxX) hardMaxX = x;
        if (y > hardMaxY) hardMaxY = y;
      }
    }
  }

  const bboxPoly = turf.bboxPolygon(bbox as any);
  const bboxSqft = turf.area(bboxPoly as any) * 10.763910416709722;
  const sqftPerPixel = bboxSqft / (width * height);
  const minPixels = Math.max(6, Math.ceil(minSqft / Math.max(sqftPerPixel, 0.000001)));
  const dirs = [-1, 0, 1];
  const outFeatures: any[] = [];
  let polygonsGeneratedBeforeFiltering = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (!mask[idx] || visited[idx]) continue;
      const queue = [idx];
      visited[idx] = 1;
      const component: number[] = [];

      while (queue.length) {
        const cur = queue.pop() as number;
        component.push(cur);
        const cx = cur % width;
        const cy = Math.floor(cur / width);
        for (const dy of dirs) {
          for (const dx of dirs) {
            if (!dx && !dy) continue;
            const nx = cx + dx;
            const ny = cy + dy;
            if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
            const nidx = ny * width + nx;
            if (!visited[nidx] && mask[nidx]) {
              visited[nidx] = 1;
              queue.push(nidx);
            }
          }
        }
      }

      if (component.length < minPixels) continue;

      const boundaryPoints: Array<[number, number]> = [];
      for (const p of component) {
        const px = p % width;
        const py = Math.floor(p / width);
        let boundary = false;
        for (const dy of dirs) {
          for (const dx of dirs) {
            if (!dx && !dy) continue;
            const nx = px + dx;
            const ny = py + dy;
            if (nx < 0 || ny < 0 || nx >= width || ny >= height || !mask[ny * width + nx]) {
              boundary = true;
            }
          }
        }
        if (boundary) boundaryPoints.push([px, py]);
      }

      if (boundaryPoints.length < 3) continue;
      const hull = convexHull(boundaryPoints);
      if (hull.length < 3) continue;

      const ring = hull.map(([px, py]) => pixelToLngLat(px, py, width, height, bbox)).filter((pt) => {
        return Number.isFinite(pt[0]) && Number.isFinite(pt[1]);
      });
      if (ring.length < 3) continue;
      ring.push(ring[0]);

      try {
        const rawFeature = turf.polygon([ring], {
          role: "lawn",
          source: "autodetect",
        });
        const simplified = turf.simplify(rawFeature as any, {
          tolerance: Math.max((bbox[2] - bbox[0]) / 1800, 0.0000007),
          highQuality: false,
        });

        for (const parcelFeature of parcelFeatures) {
          let clipped: any = null;
          try {
            clipped = turf.intersect(
              turf.featureCollection([simplified as any, parcelFeature as any]) as any
            );
          } catch {
            clipped = null;
          }
          if (!clipped) continue;
          const sqft = turf.area(clipped as any) * 10.763910416709722;
          polygonsGeneratedBeforeFiltering += 1;
          if (sqft < minSqft) continue;
          outFeatures.push({
            ...clipped,
            properties: {
              ...(clipped as any).properties,
              role: "lawn",
              source: "autodetect",
            },
          });
        }
      } catch {
        continue;
      }
    }
  }

  // Fallback: if vegetation exists but strict component filtering yielded nothing,
  // emit one coarse hull clipped to parcel to avoid zero-result on obvious lawns.
  if (!outFeatures.length && vegetationPixelCount > 0) {
    fallbackTriggered = true;
    let fallbackHardscape: any = null;
    if (hardscapePixelCount >= LAWN_DETECT_CONFIG.hardscapeFallbackMinPixels && hardMaxX >= hardMinX && hardMaxY >= hardMinY) {
      const hardRing = [
        pixelToLngLat(hardMinX, hardMinY, width, height, bbox),
        pixelToLngLat(hardMaxX, hardMinY, width, height, bbox),
        pixelToLngLat(hardMaxX, hardMaxY, width, height, bbox),
        pixelToLngLat(hardMinX, hardMaxY, width, height, bbox),
      ].filter((pt) => Number.isFinite(pt[0]) && Number.isFinite(pt[1]));
      if (hardRing.length === 4) {
        hardRing.push(hardRing[0]);
        try {
          fallbackHardscape = turf.polygon([hardRing], { source: "hardscape-fallback" });
        } catch {
          fallbackHardscape = null;
        }
      }
    }

    if (vegMaxX < vegMinX || vegMaxY < vegMinY) {
      fallbackRejectedReason = "invalid_vegetation_bounds";
    } else {
      const pad = 1;
      const left = Math.max(0, vegMinX - pad);
      const right = Math.min(width - 1, vegMaxX + pad);
      const top = Math.max(0, vegMinY - pad);
      const bottom = Math.min(height - 1, vegMaxY + pad);
      const cornersPx: Array<[number, number]> = [
        [left, top],
        [right, top],
        [right, bottom],
        [left, bottom],
      ];
      const ring = cornersPx
        .map(([px, py]) => pixelToLngLat(px, py, width, height, bbox))
        .filter((pt) => Number.isFinite(pt[0]) && Number.isFinite(pt[1]));
      if (ring.length < 4) {
        fallbackRejectedReason = "fallback_ring_invalid";
      } else {
        ring.push(ring[0]);
        try {
          const coarse = turf.polygon([ring], { role: "lawn", source: "autodetect-fallback" });
          for (const parcelFeature of parcelFeatures) {
            let clipped: any = null;
            try {
              clipped = turf.intersect(turf.featureCollection([coarse as any, parcelFeature as any]) as any);
            } catch {
              clipped = null;
            }
            if (!clipped) continue;
            let lawnCandidate: any = clipped;
            if (fallbackHardscape) {
              try {
                lawnCandidate =
                  turf.difference(
                    turf.featureCollection([clipped as any, fallbackHardscape as any]) as any
                  ) ?? clipped;
              } catch {
                lawnCandidate = clipped;
              }
            }
            const sqft = turf.area(lawnCandidate as any) * 10.763910416709722;
            fallbackPolygonArea = Math.max(fallbackPolygonArea, sqft);
            polygonsGeneratedBeforeFiltering += 1;
            if (sqft <= 0) continue;
            outFeatures.push({
              ...lawnCandidate,
              properties: {
                ...(lawnCandidate as any).properties,
                role: "lawn",
                source: fallbackHardscape ? "autodetect-fallback-minus-hardscape" : "autodetect-fallback",
              },
            });
          }
          if (!outFeatures.length && !fallbackRejectedReason) {
            fallbackRejectedReason = "fallback_no_intersection";
          }
        } catch {
          fallbackRejectedReason = "fallback_exception";
        }
      }
    }
    // Hard guarantee: if we saw vegetation pixels, emit parcel polygons as coarse lawn.
    if (!outFeatures.length) {
      for (const parcelFeature of parcelFeatures) {
        const sqft = turf.area(parcelFeature as any) * 10.763910416709722;
        if (sqft <= 0) continue;
        fallbackPolygonArea = Math.max(fallbackPolygonArea, sqft);
        outFeatures.push({
          ...parcelFeature,
          properties: {
            ...(parcelFeature as any).properties,
            role: "lawn",
            source: "autodetect-fallback-parcel",
          },
        });
      }
      if (outFeatures.length) {
        fallbackRejectedReason = null;
      } else if (!fallbackRejectedReason) {
        fallbackRejectedReason = "fallback_parcel_empty";
      }
    }
  } else if (!outFeatures.length) {
    fallbackRejectedReason = "no_vegetation_pixels";
  }

  return {
    featureCollection: { type: "FeatureCollection", features: outFeatures },
    stats: {
      vegetationPixelCount,
      polygonsGeneratedBeforeFiltering,
      polygonsRemainingAfterFiltering: outFeatures.length,
      fallbackTriggered,
      fallbackPolygonArea,
      fallbackRejectedReason,
      hardscapePixelCount: 0,
      hardscapePolygonsGenerated: 0,
      hardscapeAreaSqft: 0,
      landscapeBedsPixelCount: 0,
      landscapeBedsPolygonsGenerated: 0,
      landscapeBedsSqft: 0,
      drivewayPolygonsGenerated: 0,
      drivewaySqft: 0,
      sidewalkPolygonsGenerated: 0,
      sidewalkSqft: 0,
      finalLawnSqft: 0,
    },
  };
}

function detectHardscapePolygons(
  img: RgbaImage,
  bbox: BBox,
  parcelFc: FeatureCollection,
  minSqft = LAWN_DETECT_CONFIG.hardscapeMinSqft
): { featureCollection: FeatureCollection; pixelCount: number; polygonsGenerated: number; areaSqft: number } {
  const { width, height, data } = img;
  const mask = new Uint8Array(width * height);
  const visited = new Uint8Array(width * height);
  const parcelFeatures = (parcelFc.features ?? []).filter((f) => {
    const t = f?.geometry?.type;
    return t === "Polygon" || t === "MultiPolygon";
  });
  if (!parcelFeatures.length) {
    return {
      featureCollection: { type: "FeatureCollection", features: [] },
      pixelCount: 0,
      polygonsGenerated: 0,
      areaSqft: 0,
    };
  }

  let pixelCount = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const p = idx * 4;
      if (!isHardscapeLikePixel(data[p], data[p + 1], data[p + 2])) continue;
      const [lon, lat] = pixelToLngLat(x + 0.5, y + 0.5, width, height, bbox);
      const pt = turf.point([lon, lat]);
      let inside = false;
      for (const feature of parcelFeatures) {
        if (turf.booleanPointInPolygon(pt, feature as any)) {
          inside = true;
          break;
        }
      }
      if (!inside) continue;
      mask[idx] = 1;
      pixelCount += 1;
    }
  }

  // Dilation to merge nearby hardscape pixels (roof/driveway continuity).
  const dilated = new Uint8Array(mask.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let on = false;
      // Use 4-neighbor dilation (not diagonal) to reduce lawn-artifact blob merging.
      for (let dy = -1; dy <= 1 && !on; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (Math.abs(dx) + Math.abs(dy) > 1) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          if (mask[ny * width + nx]) {
            on = true;
            break;
          }
        }
      }
      if (on) dilated[y * width + x] = 1;
    }
  }
  mask.set(dilated);
  pixelCount = 0;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i]) pixelCount += 1;
  }

  const bboxPoly = turf.bboxPolygon(bbox as any);
  const bboxSqft = turf.area(bboxPoly as any) * 10.763910416709722;
  const sqftPerPixel = bboxSqft / (width * height);
  const minPixels = Math.max(4, Math.ceil(40 / Math.max(sqftPerPixel, 0.000001)));
  const dirs = [-1, 0, 1];
  const candidates: Array<{ feature: any; sqft: number; structureRatio: number }> = [];
  let polygonsGenerated = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (!mask[idx] || visited[idx]) continue;
      const queue = [idx];
      visited[idx] = 1;
      const component: number[] = [];

      while (queue.length) {
        const cur = queue.pop() as number;
        component.push(cur);
        const cx = cur % width;
        const cy = Math.floor(cur / width);
        for (const dy of dirs) {
          for (const dx of dirs) {
            if (!dx && !dy) continue;
            const nx = cx + dx;
            const ny = cy + dy;
            if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
            const nidx = ny * width + nx;
            if (!visited[nidx] && mask[nidx]) {
              visited[nidx] = 1;
              queue.push(nidx);
            }
          }
        }
      }

      if (component.length < minPixels) continue;
      let structurePixelCount = 0;
      for (const componentPixel of component) {
        const componentIdx = componentPixel * 4;
        if (
          isStructureLikePixel(
            data[componentIdx],
            data[componentIdx + 1],
            data[componentIdx + 2]
          )
        ) {
          structurePixelCount += 1;
        }
      }
      const structureRatio = component.length > 0 ? structurePixelCount / component.length : 0;
      const boundaryPoints: Array<[number, number]> = [];
      for (const p of component) {
        const px = p % width;
        const py = Math.floor(p / width);
        let boundary = false;
        for (const dy of dirs) {
          for (const dx of dirs) {
            if (!dx && !dy) continue;
            const nx = px + dx;
            const ny = py + dy;
            if (nx < 0 || ny < 0 || nx >= width || ny >= height || !mask[ny * width + nx]) {
              boundary = true;
            }
          }
        }
        if (boundary) boundaryPoints.push([px, py]);
      }
      if (boundaryPoints.length < 3) continue;
      const hull = convexHull(boundaryPoints);
      if (hull.length < 3) continue;
      const ring = hull.map(([px, py]) => pixelToLngLat(px, py, width, height, bbox)).filter((pt) => {
        return Number.isFinite(pt[0]) && Number.isFinite(pt[1]);
      });
      if (ring.length < 3) continue;
      ring.push(ring[0]);

      try {
        const rawFeature = turf.polygon([ring], { role: "hardscape", source: "autodetect" });
        for (const parcelFeature of parcelFeatures) {
          let clipped: any = null;
          try {
            clipped = turf.intersect(turf.featureCollection([rawFeature as any, parcelFeature as any]) as any);
          } catch {
            clipped = null;
          }
          if (!clipped) continue;
          const sqft = turf.area(clipped as any) * 10.763910416709722;
          polygonsGenerated += 1;
          candidates.push({
            feature: {
              ...clipped,
              properties: {
                ...(clipped as any).properties,
                role: "hardscape",
                source: "autodetect",
                hardscapeStructureRatio: structureRatio,
                hardscapeCandidateSqft: sqft,
              },
            },
            sqft,
            structureRatio,
          });
        }
      } catch {
        continue;
      }
    }
  }

  const outFeatures: any[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    if (candidate.sqft >= minSqft) {
      outFeatures.push(candidate.feature);
      continue;
    }
    const structureOverlap = candidate.structureRatio >= 0.24;
    let touchesOtherHardscape = false;
    if (!structureOverlap) {
      for (let j = 0; j < candidates.length; j++) {
        if (i === j) continue;
        try {
          if (turf.booleanIntersects(candidate.feature as any, candidates[j].feature as any)) {
            touchesOtherHardscape = true;
            break;
          }
        } catch {
          // Ignore topology errors in the touch check.
        }
      }
    }
    if (touchesOtherHardscape || structureOverlap) {
      outFeatures.push(candidate.feature);
    }
  }

  const featureCollection: FeatureCollection = { type: "FeatureCollection", features: outFeatures };
  const areaSqft = turf.area(featureCollection as any) * 10.763910416709722;
  return { featureCollection, pixelCount, polygonsGenerated, areaSqft };
}

function detectDrivewayAndSidewalkPolygons(
  img: RgbaImage,
  bbox: BBox,
  parcelFc: FeatureCollection,
  structureFc: FeatureCollection
): {
  drivewayGeoJSON: FeatureCollection;
  sidewalkGeoJSON: FeatureCollection;
  drivewaySqft: number;
  sidewalkSqft: number;
  drivewayPolygonsGenerated: number;
  sidewalkPolygonsGenerated: number;
} {
  const { width, height, data } = img;
  const parcelFeatures = (parcelFc.features ?? []).filter((f) => {
    const t = f?.geometry?.type;
    return t === "Polygon" || t === "MultiPolygon";
  });
  if (!parcelFeatures.length) {
    return {
      drivewayGeoJSON: { type: "FeatureCollection", features: [] },
      sidewalkGeoJSON: { type: "FeatureCollection", features: [] },
      drivewaySqft: 0,
      sidewalkSqft: 0,
      drivewayPolygonsGenerated: 0,
      sidewalkPolygonsGenerated: 0,
    };
  }

  const mask = new Uint8Array(width * height);
  const parcelMask = new Uint8Array(width * height);
  const visited = new Uint8Array(width * height);
  const nearBoundaryMask = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [lon, lat] = pixelToLngLat(x + 0.5, y + 0.5, width, height, bbox);
      const pt = turf.point([lon, lat]);
      let inside = false;
      for (const parcelFeature of parcelFeatures) {
        if (turf.booleanPointInPolygon(pt, parcelFeature as any)) {
          inside = true;
          break;
        }
      }
      if (!inside) continue;
      const idx = y * width + x;
      parcelMask[idx] = 1;
      const p = idx * 4;
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      if (!isPavedLikePixel(r, g, b)) continue;
      // Smooth texture gate to reject grass stripes/shadows.
      const textureStd = localBrightnessStd(data, width, height, x, y, 1);
      if (textureStd > 22) continue;
      const vegRatio = neighborhoodVegetationRatio(data, width, height, x, y, 2);
      if (vegRatio > 0.45) continue;
      mask[idx] = 1;
    }
  }

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (!parcelMask[idx]) continue;
      if (x <= 3 || y <= 3 || x >= width - 4 || y >= height - 4) {
        nearBoundaryMask[idx] = 1;
        continue;
      }
      if (
        !parcelMask[idx - 1] ||
        !parcelMask[idx + 1] ||
        !parcelMask[idx - width] ||
        !parcelMask[idx + width]
      ) {
        nearBoundaryMask[idx] = 1;
      }
    }
  }

  // Lighter merge to avoid shadow/lawn stripe growth.
  const dilated = new Uint8Array(mask.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let on = false;
      for (let dy = -1; dy <= 1 && !on; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (Math.abs(dx) + Math.abs(dy) > 1) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          if (mask[ny * width + nx]) {
            on = true;
            break;
          }
        }
      }
      if (on) dilated[y * width + x] = 1;
    }
  }
  mask.set(dilated);

  const bboxPoly = turf.bboxPolygon(bbox as any);
  const bboxSqft = turf.area(bboxPoly as any) * 10.763910416709722;
  const sqftPerPixel = bboxSqft / (width * height);
  const minPixels = Math.max(4, Math.ceil(45 / Math.max(sqftPerPixel, 0.000001)));
  const dirs = [-1, 0, 1];
  const driveway: any[] = [];
  const sidewalk: any[] = [];
  const parcelBoundaryLines = parcelFeatures.map((f) => turf.polygonToLine(f as any));
  const structureBuffered = structureFc.features.length
    ? turf.buffer(structureFc as any, 0.00003, { units: "degrees" })
    : null;
  const structureCentroid = structureFc.features.length ? turf.centroid(structureFc as any) : null;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (!mask[idx] || visited[idx]) continue;
      const queue = [idx];
      visited[idx] = 1;
      const component: number[] = [];
      let minX = width;
      let minY = height;
      let maxX = -1;
      let maxY = -1;
      let touchesParcelEdge = false;
      let boundaryTouchPixels = 0;
      while (queue.length) {
        const cur = queue.pop() as number;
        component.push(cur);
        const cx = cur % width;
        const cy = Math.floor(cur / width);
        if (cx < minX) minX = cx;
        if (cy < minY) minY = cy;
        if (cx > maxX) maxX = cx;
        if (cy > maxY) maxY = cy;
        for (const dy of dirs) {
          for (const dx of dirs) {
            if (!dx && !dy) continue;
            const nx = cx + dx;
            const ny = cy + dy;
            if (nx < 0 || ny < 0 || nx >= width || ny >= height) {
              touchesParcelEdge = true;
              continue;
            }
            const nidx = ny * width + nx;
            if (!parcelMask[nidx]) touchesParcelEdge = true;
            if (nearBoundaryMask[nidx]) boundaryTouchPixels += 1;
            if (!visited[nidx] && mask[nidx]) {
              visited[nidx] = 1;
              queue.push(nidx);
            }
          }
        }
      }
      if (component.length < minPixels) continue;

      const boundaryPoints: Array<[number, number]> = [];
      for (const pIdx of component) {
        const px = pIdx % width;
        const py = Math.floor(pIdx / width);
        let boundary = false;
        for (const dy of dirs) {
          for (const dx of dirs) {
            if (!dx && !dy) continue;
            const nx = px + dx;
            const ny = py + dy;
            if (nx < 0 || ny < 0 || nx >= width || ny >= height || !mask[ny * width + nx]) boundary = true;
          }
        }
        if (boundary) boundaryPoints.push([px, py]);
      }
      if (boundaryPoints.length < 3) continue;
      const hull = convexHull(boundaryPoints);
      if (hull.length < 3) continue;
      const ring = hull.map(([px, py]) => pixelToLngLat(px, py, width, height, bbox)).filter((pt) => {
        return Number.isFinite(pt[0]) && Number.isFinite(pt[1]);
      });
      if (ring.length < 3) continue;
      ring.push(ring[0]);
      let feature: any = null;
      try {
        feature = turf.polygon([ring], { source: "autodetect-paved" });
      } catch {
        feature = null;
      }
      if (!feature) continue;

      let clipped: any = null;
      for (const parcelFeature of parcelFeatures) {
        try {
          clipped = turf.intersect(turf.featureCollection([feature as any, parcelFeature as any]) as any);
        } catch {
          clipped = null;
        }
        if (clipped) break;
      }
      if (!clipped) continue;

      const areaSqft = turf.area(clipped as any) * 10.763910416709722;
      const spanX = Math.max(1, maxX - minX + 1);
      const spanY = Math.max(1, maxY - minY + 1);
      const aspect = Math.max(spanX, spanY) / Math.max(1, Math.min(spanX, spanY));
      const fillRatio = component.length / Math.max(1, spanX * spanY);
      const nearStructure =
        !!structureBuffered &&
        (() => {
          try {
            return turf.booleanIntersects(clipped as any, structureBuffered as any);
          } catch {
            return false;
          }
        })();
      const nearRoadEdge =
        (() => {
          for (const boundaryLine of parcelBoundaryLines) {
            try {
              if (turf.booleanIntersects(clipped as any, boundaryLine as any)) return true;
            } catch {
              // ignore geometry issues and continue
            }
          }
          return false;
        })() || touchesParcelEdge || boundaryTouchPixels >= Math.max(6, component.length * 0.03);
      const nearEntryPath =
        !!structureCentroid &&
        nearRoadEdge &&
        (() => {
          try {
            const nearestTargets = parcelBoundaryLines.flatMap((line) =>
              (line as any)?.type === "FeatureCollection" ? (line as any).features : [line]
            );
            if (!nearestTargets.length) return false;
            const boundaryCollection = turf.featureCollection(nearestTargets as any);
            const nearest = turf.nearestPointOnLine(boundaryCollection as any, structureCentroid as any);
            const entryLine = turf.lineString([
              (structureCentroid as any).geometry.coordinates,
              (nearest as any).geometry.coordinates,
            ]);
            const bufferedEntry = turf.buffer(entryLine as any, 0.000025, { units: "degrees" });
            return turf.booleanIntersects(clipped as any, bufferedEntry as any);
          } catch {
            return false;
          }
        })();

      // Sidewalk/front walk: elongated, narrow-ish, near road edge or structure path.
      if (
        aspect >= 3 &&
        fillRatio <= 0.58 &&
        areaSqft >= LAWN_DETECT_CONFIG.sidewalkMinSqft &&
        nearRoadEdge &&
        (nearStructure || nearEntryPath)
      ) {
        sidewalk.push({
          ...clipped,
          properties: { ...(clipped as any).properties, role: "sidewalk", source: "autodetect" },
        });
        continue;
      }

      // Driveway: larger paved body, connected to parcel edge and structure vicinity.
      if (
        areaSqft >= LAWN_DETECT_CONFIG.drivewayMinSqft &&
        aspect >= 1.3 &&
        nearRoadEdge &&
        (nearStructure || nearEntryPath || areaSqft >= 260)
      ) {
        driveway.push({
          ...clipped,
          properties: { ...(clipped as any).properties, role: "driveway", source: "autodetect" },
        });
      }
    }
  }

  const drivewayGeoJSON: FeatureCollection = { type: "FeatureCollection", features: driveway };
  const sidewalkGeoJSON: FeatureCollection = { type: "FeatureCollection", features: sidewalk };
  const drivewaySqft = Math.round(turf.area(drivewayGeoJSON as any) * 10.763910416709722);
  const sidewalkSqft = Math.round(turf.area(sidewalkGeoJSON as any) * 10.763910416709722);
  return {
    drivewayGeoJSON,
    sidewalkGeoJSON,
    drivewaySqft,
    sidewalkSqft,
    drivewayPolygonsGenerated: driveway.length,
    sidewalkPolygonsGenerated: sidewalk.length,
  };
}

function isLandscapeBedPixel(r: number, g: number, b: number) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const saturation = max - min;
  const brightness = (r + g + b) / 3;
  const greenDominant = g >= r * LAWN_DETECT_CONFIG.greenBiasR && g >= b * LAWN_DETECT_CONFIG.greenBiasB;
  if (greenDominant) return false;

  const mulchBrown = r > g && g > b && saturation >= 18 && brightness >= 50 && brightness <= 190;
  const redMulch = r >= 95 && r > g * 1.1 && saturation >= 24 && brightness <= 190;
  const rockBed = saturation < 24 && brightness >= 80 && brightness <= 170 && !isHardscapeLikePixel(r, g, b);
  return mulchBrown || redMulch || rockBed;
}

function detectLandscapeBedPolygons(
  img: RgbaImage,
  bbox: BBox,
  parcelFc: FeatureCollection,
  minSqft = LAWN_DETECT_CONFIG.landscapeBedsMinSqft
): { featureCollection: FeatureCollection; pixelCount: number; polygonsGenerated: number; areaSqft: number } {
  const { width, height, data } = img;
  const mask = new Uint8Array(width * height);
  const visited = new Uint8Array(width * height);
  const parcelFeatures = (parcelFc.features ?? []).filter((f) => {
    const t = f?.geometry?.type;
    return t === "Polygon" || t === "MultiPolygon";
  });
  if (!parcelFeatures.length) {
    return { featureCollection: { type: "FeatureCollection", features: [] }, pixelCount: 0, polygonsGenerated: 0, areaSqft: 0 };
  }

  let pixelCount = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const p = idx * 4;
      if (!isLandscapeBedPixel(data[p], data[p + 1], data[p + 2])) continue;
      const [lon, lat] = pixelToLngLat(x + 0.5, y + 0.5, width, height, bbox);
      const pt = turf.point([lon, lat]);
      let inside = false;
      for (const feature of parcelFeatures) {
        if (turf.booleanPointInPolygon(pt, feature as any)) {
          inside = true;
          break;
        }
      }
      if (!inside) continue;
      mask[idx] = 1;
      pixelCount += 1;
    }
  }

  // Light dilation to connect fragmented beds/islands.
  const dilated = new Uint8Array(mask.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let on = false;
      for (let dy = -1; dy <= 1 && !on; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          if (mask[ny * width + nx]) {
            on = true;
            break;
          }
        }
      }
      if (on) dilated[y * width + x] = 1;
    }
  }
  mask.set(dilated);

  const bboxPoly = turf.bboxPolygon(bbox as any);
  const bboxSqft = turf.area(bboxPoly as any) * 10.763910416709722;
  const sqftPerPixel = bboxSqft / (width * height);
  const minPixels = Math.max(4, Math.ceil(minSqft / Math.max(sqftPerPixel, 0.000001)));
  const dirs = [-1, 0, 1];
  const outFeatures: any[] = [];
  let polygonsGenerated = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (!mask[idx] || visited[idx]) continue;
      const queue = [idx];
      visited[idx] = 1;
      const component: number[] = [];

      while (queue.length) {
        const cur = queue.pop() as number;
        component.push(cur);
        const cx = cur % width;
        const cy = Math.floor(cur / width);
        for (const dy of dirs) {
          for (const dx of dirs) {
            if (!dx && !dy) continue;
            const nx = cx + dx;
            const ny = cy + dy;
            if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
            const nidx = ny * width + nx;
            if (!visited[nidx] && mask[nidx]) {
              visited[nidx] = 1;
              queue.push(nidx);
            }
          }
        }
      }

      if (component.length < minPixels) continue;
      const boundaryPoints: Array<[number, number]> = [];
      for (const p of component) {
        const px = p % width;
        const py = Math.floor(p / width);
        let boundary = false;
        for (const dy of dirs) {
          for (const dx of dirs) {
            if (!dx && !dy) continue;
            const nx = px + dx;
            const ny = py + dy;
            if (nx < 0 || ny < 0 || nx >= width || ny >= height || !mask[ny * width + nx]) boundary = true;
          }
        }
        if (boundary) boundaryPoints.push([px, py]);
      }
      if (boundaryPoints.length < 3) continue;
      const hull = convexHull(boundaryPoints);
      if (hull.length < 3) continue;
      const ring = hull.map(([px, py]) => pixelToLngLat(px, py, width, height, bbox)).filter((pt) => {
        return Number.isFinite(pt[0]) && Number.isFinite(pt[1]);
      });
      if (ring.length < 3) continue;
      ring.push(ring[0]);

      try {
        const rawFeature = turf.polygon([ring], { role: "landscape_bed", source: "autodetect" });
        for (const parcelFeature of parcelFeatures) {
          let clipped: any = null;
          try {
            clipped = turf.intersect(turf.featureCollection([rawFeature as any, parcelFeature as any]) as any);
          } catch {
            clipped = null;
          }
          if (!clipped) continue;
          const sqft = turf.area(clipped as any) * 10.763910416709722;
          polygonsGenerated += 1;
          if (sqft < minSqft) continue;
          outFeatures.push({
            ...clipped,
            properties: {
              ...(clipped as any).properties,
              role: "landscape_bed",
              source: "autodetect",
            },
          });
        }
      } catch {
        continue;
      }
    }
  }

  const featureCollection: FeatureCollection = { type: "FeatureCollection", features: outFeatures };
  const areaSqft = turf.area(featureCollection as any) * 10.763910416709722;
  return { featureCollection, pixelCount, polygonsGenerated, areaSqft };
}

function subtractHardscapeFromLawn(
  lawn: FeatureCollection,
  hardscape: FeatureCollection,
  landscapeBeds: FeatureCollection,
  additionalExcludes?: FeatureCollection[]
): { lawnGeoJSON: FeatureCollection; hardscapeGeoJSON: FeatureCollection; landscapeBedsGeoJSON: FeatureCollection } {
  console.log("HARDSCAPE PIPELINE START");
  const minSqft = 50;
  const simplifyTolerance = 0.000002;

  const polygonFeatures = (fc: FeatureCollection) => {
    const out: any[] = [];
    for (const f of fc.features ?? []) {
      const t = f?.geometry?.type;
      if (t === "Polygon") {
        out.push(f);
        continue;
      }
      if (t === "MultiPolygon") {
        const coords = f?.geometry?.coordinates;
        if (!Array.isArray(coords)) continue;
        for (const poly of coords) {
          out.push({
            type: "Feature",
            properties: { ...(f?.properties || {}) },
            geometry: { type: "Polygon", coordinates: poly },
          });
        }
      }
    }
    return out;
  };

  const unionAll = (features: any[]) => {
    if (!features.length) return null;
    if (features.length === 1) return features[0];
    try {
      return turf.union(turf.featureCollection(features as any) as any);
    } catch {
      return features[0];
    }
  };

  const cleanAndValidate = (feature: any, parcelUnion: any, role: "lawn" | "hardscape" | "landscape_bed") => {
    let clipped: any = null;
    try {
      clipped = turf.intersect(turf.featureCollection([parcelUnion as any, feature as any]) as any);
    } catch {
      clipped = null;
    }
    if (!clipped) return null;
    try {
      clipped = turf.cleanCoords(clipped as any);
      clipped = turf.simplify(clipped as any, { tolerance: simplifyTolerance, highQuality: false });
      clipped = turf.cleanCoords(clipped as any);
    } catch {
      return null;
    }
    const areaSqft = turf.area(clipped as any) * 10.763910416709722;
    if (areaSqft < minSqft) return null;
    try {
      const k = turf.kinks(clipped as any);
      if (Array.isArray((k as any)?.features) && (k as any).features.length > 0) return null;
    } catch {
      // keep geometry if kink check fails unexpectedly
    }
    return {
      ...clipped,
      properties: {
        ...(clipped?.properties || {}),
        role,
        source: "autodetect",
      },
    };
  };

  const parcelParts = polygonFeatures(lawn);
  if (!parcelParts.length) {
    return {
      lawnGeoJSON: { type: "FeatureCollection", features: [] },
      hardscapeGeoJSON: { type: "FeatureCollection", features: [] },
      landscapeBedsGeoJSON: { type: "FeatureCollection", features: [] },
    };
  }
  const parcelUnion = unionAll(parcelParts);
  if (!parcelUnion) {
    return {
      lawnGeoJSON: { type: "FeatureCollection", features: [] },
      hardscapeGeoJSON: { type: "FeatureCollection", features: [] },
      landscapeBedsGeoJSON: { type: "FeatureCollection", features: [] },
    };
  }

  // 1) clip hardscape to parcel
  const hardscapeParts = polygonFeatures(hardscape);
  const clippedHardscapeParts = hardscapeParts
    .map((f) => cleanAndValidate(f, parcelUnion, "hardscape"))
    .filter(Boolean);
  const clipHardscape: FeatureCollection = {
    type: "FeatureCollection",
    features: clippedHardscapeParts as any[],
  };
  console.log("HARDSCAPE POLYGONS GENERATED", {
    clippedCount: clipHardscape.features.length,
  });

  // 2) union all hardscape polygons
  const mergedHardscape = unionAll(clipHardscape.features as any[]);
  console.log("HARDSCAPE UNION COMPLETE", {
    hasMerged: !!mergedHardscape,
  });

  // clip landscape beds to parcel
  const landscapeBedParts = polygonFeatures(landscapeBeds);
  const clippedLandscapeBedParts = landscapeBedParts
    .map((f) => cleanAndValidate(f, parcelUnion, "landscape_bed"))
    .filter(Boolean);
  const clipLandscapeBeds: FeatureCollection = {
    type: "FeatureCollection",
    features: clippedLandscapeBedParts as any[],
  };
  const mergedLandscapeBeds = unionAll(clipLandscapeBeds.features as any[]);

  const additionalMerged = additionalExcludes?.length
    ? unionAll(
        additionalExcludes
          .flatMap((fc) => polygonFeatures(fc))
          .map((f) => cleanAndValidate(f, parcelUnion, "hardscape"))
          .filter(Boolean) as any[]
      )
    : null;

  // 3) lawn = parcel - merged(hardscape + landscape beds + paved surfaces)
  const mergedExcludes = unionAll([mergedHardscape, mergedLandscapeBeds, additionalMerged].filter(Boolean) as any[]);
  let lawnGeom: any = parcelUnion;
  if (mergedExcludes) {
    try {
      lawnGeom =
        turf.difference(
          turf.featureCollection([parcelUnion as any, mergedExcludes as any]) as any
        ) ?? parcelUnion;
    } catch {
      lawnGeom = parcelUnion;
    }
  }
  console.log("PARCEL DIFFERENCE COMPLETE", {
    usedMergedHardscape: !!mergedHardscape,
    usedMergedLandscapeBeds: !!mergedLandscapeBeds,
    lawnGeomType: lawnGeom?.geometry?.type ?? null,
  });

  // 4,5,6) clean/simplify, filter smalls, keep inside parcel only
  const lawnParts = polygonFeatures({
    type: "FeatureCollection",
    features: [lawnGeom],
  });
  const finalLawnFeatures = lawnParts
    .map((f) => cleanAndValidate(f, parcelUnion, "lawn"))
    .filter(Boolean);
  const cleanHardscapeParts = polygonFeatures({
    type: "FeatureCollection",
    features: mergedHardscape ? [mergedHardscape] : [],
  })
    .map((f) => cleanAndValidate(f, parcelUnion, "hardscape"))
    .filter(Boolean);
  const cleanLandscapeBedParts = polygonFeatures({
    type: "FeatureCollection",
    features: mergedLandscapeBeds ? [mergedLandscapeBeds] : [],
  })
    .map((f) => cleanAndValidate(f, parcelUnion, "landscape_bed"))
    .filter(Boolean);

  return {
    lawnGeoJSON: {
      type: "FeatureCollection",
      features: finalLawnFeatures as any[],
    },
    hardscapeGeoJSON: {
      type: "FeatureCollection",
      features: cleanHardscapeParts as any[],
    },
    landscapeBedsGeoJSON: {
      type: "FeatureCollection",
      features: cleanLandscapeBedParts as any[],
    },
  };
}

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => ({}));
    console.log("[lawn-api] request body", body);
    console.log("[lawn-api] request payload received", {
      hasParcelFC: !!body?.parcelFC,
      hasParcelGeometry: !!body?.parcelGeometry,
      hasBbox: !!body?.bbox,
    });
    const rawParcelFc = toParcelFeatureCollection(body);
    if (!rawParcelFc) {
      console.error("[lawn-api] missing required parcel geometry fields");
      return emptyLawnResponse("missing_parcel_geometry");
    }

    const parcelFeatures = (rawParcelFc.features ?? []).filter((feature: any) => {
      const type = feature?.geometry?.type;
      const valid = type === "Polygon" || type === "MultiPolygon";
      if (!valid) {
        console.warn("[lawn-api] skipping invalid geometry type", { geometryType: type ?? null });
      } else {
        console.log("[lawn-api] parcel feature geometry type", { geometryType: type });
      }
      return valid;
    });
    const parcelFc: FeatureCollection = {
      type: "FeatureCollection",
      features: parcelFeatures,
    };
    if (!parcelFc.features.length) {
      console.error("[lawn-api] no valid polygon parcel features");
      return emptyLawnResponse("no_valid_parcel_features");
    }
    console.log("[lawn-api] parcel feature count", { count: parcelFc.features.length });

    const bbox = getRequestBBox(body, parcelFc);
    if (!bbox) {
      console.error("[lawn-api] missing required bbox");
      return emptyLawnResponse("missing_bbox");
    }
    console.log("[lawn-api] bbox used", { bbox, config: LAWN_DETECT_CONFIG });
    let fetched: { buffer: Buffer; contentType: string };
    try {
      fetched = await fetchMapboxStaticImage(bbox);
    } catch (err) {
      const details = toErrDetails(err);
      console.error("[lawn-api] static image fetch failed", details);
      return emptyLawnResponse("static_image_fetch_failed", { details: details.message });
    }
    console.log("[lawn-api] image fetched successfully", {
      bytes: fetched.buffer.byteLength,
      contentType: fetched.contentType || null,
    });

    let image: RgbaImage;
    try {
      image = await decodeImageRgba(fetched.buffer, fetched.contentType);
    } catch (err) {
      const details = toErrDetails(err);
      console.error("[lawn-api] image decode failed", details);
      return emptyLawnResponse("image_decode_failed", { details: details.message });
    }

    if (!SEGMENTATION_API_URL) {
      return emptyLawnResponse("semantic_segmentation_unavailable", {
        details: "Set SEGMENTATION_API_URL (or AUTODETECT_SEGMENTATION_URL).",
      });
    }

    const tileBboxes = splitBboxIntoTiles(bbox, 2, 2);
    const grassTiles: FeatureCollection[] = [];
    const roofTiles: FeatureCollection[] = [];
    const drivewayTiles: FeatureCollection[] = [];
    const sidewalkTiles: FeatureCollection[] = [];
    const bedTiles: FeatureCollection[] = [];
    const treeTiles: FeatureCollection[] = [];
    const roadTiles: FeatureCollection[] = [];
    let grassPixels = 0;
    let roofPixels = 0;
    let drivewayPixels = 0;
    let sidewalkPixels = 0;
    let bedPixels = 0;
    let treePixels = 0;
    let roadPixels = 0;

    for (const tileBbox of tileBboxes) {
      const tileFetched = await fetchMapboxStaticImage(tileBbox);
      const tileImage = await decodeImageRgba(tileFetched.buffer, tileFetched.contentType);
      const masks = await requestSemanticSegmentationMasks(
        tileImage,
        tileFetched.buffer,
        tileFetched.contentType
      );
      if (!masks) {
        return emptyLawnResponse("semantic_masks_missing");
      }
      grassPixels += countMaskPixels(masks.grass);
      roofPixels += countMaskPixels(masks.roof);
      drivewayPixels += countMaskPixels(masks.driveway);
      sidewalkPixels += countMaskPixels(masks.sidewalk);
      bedPixels += countMaskPixels(masks.landscape_beds);
      treePixels += countMaskPixels(masks.tree_canopy);
      roadPixels += countMaskPixels(masks.road);

      if (masks.grass) {
        grassTiles.push(
          maskToParcelClippedPolygons(
            masks.grass,
            tileImage.width,
            tileImage.height,
            tileBbox,
            parcelFc,
            "lawn",
            LAWN_DETECT_CONFIG.minSqft
          )
        );
      }
      if (masks.roof) {
        roofTiles.push(
          maskToParcelClippedPolygons(
            masks.roof,
            tileImage.width,
            tileImage.height,
            tileBbox,
            parcelFc,
            "hardscape",
            LAWN_DETECT_CONFIG.hardscapeMinSqft
          )
        );
      }
      if (masks.driveway) {
        drivewayTiles.push(
          maskToParcelClippedPolygons(
            masks.driveway,
            tileImage.width,
            tileImage.height,
            tileBbox,
            parcelFc,
            "driveway",
            LAWN_DETECT_CONFIG.drivewayMinSqft
          )
        );
      }
      if (masks.sidewalk) {
        sidewalkTiles.push(
          maskToParcelClippedPolygons(
            masks.sidewalk,
            tileImage.width,
            tileImage.height,
            tileBbox,
            parcelFc,
            "sidewalk",
            LAWN_DETECT_CONFIG.sidewalkMinSqft
          )
        );
      }
      if (masks.landscape_beds) {
        bedTiles.push(
          maskToParcelClippedPolygons(
            masks.landscape_beds,
            tileImage.width,
            tileImage.height,
            tileBbox,
            parcelFc,
            "landscape_bed",
            LAWN_DETECT_CONFIG.landscapeBedsMinSqft
          )
        );
      }
      if (masks.tree_canopy) {
        treeTiles.push(
          maskToParcelClippedPolygons(
            masks.tree_canopy,
            tileImage.width,
            tileImage.height,
            tileBbox,
            parcelFc,
            "tree_canopy",
            80
          )
        );
      }
      if (masks.road) {
        roadTiles.push(
          maskToParcelClippedPolygons(
            masks.road,
            tileImage.width,
            tileImage.height,
            tileBbox,
            parcelFc,
            "road",
            120
          )
        );
      }
    }

    const semanticGrass = mergeFeatureCollections(...grassTiles);
    const semanticRoof = mergeFeatureCollections(...roofTiles);
    const semanticDriveway = mergeFeatureCollections(...drivewayTiles);
    const semanticSidewalk = mergeFeatureCollections(...sidewalkTiles);
    const semanticBeds = mergeFeatureCollections(...bedTiles);
    const semanticTreeGeo = mergeFeatureCollections(...treeTiles);
    const semanticRoadGeo = mergeFeatureCollections(...roadTiles);

    const sourceLabel = "semantic-segmentation";
    const detected = {
      featureCollection: semanticGrass,
      stats: {
        vegetationPixelCount: grassPixels,
        polygonsGeneratedBeforeFiltering: semanticGrass.features.length,
        polygonsRemainingAfterFiltering: semanticGrass.features.length,
        fallbackTriggered: false,
        fallbackPolygonArea: 0,
        fallbackRejectedReason: null,
        hardscapePixelCount: roofPixels,
        hardscapePolygonsGenerated: semanticRoof.features.length,
        hardscapeAreaSqft: Math.round(turf.area(semanticRoof as any) * 10.763910416709722),
        landscapeBedsPixelCount: bedPixels,
        landscapeBedsPolygonsGenerated: semanticBeds.features.length,
        landscapeBedsSqft: Math.round(turf.area(semanticBeds as any) * 10.763910416709722),
        drivewayPolygonsGenerated: semanticDriveway.features.length,
        drivewaySqft: Math.round(turf.area(semanticDriveway as any) * 10.763910416709722),
        sidewalkPolygonsGenerated: semanticSidewalk.features.length,
        sidewalkSqft: Math.round(turf.area(semanticSidewalk as any) * 10.763910416709722),
        finalLawnSqft: 0,
      },
    };
    const hardscapeDetected = {
      featureCollection: semanticRoof,
      pixelCount: roofPixels,
      polygonsGenerated: semanticRoof.features.length,
      areaSqft: turf.area(semanticRoof as any) * 10.763910416709722,
    };
    const structureOnlyHardscape: FeatureCollection = semanticRoof;
    const pavedDetected = {
      drivewayGeoJSON: semanticDriveway,
      sidewalkGeoJSON: semanticSidewalk,
      drivewaySqft: Math.round(turf.area(semanticDriveway as any) * 10.763910416709722),
      sidewalkSqft: Math.round(turf.area(semanticSidewalk as any) * 10.763910416709722),
      drivewayPolygonsGenerated: semanticDriveway.features.length,
      sidewalkPolygonsGenerated: semanticSidewalk.features.length,
    };
    const landscapeBedsDetected = {
      featureCollection: semanticBeds,
      pixelCount: bedPixels,
      polygonsGenerated: semanticBeds.features.length,
      areaSqft: turf.area(semanticBeds as any) * 10.763910416709722,
    };
    console.log("[lawn-api] semantic class pixels", {
      grassPixels,
      roofPixels,
      drivewayPixels,
      sidewalkPixels,
      bedPixels,
      treePixels,
      roadPixels,
    });

    const geometry = subtractHardscapeFromLawn(
      detected.featureCollection,
      structureOnlyHardscape,
      landscapeBedsDetected.featureCollection,
      [pavedDetected.drivewayGeoJSON, pavedDetected.sidewalkGeoJSON, semanticRoadGeo, semanticTreeGeo]
    );
    const featureCollection = geometry.lawnGeoJSON;
    const cleanHardscapeGeoJSON = geometry.hardscapeGeoJSON;
    const cleanLandscapeBedsGeoJSON = geometry.landscapeBedsGeoJSON;
    const estimatedLawnSqft = Math.round(turf.area(featureCollection as any) * 10.763910416709722);
    detected.stats.hardscapePixelCount = hardscapeDetected.pixelCount;
    detected.stats.hardscapePolygonsGenerated = cleanHardscapeGeoJSON.features.length;
    detected.stats.hardscapeAreaSqft = Math.round(turf.area(cleanHardscapeGeoJSON as any) * 10.763910416709722);
    detected.stats.landscapeBedsPixelCount = landscapeBedsDetected.pixelCount;
    detected.stats.landscapeBedsPolygonsGenerated = cleanLandscapeBedsGeoJSON.features.length;
    detected.stats.landscapeBedsSqft = Math.round(turf.area(cleanLandscapeBedsGeoJSON as any) * 10.763910416709722);
    detected.stats.drivewayPolygonsGenerated = pavedDetected.drivewayPolygonsGenerated;
    detected.stats.drivewaySqft = pavedDetected.drivewaySqft;
    detected.stats.sidewalkPolygonsGenerated = pavedDetected.sidewalkPolygonsGenerated;
    detected.stats.sidewalkSqft = pavedDetected.sidewalkSqft;
    detected.stats.finalLawnSqft = estimatedLawnSqft;
    console.log("[lawn-api] hardscape stats", {
      hardscapePixelCount: hardscapeDetected.pixelCount,
      hardscapePolygonsGenerated: cleanHardscapeGeoJSON.features.length,
      hardscapeAreaSqft: Math.round(turf.area(cleanHardscapeGeoJSON as any) * 10.763910416709722),
      drivewaySqft: pavedDetected.drivewaySqft,
      sidewalkSqft: pavedDetected.sidewalkSqft,
      finalLawnSqft: estimatedLawnSqft,
    });
    console.log("[lawn-api] vegetationPixelCount", { vegetationPixelCount: detected.stats.vegetationPixelCount });
    console.log("[lawn-api] vegetation stats", {
      vegetationPixelCount: detected.stats.vegetationPixelCount,
      polygonsGeneratedBeforeFiltering: detected.stats.polygonsGeneratedBeforeFiltering,
      polygonsRemainingAfterFiltering: detected.stats.polygonsRemainingAfterFiltering,
      fallbackTriggered: detected.stats.fallbackTriggered,
      fallbackPolygonArea: detected.stats.fallbackPolygonArea,
      fallbackRejectedReason: detected.stats.fallbackRejectedReason,
      hardscapePixelCount: detected.stats.hardscapePixelCount,
      hardscapePolygonsGenerated: detected.stats.hardscapePolygonsGenerated,
      hardscapeAreaSqft: detected.stats.hardscapeAreaSqft,
      landscapeBedsPixelCount: detected.stats.landscapeBedsPixelCount,
      landscapeBedsPolygonsGenerated: detected.stats.landscapeBedsPolygonsGenerated,
      landscapeBedsSqft: detected.stats.landscapeBedsSqft,
      drivewayPolygonsGenerated: detected.stats.drivewayPolygonsGenerated,
      drivewaySqft: detected.stats.drivewaySqft,
      sidewalkPolygonsGenerated: detected.stats.sidewalkPolygonsGenerated,
      sidewalkSqft: detected.stats.sidewalkSqft,
      finalLawnSqft: detected.stats.finalLawnSqft,
      estimatedLawnSqft,
    });

    return jsonOk({
      found: featureCollection.features.length > 0,
      source: sourceLabel,
      lawnGeoJSON: featureCollection,
      hardscapeGeoJSON: cleanHardscapeGeoJSON,
      drivewayGeoJSON: pavedDetected.drivewayGeoJSON,
      sidewalkGeoJSON: pavedDetected.sidewalkGeoJSON,
      landscapeBedsGeoJSON: cleanLandscapeBedsGeoJSON,
      featureCollection,
      estimatedLawnSqft,
      landscapeBedsSqft: detected.stats.landscapeBedsSqft,
      drivewaySqft: detected.stats.drivewaySqft,
      sidewalkSqft: detected.stats.sidewalkSqft,
      stats: detected.stats,
    });
  } catch (err: unknown) {
    const details = toErrDetails(err);
    console.error("[lawn-api] request failed", details.message, details.stack);
    return emptyLawnResponse("unhandled_exception", { details: details.message });
  }
}
