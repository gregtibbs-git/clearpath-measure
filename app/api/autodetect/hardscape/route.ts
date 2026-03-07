import { NextResponse } from "next/server";
import * as turf from "@turf/turf";
import { inflateSync } from "node:zlib";
import sharp from "sharp";

type BBox = [number, number, number, number];
type FeatureCollection = { type: "FeatureCollection"; features: any[] };
type RgbaImage = { width: number; height: number; data: Uint8Array };
const MAPBOX_TOKEN = process.env.MAPBOX_TOKEN || process.env.NEXT_PUBLIC_MAPBOX_TOKEN;
const SEGMENTATION_API_URL = process.env.SEGMENTATION_API_URL || process.env.AUTODETECT_SEGMENTATION_URL;
const SEGMENTATION_API_TOKEN = process.env.SEGMENTATION_API_TOKEN || process.env.AUTODETECT_SEGMENTATION_TOKEN;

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

function toBBox(input: unknown): BBox | null {
  if (!Array.isArray(input) || input.length !== 4) return null;
  const nums = input.map((v) => Number(v));
  if (nums.some((v) => !Number.isFinite(v))) return null;
  return [nums[0], nums[1], nums[2], nums[3]];
}

function getRequestBBox(body: any): BBox | null {
  const direct = toBBox(body?.bbox);
  if (direct) return direct;

  const parcelFc = body?.parcelFC;
  if (parcelFc?.type === "FeatureCollection" && Array.isArray(parcelFc?.features) && parcelFc.features.length > 0) {
    return turf.bbox(parcelFc as any) as BBox;
  }

  const parcelGeometry = body?.parcelGeometry;
  if (parcelGeometry?.type && parcelGeometry?.coordinates) {
    const fc = {
      type: "FeatureCollection",
      features: [{ type: "Feature", properties: {}, geometry: parcelGeometry }],
    };
    return turf.bbox(fc as any) as BBox;
  }

  return null;
}

async function fetchNearmapImage(bbox: BBox) {
  const apiKey = process.env.NEARMAP_API_KEY;
  const endpoint = process.env.NEARMAP_IMAGE_ENDPOINT;
  if (!apiKey || !endpoint) return null;

  const params = new URLSearchParams({
    minLon: String(bbox[0]),
    minLat: String(bbox[1]),
    maxLon: String(bbox[2]),
    maxLat: String(bbox[3]),
  });

  const url = `${endpoint}?${params.toString()}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${apiKey}` },
    cache: "no-store",
  });
  if (!res.ok) return null;

  const contentType = res.headers.get("content-type") || "image/jpeg";
  const bytes = Buffer.from(await res.arrayBuffer()).toString("base64");
  return { contentType, base64: bytes };
}

async function fetchMapboxStaticImage(bbox: BBox): Promise<{ buffer: Buffer; contentType: string }> {
  if (!MAPBOX_TOKEN) throw new Error("Missing Mapbox token. Set MAPBOX_TOKEN or NEXT_PUBLIC_MAPBOX_TOKEN.");
  const bboxArg = `${bbox[0]},${bbox[1]},${bbox[2]},${bbox[3]}`;
  const url = `https://api.mapbox.com/styles/v1/mapbox/satellite-v9/static/[${bboxArg}]/512x512?logo=false&attribution=false&access_token=${encodeURIComponent(
    MAPBOX_TOKEN
  )}`;
  const res = await fetch(url, {
    cache: "no-store",
    headers: { Accept: "image/png,image/jpeg" },
  });
  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  console.log("[hardscape-api] image fetch response", {
    status: res.status,
    contentType: contentType || null,
  });
  if (!res.ok) {
    throw new Error(`Mapbox static image fetch failed (${res.status})`);
  }
  return { buffer: Buffer.from(await res.arrayBuffer()), contentType };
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
    offset += 4; // crc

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
  const bytesPerPixel = channels;
  const scanlineLen = width * bytesPerPixel;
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
      const left = i >= bytesPerPixel ? curr[i - bytesPerPixel] : 0;
      const up = prev[i];
      const upLeft = i >= bytesPerPixel ? prev[i - bytesPerPixel] : 0;
      if (filter === 1) curr[i] = (curr[i] + left) & 0xff;
      else if (filter === 2) curr[i] = (curr[i] + up) & 0xff;
      else if (filter === 3) curr[i] = (curr[i] + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) curr[i] = (curr[i] + paeth(left, up, upLeft)) & 0xff;
    }

    for (let x = 0; x < width; x++) {
      const p = x * bytesPerPixel;
      out[outPtr++] = curr[p];
      out[outPtr++] = curr[p + 1];
      out[outPtr++] = curr[p + 2];
      out[outPtr++] = channels === 4 ? curr[p + 3] : 255;
    }

    prev.set(curr);
  }

  return { width, height, data: out };
}

async function decodeImageRgba(buffer: Buffer, contentType: string): Promise<RgbaImage> {
  const ct = (contentType || "").toLowerCase();
  if (ct.includes("image/png")) {
    console.log("[hardscape-api] decoder used", { decoder: "png" });
    const img = parsePngRgba(buffer);
    console.log("[hardscape-api] decode succeeded", { decoder: "png", width: img.width, height: img.height });
    return img;
  }
  if (ct.includes("image/jpeg") || ct.includes("image/jpg")) {
    console.log("[hardscape-api] decoder used", { decoder: "jpeg" });
    const out = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const img: RgbaImage = {
      width: out.info.width,
      height: out.info.height,
      data: new Uint8Array(out.data),
    };
    console.log("[hardscape-api] decode succeeded", { decoder: "jpeg", width: img.width, height: img.height });
    return img;
  }
  throw new Error(`Unsupported image format from Mapbox: ${contentType || "unknown"}`);
}

function normalizeMask2d(rawMask: any, width: number, height: number): Uint8Array | null {
  if (!rawMask) return null;
  const out = new Uint8Array(width * height);
  if (Array.isArray(rawMask) && rawMask.length === height && Array.isArray(rawMask[0])) {
    for (let y = 0; y < height; y++) {
      const row = rawMask[y];
      if (!Array.isArray(row)) return null;
      for (let x = 0; x < width; x++) out[y * width + x] = Number(row[x]) > 0 ? 1 : 0;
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

async function requestSemanticHardscapeMask(
  image: RgbaImage,
  imageBuffer: Buffer,
  contentType: string
): Promise<Uint8Array | null> {
  if (!SEGMENTATION_API_URL) return null;
  const resp = await fetch(SEGMENTATION_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(SEGMENTATION_API_TOKEN ? { Authorization: `Bearer ${SEGMENTATION_API_TOKEN}` } : {}),
    },
    body: JSON.stringify({
      imageBase64: imageBuffer.toString("base64"),
      imageContentType: contentType || "image/png",
      width: image.width,
      height: image.height,
      classes: ["roof", "driveway", "sidewalk", "road"],
    }),
    cache: "no-store",
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`Segmentation API failed (${resp.status}): ${body.slice(0, 200)}`);
  }
  const json = await resp.json();
  const masks = json?.masks || {};
  const roof = normalizeMask2d(masks.roof, image.width, image.height);
  const driveway = normalizeMask2d(masks.driveway, image.width, image.height);
  const sidewalk = normalizeMask2d(masks.sidewalk, image.width, image.height);
  const road = normalizeMask2d(masks.road, image.width, image.height);
  if (!roof && !driveway && !sidewalk && !road) return null;
  const out = new Uint8Array(image.width * image.height);
  const sources = [roof, driveway, sidewalk, road].filter(Boolean) as Uint8Array[];
  for (const src of sources) {
    for (let i = 0; i < out.length; i++) {
      if (src[i]) out[i] = 1;
    }
  }
  return out;
}

function rgbaToHardscapeMask(img: RgbaImage) {
  const { width, height, data } = img;
  const mask = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < mask.length; i++, p += 4) {
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    // Reject vegetation-like pixels before gray/chroma thresholding.
    const exg = 2 * g - r - b;
    const vegetationLike = g >= r * 1.1 && g >= b * 1.08 && exg >= 14;
    if (vegetationLike) {
      mask[i] = 0;
      continue;
    }
    // Bright and fairly neutral surfaces (driveways/sidewalks).
    const gray = 0.299 * r + 0.587 * g + 0.114 * b;
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    mask[i] = gray >= 170 && chroma <= 50 ? 1 : 0;
  }
  return mask;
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

function detectHardscapePolygons(
  img: RgbaImage,
  bbox: BBox,
  minSqft = 80,
  providedMask?: Uint8Array | null
): { featureCollection: FeatureCollection; hardscapePixelCount: number; hardscapePolygonsGenerated: number; hardscapeAreaSqft: number } {
  const { width, height } = img;
  const mask = providedMask && providedMask.length === width * height ? providedMask : rgbaToHardscapeMask(img);
  const visited = new Uint8Array(mask.length);
  let hardscapePixelCount = 0;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i]) hardscapePixelCount += 1;
  }

  const bboxPoly = turf.bboxPolygon(bbox as any);
  const bboxSqft = turf.area(bboxPoly as any) * 10.763910416709722;
  const sqftPerPixel = bboxSqft / (width * height);
  const minPixels = Math.max(4, Math.ceil(minSqft / Math.max(sqftPerPixel, 0.000001)));

  const features: any[] = [];
  let hardscapePolygonsGenerated = 0;
  const dirs = [-1, 0, 1];

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (!mask[idx] || visited[idx]) continue;

      const queue: number[] = [idx];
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
            if (Math.abs(dx) + Math.abs(dy) > 1) continue;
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
            if (nx < 0 || ny < 0 || nx >= width || ny >= height) {
              boundary = true;
              continue;
            }
            if (!mask[ny * width + nx]) boundary = true;
          }
        }
        if (boundary) boundaryPoints.push([px, py]);
      }

      if (boundaryPoints.length < 3) continue;
      const hull = convexHull(boundaryPoints);
      if (hull.length < 3) continue;
      const ring = hull.map(([px, py]) => pixelToLngLat(px, py, width, height, bbox));
      ring.push(ring[0]);

      const feature = {
        type: "Feature",
        properties: {
          role: "exclude",
          excludeType: "hardscape",
          source: "autodetect",
        },
        geometry: { type: "Polygon", coordinates: [ring] },
      };

      const simplified = turf.simplify(feature as any, {
        tolerance: Math.max((bbox[2] - bbox[0]) / 1500, 0.000001),
        highQuality: false,
      });
      const sqft = turf.area(simplified as any) * 10.763910416709722;
      if (sqft < minSqft) continue;
      features.push(simplified);
      hardscapePolygonsGenerated += 1;
    }
  }

  const featureCollection: FeatureCollection = { type: "FeatureCollection", features };
  const hardscapeAreaSqft = Math.round(turf.area(featureCollection as any) * 10.763910416709722);
  return { featureCollection, hardscapePixelCount, hardscapePolygonsGenerated, hardscapeAreaSqft };
}

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => ({}));
    console.log("[hardscape-api] request start", {
      hasParcelFC: !!body?.parcelFC,
      hasParcelGeometry: !!body?.parcelGeometry,
      hasBbox: !!body?.bbox,
    });
    const bbox = getRequestBBox(body);
    if (!bbox) return jsonErr("Missing parcel geometry or bbox", 400);

    // Keep optional Nearmap call for compatibility with current integration points.
    await fetchNearmapImage(bbox).catch(() => null);
    const fetched = await fetchMapboxStaticImage(bbox);
    const image = await decodeImageRgba(fetched.buffer, fetched.contentType);
    let semanticMask: Uint8Array | null = null;
    if (SEGMENTATION_API_URL) {
      try {
        semanticMask = await requestSemanticHardscapeMask(image, fetched.buffer, fetched.contentType);
      } catch (segErr: any) {
        console.error("[hardscape-api] semantic segmentation failed, fallback threshold", {
          message: segErr?.message || String(segErr),
        });
      }
    }
    const detected = detectHardscapePolygons(image, bbox, 80, semanticMask);
    const fc = detected.featureCollection;
    console.log("[hardscape-api] stats", {
      hardscapePixelCount: detected.hardscapePixelCount,
      hardscapePolygonsGenerated: detected.hardscapePolygonsGenerated,
      hardscapeAreaSqft: detected.hardscapeAreaSqft,
    });

    return jsonOk({
      found: fc.features.length > 0,
      source: semanticMask ? "semantic-segmentation" : "mapbox-static-threshold",
      featureCollection: fc,
      hardscapePixelCount: detected.hardscapePixelCount,
      hardscapePolygonsGenerated: detected.hardscapePolygonsGenerated,
      hardscapeAreaSqft: detected.hardscapeAreaSqft,
    });
  } catch (err: any) {
    console.error("[hardscape-api] request failed", {
      message: err?.message || String(err),
      stack: err?.stack,
    });
    return jsonErr("Hardscape autodetect failed", 500, {
      details: err?.message || String(err),
    });
  }
}
