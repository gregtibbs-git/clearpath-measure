"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import mapboxgl from "mapbox-gl";
import MapboxDraw from "@mapbox/mapbox-gl-draw";
import MapboxGeocoder from "@mapbox/mapbox-gl-geocoder";
import * as turf from "@turf/turf";

type ServiceType = "Mow" | "Mow+Trim" | "Full";
type ConditionType = "Normal" | "Overgrown";
type FrequencyType = "Weekly" | "Biweekly" | "One-time";
type ExcludeType = "hardscape" | "nomow";
type ParcelRenderStatus = "OK" | "FIXED" | "FAILED" | "FAILED: PROJECTION";

const PARCEL_SOURCE_ID = "parcel-boundary-src";
const PARCEL_FILL_LAYER_ID = "parcel-boundary-fill";
const PARCEL_LINE_LAYER_ID = "parcel-boundary-line";
const LAWN_SOURCE_ID = "lawn-detect-src";
const LAWN_FILL_LAYER_ID = "lawn-detect-fill";
const LAWN_LINE_LAYER_ID = "lawn-detect-line";
const AUTO_HARDSCAPE_SOURCE_ID = "hardscape-detect-src";
const AUTO_HARDSCAPE_FILL_LAYER_ID = "hardscape-detect-fill";
const AUTO_HARDSCAPE_LINE_LAYER_ID = "hardscape-detect-line";
const LANDSCAPE_BEDS_SOURCE_ID = "landscape-beds-src";
const LANDSCAPE_BEDS_FILL_LAYER_ID = "landscape-beds-fill";
const LANDSCAPE_BEDS_LINE_LAYER_ID = "landscape-beds-line";

function runWhenStyleReady(map: mapboxgl.Map | null, fn: () => void) {
  if (!map) return;
  if (map.isStyleLoaded && map.isStyleLoaded()) {
    fn();
    return;
  }
  if ((map as any).__cp_style_waiting) return;
  (map as any).__cp_style_waiting = true;
  map.once("style.load", () => {
    (map as any).__cp_style_waiting = false;
    fn();
  });
}

const DRAW_STYLES = [
  {
    id: "gl-draw-polygon-fill-parcel",
    type: "fill",
    filter: ["all", ["==", "$type", "Polygon"], ["==", "active", "false"], ["==", "role", "parcel"]],
    paint: { "fill-color": "#2b6cb0", "fill-outline-color": "#2b6cb0", "fill-opacity": 0.08 },
  },
  {
    id: "gl-draw-polygon-stroke-parcel",
    type: "line",
    filter: ["all", ["==", "$type", "Polygon"], ["==", "active", "false"], ["==", "role", "parcel"]],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#2b6cb0", "line-width": 6 },
  },
  {
    id: "gl-draw-polygon-fill-hardscape",
    type: "fill",
    filter: [
      "all",
      ["==", "$type", "Polygon"],
      ["==", "active", "false"],
      ["==", "role", "exclude"],
      ["==", "excludeType", "hardscape"],
    ],
    paint: { "fill-color": "#f97316", "fill-outline-color": "#f97316", "fill-opacity": 0.2 },
  },
  {
    id: "gl-draw-polygon-stroke-hardscape",
    type: "line",
    filter: [
      "all",
      ["==", "$type", "Polygon"],
      ["==", "active", "false"],
      ["==", "role", "exclude"],
      ["==", "excludeType", "hardscape"],
    ],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#f97316", "line-width": 6 },
  },
  {
    id: "gl-draw-polygon-fill-nomow",
    type: "fill",
    filter: [
      "all",
      ["==", "$type", "Polygon"],
      ["==", "active", "false"],
      ["==", "role", "exclude"],
      ["==", "excludeType", "nomow"],
    ],
    paint: { "fill-color": "#dd6b20", "fill-outline-color": "#dd6b20", "fill-opacity": 0.18 },
  },
  {
    id: "gl-draw-polygon-stroke-nomow",
    type: "line",
    filter: [
      "all",
      ["==", "$type", "Polygon"],
      ["==", "active", "false"],
      ["==", "role", "exclude"],
      ["==", "excludeType", "nomow"],
    ],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#dd6b20", "line-width": 6 },
  },
  {
    id: "gl-draw-polygon-fill",
    type: "fill",
    filter: [
      "all",
      ["==", "$type", "Polygon"],
      ["==", "active", "false"],
      ["!=", "role", "parcel"],
      ["!=", "role", "exclude"],
    ],
    paint: { "fill-color": "#6b7280", "fill-outline-color": "#6b7280", "fill-opacity": 0.14 },
  },
  {
    id: "gl-draw-polygon-stroke",
    type: "line",
    filter: [
      "all",
      ["==", "$type", "Polygon"],
      ["==", "active", "false"],
      ["!=", "role", "parcel"],
      ["!=", "role", "exclude"],
    ],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#4b5563", "line-width": 5 },
  },
  {
    id: "gl-draw-polygon-fill-active",
    type: "fill",
    filter: ["all", ["==", "$type", "Polygon"], ["==", "active", "true"]],
    paint: {
      "fill-color": [
        "case",
        ["==", ["get", "role"], "parcel"],
        "#2b6cb0",
        ["all", ["==", ["get", "role"], "exclude"], ["==", ["get", "excludeType"], "hardscape"]],
        "#f97316",
        ["all", ["==", ["get", "role"], "exclude"], ["==", ["get", "excludeType"], "nomow"]],
        "#dd6b20",
        "#6b7280",
      ],
      "fill-outline-color": [
        "case",
        ["==", ["get", "role"], "parcel"],
        "#2b6cb0",
        ["all", ["==", ["get", "role"], "exclude"], ["==", ["get", "excludeType"], "hardscape"]],
        "#f97316",
        ["all", ["==", ["get", "role"], "exclude"], ["==", ["get", "excludeType"], "nomow"]],
        "#dd6b20",
        "#6b7280",
      ],
      "fill-opacity": 0.28,
    },
  },
  {
    id: "gl-draw-polygon-stroke-active",
    type: "line",
    filter: ["all", ["==", "$type", "Polygon"], ["==", "active", "true"]],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: {
      "line-color": [
        "case",
        ["==", ["get", "role"], "parcel"],
        "#2b6cb0",
        ["all", ["==", ["get", "role"], "exclude"], ["==", ["get", "excludeType"], "hardscape"]],
        "#f97316",
        ["all", ["==", ["get", "role"], "exclude"], ["==", ["get", "excludeType"], "nomow"]],
        "#dd6b20",
        "#4b5563",
      ],
      "line-width": 8,
    },
  },
  {
    id: "gl-draw-point-midpoint",
    type: "circle",
    filter: ["all", ["==", "$type", "Point"], ["==", "meta", "midpoint"]],
    paint: { "circle-radius": 10, "circle-color": "#f59e0b" },
  },
  {
    id: "gl-draw-point-vertex-halo-active",
    type: "circle",
    filter: ["all", ["==", "$type", "Point"], ["==", "meta", "vertex"], ["==", "active", "true"]],
    paint: { "circle-radius": 15, "circle-color": "#ffffff" },
  },
  {
    id: "gl-draw-point-vertex-active",
    type: "circle",
    filter: ["all", ["==", "$type", "Point"], ["==", "meta", "vertex"], ["==", "active", "true"]],
    paint: { "circle-radius": 12, "circle-color": "#ef4444" },
  },
  {
    id: "gl-draw-point-vertex-halo-inactive",
    type: "circle",
    filter: ["all", ["==", "$type", "Point"], ["==", "meta", "vertex"], ["==", "active", "false"]],
    paint: { "circle-radius": 14, "circle-color": "#ffffff" },
  },
  {
    id: "gl-draw-point-vertex-inactive",
    type: "circle",
    filter: ["all", ["==", "$type", "Point"], ["==", "meta", "vertex"], ["==", "active", "false"]],
    paint: { "circle-radius": 11, "circle-color": "#2563eb" },
  },
];

function ensureParcelLayers(map: mapboxgl.Map) {
  let hadToFix = false;
  runWhenStyleReady(map, () => {
    if (!map.getSource(PARCEL_SOURCE_ID)) {
      map.addSource(PARCEL_SOURCE_ID, {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] },
      });
      hadToFix = true;
    }

    if (!map.getLayer(PARCEL_FILL_LAYER_ID)) {
      map.addLayer({
        id: PARCEL_FILL_LAYER_ID,
        type: "fill",
        source: PARCEL_SOURCE_ID,
        paint: {
          "fill-color": "#2b6cb0",
          "fill-opacity": 0.08,
        },
      });
      hadToFix = true;
    }

    if (!map.getLayer(PARCEL_LINE_LAYER_ID)) {
      map.addLayer({
        id: PARCEL_LINE_LAYER_ID,
        type: "line",
        source: PARCEL_SOURCE_ID,
        paint: {
          "line-color": "#2b6cb0",
          "line-width": 6,
          "line-opacity": 1,
        },
      });
      hadToFix = true;
    }
  });

  return { hadToFix };
}

function bringParcelToFront(map: mapboxgl.Map) {
  const style = map.getStyle();
  const layers = style?.layers ?? [];
  const fillIdx = layers.findIndex((l) => l.id === PARCEL_FILL_LAYER_ID);
  const lineIdx = layers.findIndex((l) => l.id === PARCEL_LINE_LAYER_ID);

  let moved = false;
  if (fillIdx >= 0 && fillIdx < layers.length - 2) moved = true;
  if (lineIdx >= 0 && lineIdx < layers.length - 1) moved = true;

  if (map.getLayer(PARCEL_FILL_LAYER_ID)) map.moveLayer(PARCEL_FILL_LAYER_ID);
  if (map.getLayer(PARCEL_LINE_LAYER_ID)) map.moveLayer(PARCEL_LINE_LAYER_ID);

  return { moved };
}

function setParcelData(map: mapboxgl.Map, fc: { type: "FeatureCollection"; features: any[] }): { fixed: boolean } {
  if (!(map.isStyleLoaded && map.isStyleLoaded())) {
    ensureParcelLayers(map);
    return { fixed: false };
  }

  const ensured = ensureParcelLayers(map);
  const src = map.getSource(PARCEL_SOURCE_ID) as mapboxgl.GeoJSONSource | undefined;
  if (!src) {
    return { fixed: true };
  }
  src.setData(fc as any);
  if (map.getLayer(PARCEL_FILL_LAYER_ID)) {
    map.setLayoutProperty(PARCEL_FILL_LAYER_ID, "visibility", "visible");
  }
  if (map.getLayer(PARCEL_LINE_LAYER_ID)) {
    map.setLayoutProperty(PARCEL_LINE_LAYER_ID, "visibility", "visible");
    map.setPaintProperty(PARCEL_LINE_LAYER_ID, "line-width", 6);
    map.setPaintProperty(PARCEL_LINE_LAYER_ID, "line-opacity", 1);
  }
  const front = bringParcelToFront(map);
  return { fixed: ensured.hadToFix || front.moved };
}

function getBbox(fc: { type: "FeatureCollection"; features: any[] }): [number, number, number, number] {
  return turf.bbox(fc as any) as [number, number, number, number];
}

function fitsLikeLonLat(bbox: [number, number, number, number]) {
  const [minX, minY, maxX, maxY] = bbox;
  return (
    Number.isFinite(minX) &&
    Number.isFinite(minY) &&
    Number.isFinite(maxX) &&
    Number.isFinite(maxY) &&
    Math.abs(minX) <= 180 &&
    Math.abs(maxX) <= 180 &&
    Math.abs(minY) <= 90 &&
    Math.abs(maxY) <= 90
  );
}

function safeFitToParcel(map: mapboxgl.Map, fc: { type: "FeatureCollection"; features: any[] }) {
  const bbox = getBbox(fc);
  const bboxLooksLonLat = fitsLikeLonLat(bbox);
  if (!bboxLooksLonLat) return { bbox, bboxLooksLonLat };

  map.fitBounds(
    [
      [bbox[0], bbox[1]],
      [bbox[2], bbox[3]],
    ],
    { padding: 40, duration: 600 }
  );
  return { bbox, bboxLooksLonLat };
}

function ensureLawnLayers(map: mapboxgl.Map) {
  runWhenStyleReady(map, () => {
    if (!map.getSource(LAWN_SOURCE_ID)) {
      map.addSource(LAWN_SOURCE_ID, {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] },
      });
    }
    if (!map.getLayer(LAWN_FILL_LAYER_ID)) {
      map.addLayer({
        id: LAWN_FILL_LAYER_ID,
        type: "fill",
        source: LAWN_SOURCE_ID,
        paint: {
          "fill-color": "#22c55e",
          "fill-opacity": 0.38,
        },
      }, map.getLayer(PARCEL_LINE_LAYER_ID) ? PARCEL_LINE_LAYER_ID : undefined);
    }
    if (!map.getLayer(LAWN_LINE_LAYER_ID)) {
      map.addLayer({
        id: LAWN_LINE_LAYER_ID,
        type: "line",
        source: LAWN_SOURCE_ID,
        paint: {
          "line-color": "#15803d",
          "line-width": 3,
          "line-opacity": 1,
        },
      }, map.getLayer(PARCEL_LINE_LAYER_ID) ? PARCEL_LINE_LAYER_ID : undefined);
    }
  });
}

function setLawnData(map: mapboxgl.Map, fc: { type: "FeatureCollection"; features: any[] }) {
  runWhenStyleReady(map, () => {
    ensureLawnLayers(map);
    const src = map.getSource(LAWN_SOURCE_ID) as mapboxgl.GeoJSONSource | undefined;
    if (!src) return;
    src.setData(fc as any);
    if (map.getLayer(LAWN_FILL_LAYER_ID)) map.setLayoutProperty(LAWN_FILL_LAYER_ID, "visibility", "visible");
    if (map.getLayer(LAWN_LINE_LAYER_ID)) map.setLayoutProperty(LAWN_LINE_LAYER_ID, "visibility", "visible");
    if (map.getLayer(LAWN_FILL_LAYER_ID) && map.getLayer(PARCEL_LINE_LAYER_ID)) {
      map.moveLayer(LAWN_FILL_LAYER_ID, PARCEL_LINE_LAYER_ID);
    } else if (map.getLayer(LAWN_FILL_LAYER_ID)) {
      map.moveLayer(LAWN_FILL_LAYER_ID);
    }
    if (map.getLayer(LAWN_LINE_LAYER_ID) && map.getLayer(PARCEL_LINE_LAYER_ID)) {
      map.moveLayer(LAWN_LINE_LAYER_ID, PARCEL_LINE_LAYER_ID);
    } else if (map.getLayer(LAWN_LINE_LAYER_ID)) {
      map.moveLayer(LAWN_LINE_LAYER_ID);
    }
    if (map.getLayer(PARCEL_FILL_LAYER_ID)) map.moveLayer(PARCEL_FILL_LAYER_ID);
    if (map.getLayer(PARCEL_LINE_LAYER_ID)) map.moveLayer(PARCEL_LINE_LAYER_ID);
    const sourceData = src as mapboxgl.GeoJSONSource & { _data?: { features?: unknown[] } };
    const sourceFeatureCount = Array.isArray(sourceData?._data?.features) ? sourceData._data.features.length : undefined;
    console.log("[lawn] layer added", {
      hasSource: !!map.getSource(LAWN_SOURCE_ID),
      hasFill: !!map.getLayer(LAWN_FILL_LAYER_ID),
      hasLine: !!map.getLayer(LAWN_LINE_LAYER_ID),
      sourceFeatureCount,
      fillVisibility: map.getLayer(LAWN_FILL_LAYER_ID)
        ? (map.getLayoutProperty(LAWN_FILL_LAYER_ID, "visibility") as string | undefined)
        : undefined,
      lineVisibility: map.getLayer(LAWN_LINE_LAYER_ID)
        ? (map.getLayoutProperty(LAWN_LINE_LAYER_ID, "visibility") as string | undefined)
        : undefined,
    });
  });
}

function ensureAutoHardscapeLayers(map: mapboxgl.Map) {
  runWhenStyleReady(map, () => {
    if (!map.getSource(AUTO_HARDSCAPE_SOURCE_ID)) {
      map.addSource(AUTO_HARDSCAPE_SOURCE_ID, {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] },
      });
    }
    if (!map.getLayer(AUTO_HARDSCAPE_FILL_LAYER_ID)) {
      map.addLayer({
        id: AUTO_HARDSCAPE_FILL_LAYER_ID,
        type: "fill",
        source: AUTO_HARDSCAPE_SOURCE_ID,
        paint: {
          "fill-color": "#6b7280",
          "fill-opacity": 0.74,
        },
      }, map.getLayer(PARCEL_LINE_LAYER_ID) ? PARCEL_LINE_LAYER_ID : undefined);
    }
    if (!map.getLayer(AUTO_HARDSCAPE_LINE_LAYER_ID)) {
      map.addLayer({
        id: AUTO_HARDSCAPE_LINE_LAYER_ID,
        type: "line",
        source: AUTO_HARDSCAPE_SOURCE_ID,
        paint: {
          "line-color": "#111827",
          "line-width": 3.5,
          "line-opacity": 1,
        },
      }, map.getLayer(PARCEL_LINE_LAYER_ID) ? PARCEL_LINE_LAYER_ID : undefined);
    }
  });
}

function setAutoHardscapeData(map: mapboxgl.Map, fc: { type: "FeatureCollection"; features: any[] }) {
  runWhenStyleReady(map, () => {
    ensureAutoHardscapeLayers(map);
    const src = map.getSource(AUTO_HARDSCAPE_SOURCE_ID) as mapboxgl.GeoJSONSource | undefined;
    if (!src) return;
    src.setData(fc as any);
    if (map.getLayer(AUTO_HARDSCAPE_FILL_LAYER_ID)) {
      map.setLayoutProperty(AUTO_HARDSCAPE_FILL_LAYER_ID, "visibility", "visible");
    }
    if (map.getLayer(AUTO_HARDSCAPE_LINE_LAYER_ID)) {
      map.setLayoutProperty(AUTO_HARDSCAPE_LINE_LAYER_ID, "visibility", "visible");
    }
    if (map.getLayer(AUTO_HARDSCAPE_FILL_LAYER_ID) && map.getLayer(PARCEL_LINE_LAYER_ID)) {
      map.moveLayer(AUTO_HARDSCAPE_FILL_LAYER_ID, PARCEL_LINE_LAYER_ID);
    }
    if (map.getLayer(AUTO_HARDSCAPE_LINE_LAYER_ID) && map.getLayer(PARCEL_LINE_LAYER_ID)) {
      map.moveLayer(AUTO_HARDSCAPE_LINE_LAYER_ID, PARCEL_LINE_LAYER_ID);
    }
    // Keep hardscape above lawn for visual distinction.
    if (map.getLayer(LAWN_FILL_LAYER_ID) && map.getLayer(AUTO_HARDSCAPE_FILL_LAYER_ID)) {
      map.moveLayer(LAWN_FILL_LAYER_ID, AUTO_HARDSCAPE_FILL_LAYER_ID);
    }
    if (map.getLayer(LAWN_LINE_LAYER_ID) && map.getLayer(AUTO_HARDSCAPE_LINE_LAYER_ID)) {
      map.moveLayer(LAWN_LINE_LAYER_ID, AUTO_HARDSCAPE_LINE_LAYER_ID);
    }
    const sourceData = src as mapboxgl.GeoJSONSource & { _data?: { features?: unknown[] } };
    const sourceFeatureCount = Array.isArray(sourceData?._data?.features) ? sourceData._data.features.length : 0;
    console.log("[hardscape] layer added", {
      sourceFeatureCount,
      hasSource: !!map.getSource(AUTO_HARDSCAPE_SOURCE_ID),
      hasFill: !!map.getLayer(AUTO_HARDSCAPE_FILL_LAYER_ID),
      hasLine: !!map.getLayer(AUTO_HARDSCAPE_LINE_LAYER_ID),
      fillVisibility: map.getLayer(AUTO_HARDSCAPE_FILL_LAYER_ID)
        ? (map.getLayoutProperty(AUTO_HARDSCAPE_FILL_LAYER_ID, "visibility") as string | undefined)
        : undefined,
      lineVisibility: map.getLayer(AUTO_HARDSCAPE_LINE_LAYER_ID)
        ? (map.getLayoutProperty(AUTO_HARDSCAPE_LINE_LAYER_ID, "visibility") as string | undefined)
        : undefined,
    });
  });
}

function ensureLandscapeBedLayers(map: mapboxgl.Map) {
  runWhenStyleReady(map, () => {
    if (!map.getSource(LANDSCAPE_BEDS_SOURCE_ID)) {
      map.addSource(LANDSCAPE_BEDS_SOURCE_ID, {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] },
      });
    }
    if (!map.getLayer(LANDSCAPE_BEDS_FILL_LAYER_ID)) {
      map.addLayer({
        id: LANDSCAPE_BEDS_FILL_LAYER_ID,
        type: "fill",
        source: LANDSCAPE_BEDS_SOURCE_ID,
        paint: {
          "fill-color": "#8b5a2b",
          "fill-opacity": 0.58,
        },
      }, map.getLayer(PARCEL_LINE_LAYER_ID) ? PARCEL_LINE_LAYER_ID : undefined);
    }
    if (!map.getLayer(LANDSCAPE_BEDS_LINE_LAYER_ID)) {
      map.addLayer({
        id: LANDSCAPE_BEDS_LINE_LAYER_ID,
        type: "line",
        source: LANDSCAPE_BEDS_SOURCE_ID,
        paint: {
          "line-color": "#5b3a1d",
          "line-width": 2.5,
          "line-opacity": 1,
        },
      }, map.getLayer(PARCEL_LINE_LAYER_ID) ? PARCEL_LINE_LAYER_ID : undefined);
    }
  });
}

function setLandscapeBedData(map: mapboxgl.Map, fc: { type: "FeatureCollection"; features: any[] }) {
  runWhenStyleReady(map, () => {
    ensureLandscapeBedLayers(map);
    const src = map.getSource(LANDSCAPE_BEDS_SOURCE_ID) as mapboxgl.GeoJSONSource | undefined;
    if (!src) return;
    src.setData(fc as any);
    if (map.getLayer(LANDSCAPE_BEDS_FILL_LAYER_ID)) {
      map.setLayoutProperty(LANDSCAPE_BEDS_FILL_LAYER_ID, "visibility", "visible");
    }
    if (map.getLayer(LANDSCAPE_BEDS_LINE_LAYER_ID)) {
      map.setLayoutProperty(LANDSCAPE_BEDS_LINE_LAYER_ID, "visibility", "visible");
    }
    if (map.getLayer(LAWN_FILL_LAYER_ID) && map.getLayer(LANDSCAPE_BEDS_FILL_LAYER_ID)) {
      map.moveLayer(LAWN_FILL_LAYER_ID, LANDSCAPE_BEDS_FILL_LAYER_ID);
    }
    if (map.getLayer(LAWN_LINE_LAYER_ID) && map.getLayer(LANDSCAPE_BEDS_LINE_LAYER_ID)) {
      map.moveLayer(LAWN_LINE_LAYER_ID, LANDSCAPE_BEDS_LINE_LAYER_ID);
    }
    if (map.getLayer(LANDSCAPE_BEDS_FILL_LAYER_ID) && map.getLayer(AUTO_HARDSCAPE_FILL_LAYER_ID)) {
      map.moveLayer(LANDSCAPE_BEDS_FILL_LAYER_ID, AUTO_HARDSCAPE_FILL_LAYER_ID);
    }
    if (map.getLayer(LANDSCAPE_BEDS_LINE_LAYER_ID) && map.getLayer(AUTO_HARDSCAPE_LINE_LAYER_ID)) {
      map.moveLayer(LANDSCAPE_BEDS_LINE_LAYER_ID, AUTO_HARDSCAPE_LINE_LAYER_ID);
    }
  });
}

export default function MeasureMap() {
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<mapboxgl.Map | null>(null);
  const drawRef = useRef<MapboxDraw | null>(null);
  const lastSelectedRef = useRef<[number, number] | null>(null);
  const excludeModeRef = useRef(false);
  const excludeTypeRef = useRef<ExcludeType>("hardscape");
  const freehandModeRef = useRef(false);
  const simplifyToleranceRef = useRef(0.00008);
  const drawingFreehandRef = useRef(false);
  const freehandCoordsRef = useRef<number[][]>([]);
  const pendingParcelLoadRef = useRef(false);
  const pendingParcelTriggerRef = useRef<"enter" | "button" | "geocoder">("button");
  const didBindGeocoderEnterRef = useRef(false);
  const enterSubmitPendingRef = useRef(false);
  const selectedAddressRef = useRef("");
  const historyRef = useRef<any[]>([]);
  const redoRef = useRef<any[]>([]);
  const skipHistoryRef = useRef(false);
  const lastParcelFcRef = useRef<{ type: "FeatureCollection"; features: any[] } | null>(null);
  const pendingParcelRenderRef = useRef<{ type: "FeatureCollection"; features: any[] } | null>(null);
  const pendingStyleReplayListenerRef = useRef(false);
  const pendingDeferredReplayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lawnDetectSeqRef = useRef(0);
  const didBindMapEventsRef = useRef(false);

  const [address, setAddress] = useState("");
  const [sqft, setSqft] = useState(0);
  const [parcelSqft, setParcelSqft] = useState(0);
  const [hardscapeSqft, setHardscapeSqft] = useState(0);
  const [noMowSqft, setNoMowSqft] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [excludeMode, setExcludeMode] = useState(false);
  const [excludeType, setExcludeType] = useState<ExcludeType>("hardscape");
  const [freehandMode, setFreehandMode] = useState(false);
  const [simplifyTolerance, setSimplifyTolerance] = useState(0.00008);
  const [service, setService] = useState<ServiceType>("Mow");
  const [condition, setCondition] = useState<ConditionType>("Normal");
  const [frequency, setFrequency] = useState<FrequencyType>("Weekly");
  const [copyStatus, setCopyStatus] = useState<string>("");
  const [autoDetectLoading, setAutoDetectLoading] = useState(false);
  const [parcelRenderStatus, setParcelRenderStatus] = useState<ParcelRenderStatus>("OK");
  const [parcelLoaded, setParcelLoaded] = useState(false);
  const [parcelFC, setParcelFC] = useState<{ type: "FeatureCollection"; features: any[] } | null>(null);
  const [lawnFC, setLawnFC] = useState<{ type: "FeatureCollection"; features: any[] } | null>(null);
  const [autoHardscapeFC, setAutoHardscapeFC] = useState<{ type: "FeatureCollection"; features: any[] } | null>(null);
  const [landscapeBedsFC, setLandscapeBedsFC] = useState<{ type: "FeatureCollection"; features: any[] } | null>(null);
  const [estimatedLawnSqft, setEstimatedLawnSqft] = useState(0);
  const [autoHardscapeSqft, setAutoHardscapeSqft] = useState(0);
  const [drivewaySqft, setDrivewaySqft] = useState(0);
  const [sidewalkSqft, setSidewalkSqft] = useState(0);
  const [landscapeBedsSqft, setLandscapeBedsSqft] = useState(0);
  const [finalLawnSqft, setFinalLawnSqft] = useState(0);
  const [hasHardscapeResult, setHasHardscapeResult] = useState(false);
  const [parcelPipelineStatus, setParcelPipelineStatus] = useState<
    "idle" | "enter" | "fetched" | "rendered" | "render_failed"
  >("idle");
  const [lastTrigger, setLastTrigger] = useState<"enter" | "button" | "geocoder" | "none">("none");

  const displayedLawnSqft = finalLawnSqft > 0 ? finalLawnSqft : estimatedLawnSqft;
  const minutes = displayedLawnSqft / 650;
  const basePrice = Math.max(45, minutes * 1.9);
  const serviceMultiplier = service === "Mow+Trim" ? 1.15 : service === "Full" ? 1.3 : 1;
  const conditionMultiplier = condition === "Overgrown" ? 1.35 : 1;
  const frequencyMultiplier = frequency === "Biweekly" ? 1.15 : frequency === "One-time" ? 1.25 : 1;
  const suggestedPrice = Math.round(basePrice * serviceMultiplier * conditionMultiplier * frequencyMultiplier);
  const parseSqftValue = (value: unknown) => {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string") {
      const normalized = value.replace(/,/g, "").trim();
      const parsed = Number(normalized);
      if (Number.isFinite(parsed)) return parsed;
    }
    return NaN;
  };

  const cloneFeatureCollection = (fc: any) => JSON.parse(JSON.stringify(fc));

  const updateArea = useCallback(() => {
    const draw = drawRef.current;
    if (!draw) {
      setSqft(0);
      setParcelSqft(0);
      setHardscapeSqft(0);
      setNoMowSqft(0);
      return;
    }

    const d = draw.getAll();
    let parcelAreaSqft = 0;
    let hardscapeAreaSqft = 0;
    let noMowAreaSqft = 0;
    let drawnMowAreaSqft = 0;

    const parcelFc = lastParcelFcRef.current;
    if (parcelFc?.features?.length) {
      parcelAreaSqft = turf.area(parcelFc as any) * 10.763910416709722;
    }

    for (const feature of d.features as any[]) {
      const geomType = feature?.geometry?.type;
      if (geomType !== "Polygon" && geomType !== "MultiPolygon") continue;

      const areaSqft = turf.area(feature as any) * 10.763910416709722;
      const role = feature?.properties?.role;
      const featureExcludeType = feature?.properties?.excludeType;

      if (role === "exclude") {
        if (featureExcludeType === "nomow") {
          noMowAreaSqft += areaSqft;
        } else {
          hardscapeAreaSqft += areaSqft;
        }
        continue;
      }
      drawnMowAreaSqft += areaSqft;
    }

    const mowAreaSqft =
      parcelAreaSqft > 0
        ? Math.max(parcelAreaSqft - hardscapeAreaSqft - noMowAreaSqft, 0)
        : Math.max(drawnMowAreaSqft, 0);

    setParcelSqft(Math.round(parcelAreaSqft));
    setHardscapeSqft(Math.round(hardscapeAreaSqft));
    setNoMowSqft(Math.round(noMowAreaSqft));
    setSqft(Math.round(mowAreaSqft));
  }, []);

  const pushHistorySnapshot = useCallback(() => {
    if (skipHistoryRef.current) return;
    const draw = drawRef.current;
    if (!draw) return;

    historyRef.current.push(cloneFeatureCollection(draw.getAll()));
    if (historyRef.current.length > 100) historyRef.current.shift();
    redoRef.current = [];
  }, []);

  const restoreSnapshot = useCallback(
    (snapshot: any) => {
      const draw = drawRef.current;
      if (!draw) return;
      skipHistoryRef.current = true;
      draw.deleteAll();
      if (snapshot?.features?.length) {
        draw.add(snapshot);
      }
      skipHistoryRef.current = false;
      updateArea();
    },
    [updateArea]
  );

  const commitParcelRender = useCallback(
    (map: mapboxgl.Map, fc: { type: "FeatureCollection"; features: any[] }) => {
      if (!map.getSource(PARCEL_SOURCE_ID)) {
        map.addSource(PARCEL_SOURCE_ID, {
          type: "geojson",
          data: { type: "FeatureCollection", features: [] },
        });
      }
      if (!map.getLayer(PARCEL_FILL_LAYER_ID)) {
        map.addLayer({
          id: PARCEL_FILL_LAYER_ID,
          type: "fill",
          source: PARCEL_SOURCE_ID,
          paint: {
            "fill-color": "#2b6cb0",
            "fill-opacity": 0.08,
          },
        });
      }
      if (!map.getLayer(PARCEL_LINE_LAYER_ID)) {
        map.addLayer({
          id: PARCEL_LINE_LAYER_ID,
          type: "line",
          source: PARCEL_SOURCE_ID,
          paint: {
            "line-color": "#00ffff",
            "line-width": 8,
            "line-opacity": 1,
          },
        });
      }

      const src = map.getSource(PARCEL_SOURCE_ID) as mapboxgl.GeoJSONSource | undefined;
      if (src) {
        src.setData(fc as any);
      }
      setParcelData(map, fc as any);
      bringParcelToFront(map);
      safeFitToParcel(map, fc as any);
      pendingParcelRenderRef.current = null;
    },
    []
  );

  const clearParcelBoundaryOnMap = useCallback((map: mapboxgl.Map | null) => {
    if (!map) return;
    const src = map.getSource(PARCEL_SOURCE_ID) as mapboxgl.GeoJSONSource | undefined;
    if (src) {
      src.setData({ type: "FeatureCollection", features: [] } as any);
    }
  }, []);

  const clearLawnOnMap = useCallback((map: mapboxgl.Map | null) => {
    if (!map) return;
    const src = map.getSource(LAWN_SOURCE_ID) as mapboxgl.GeoJSONSource | undefined;
    if (src) {
      src.setData({ type: "FeatureCollection", features: [] } as any);
    }
  }, []);

  const clearAutoHardscapeOnMap = useCallback((map: mapboxgl.Map | null) => {
    if (!map) return;
    const src = map.getSource(AUTO_HARDSCAPE_SOURCE_ID) as mapboxgl.GeoJSONSource | undefined;
    if (src) {
      src.setData({ type: "FeatureCollection", features: [] } as any);
    }
  }, []);

  const clearLandscapeBedsOnMap = useCallback((map: mapboxgl.Map | null) => {
    if (!map) return;
    const src = map.getSource(LANDSCAPE_BEDS_SOURCE_ID) as mapboxgl.GeoJSONSource | undefined;
    if (src) {
      src.setData({ type: "FeatureCollection", features: [] } as any);
    }
  }, []);

  const runLawnDetectionFromParcel = useCallback(async (fc: { type: "FeatureCollection"; features: any[] }) => {
    const seq = ++lawnDetectSeqRef.current;
    console.log("[lawn] detection start", { seq, parcelFeatures: fc?.features?.length ?? 0 });
    try {
      const resp = await fetch("/api/autodetect/lawn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parcelFC: fc }),
      });
      if (!resp.ok) {
        let errBody: unknown = null;
        try {
          errBody = await resp.json();
        } catch {
          errBody = null;
        }
        console.log("[lawn] detection failed: http", { seq, status: resp.status, error: errBody });
        return;
      }
      const json = await resp.json();
      console.log("[lawn] response body received", json);
      if (seq !== lawnDetectSeqRef.current) {
        console.log("[lawn] detection stale response ignored", { seq });
        return;
      }
      const lawn = json?.lawnGeoJSON ?? json?.featureCollection;
      const hardscape = json?.hardscapeGeoJSON;
      const landscapeBeds = json?.landscapeBedsGeoJSON;
      const rawFeatureCount = Array.isArray(lawn?.features) ? lawn.features.length : 0;
      console.log("[lawn] feature count", { seq, rawFeatureCount });
      console.log("[lawn] geojson received", {
        seq,
        found: !!json?.found,
        source: json?.source,
        featureCount: rawFeatureCount,
      });
      if (!lawn || lawn.type !== "FeatureCollection") {
        console.log("[lawn] detection failed: invalid payload", { seq });
        return;
      }
      const validFeatures = (lawn.features ?? []).filter((f: any) => {
        const t = f?.geometry?.type;
        return t === "Polygon" || t === "MultiPolygon";
      });
      console.log("[lawn] geometry types", {
        seq,
        types: (lawn.features ?? []).map((f: any) => f?.geometry?.type ?? null),
        validCount: validFeatures.length,
      });
      const normalizedLawnFc = {
        type: "FeatureCollection",
        features: validFeatures,
      } as const;
      const normalizedHardscapeFc = {
        type: "FeatureCollection",
        features: Array.isArray(hardscape?.features)
          ? hardscape.features.filter((f: any) => {
              const t = f?.geometry?.type;
              return t === "Polygon" || t === "MultiPolygon";
            })
          : [],
      } as const;
      const normalizedLandscapeBedsFc = {
        type: "FeatureCollection",
        features: Array.isArray(landscapeBeds?.features)
          ? landscapeBeds.features.filter((f: any) => {
              const t = f?.geometry?.type;
              return t === "Polygon" || t === "MultiPolygon";
            })
          : [],
      } as const;
      const map = mapRef.current;
      if (!map) {
        console.log("[lawn] detection failed: map missing", { seq });
        return;
      }
      ensureLawnLayers(map);
      ensureAutoHardscapeLayers(map);
      ensureLandscapeBedLayers(map);
      setLawnData(map, normalizedLawnFc as any);
      setAutoHardscapeData(map, normalizedHardscapeFc as any);
      setLandscapeBedData(map, normalizedLandscapeBedsFc as any);
      setLawnFC(normalizedLawnFc as any);
      setAutoHardscapeFC(normalizedHardscapeFc as any);
      setLandscapeBedsFC(normalizedLandscapeBedsFc as any);
      const computedAreaSqft = turf.area(normalizedLawnFc as any) * 10.763910416709722;
      const estimatedFromApi = parseSqftValue(json?.estimatedLawnSqft);
      const finalSqft = Number.isFinite(estimatedFromApi) ? Math.round(estimatedFromApi) : Math.round(computedAreaSqft);
      setEstimatedLawnSqft(finalSqft);
      setFinalLawnSqft(finalSqft);
      setHasHardscapeResult(false);
      setSqft(finalSqft);
      const hardscapeSqftFromApi = Number(json?.hardscapeAreaSqft ?? json?.stats?.hardscapeAreaSqft);
      if (Number.isFinite(hardscapeSqftFromApi)) {
        setAutoHardscapeSqft(Math.round(hardscapeSqftFromApi));
      } else {
        const computedHardscapeSqft = turf.area(normalizedHardscapeFc as any) * 10.763910416709722;
        setAutoHardscapeSqft(Math.round(computedHardscapeSqft));
      }
      const bedsSqftFromApi = parseSqftValue(json?.landscapeBedsSqft ?? json?.stats?.landscapeBedsSqft);
      if (Number.isFinite(bedsSqftFromApi)) {
        setLandscapeBedsSqft(Math.round(bedsSqftFromApi));
      } else {
        const computedBedsSqft = turf.area(normalizedLandscapeBedsFc as any) * 10.763910416709722;
        setLandscapeBedsSqft(Math.round(computedBedsSqft));
      }
      const drivewaySqftFromApi = parseSqftValue(json?.drivewaySqft ?? json?.stats?.drivewaySqft);
      setDrivewaySqft(Number.isFinite(drivewaySqftFromApi) ? Math.round(drivewaySqftFromApi) : 0);
      const sidewalkSqftFromApi = parseSqftValue(json?.sidewalkSqft ?? json?.stats?.sidewalkSqft);
      setSidewalkSqft(Number.isFinite(sidewalkSqftFromApi) ? Math.round(sidewalkSqftFromApi) : 0);
      console.log("[lawn] sqft updated", { seq, estimatedSqft: finalSqft });
      console.log("[lawn] detection complete", {
        seq,
        found: !!json?.found,
        features: normalizedLawnFc.features?.length ?? 0,
        estimatedSqft: finalSqft,
      });
    } catch (err) {
      console.log("[lawn] detection failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }, []);

  const applyParcelToMap = useCallback(
    (fc: { type: "FeatureCollection"; features: any[] }, reason: string) => {
      const map = mapRef.current;
      lastParcelFcRef.current = fc;
      if (!map) {
        pendingParcelRenderRef.current = fc;
        console.log("[parcel] map missing, cannot render", { reason });
        return;
      }

      const isReplayReason =
        reason.includes("style.load-replay") ||
        reason.includes(":style.load") ||
        reason.includes(":styledata") ||
        reason.includes(":immediate-check");
      if (isReplayReason) {
        try {
          commitParcelRender(map, fc);
          pendingParcelRenderRef.current = null;
          pendingStyleReplayListenerRef.current = false;
        } catch (err) {
          // Do not recurse/re-queue from forced replay path.
          console.log("[parcel] replay forced draw failed (no requeue)", {
            reason,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      if (map.isStyleLoaded && map.isStyleLoaded()) {
        commitParcelRender(map, fc);
      } else {
        pendingParcelRenderRef.current = fc;
        if (!pendingStyleReplayListenerRef.current) {
          pendingStyleReplayListenerRef.current = true;

          let replayed = false;
          const clearDeferredTimer = () => {
            if (!pendingDeferredReplayTimerRef.current) return;
            clearTimeout(pendingDeferredReplayTimerRef.current);
            pendingDeferredReplayTimerRef.current = null;
          };
          const replay = (
            eventSource: "style.load" | "styledata" | "idle" | "immediate-check" | "timer-ready"
          ) => {
            if (replayed) return;
            replayed = true;
            pendingStyleReplayListenerRef.current = false;
            clearDeferredTimer();
            map.off("styledata", onStyleData);
            console.log("[parcel] deferred replay fired", { reason, eventSource });
            const replayMap = mapRef.current ?? map;
            if (!replayMap) {
              console.log("[parcel] replay aborted: stale map ref", { reason });
              return;
            }
            const pending = pendingParcelRenderRef.current ?? fc;
            console.log("[parcel] deferred draw start", {
              reason,
              eventSource,
              pendingFeatures: pending?.features?.length ?? 0,
            });
            try {
              commitParcelRender(replayMap, pending as any);
              pendingParcelRenderRef.current = null;
              console.log("[parcel] deferred draw complete", { reason, eventSource });
            } catch (err) {
              // Keep pending parcel so next trigger can retry safely.
              console.log("[parcel] deferred draw failed", {
                reason,
                eventSource,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          };

          const onStyleData = () => {
            if (map.isStyleLoaded && map.isStyleLoaded()) {
              replay("styledata");
            }
          };
          const scheduleTimerReplay = (attempt: number) => {
            clearDeferredTimer();
            if (replayed) return;
            if (attempt > 25) {
              pendingStyleReplayListenerRef.current = false;
              return;
            }
            pendingDeferredReplayTimerRef.current = setTimeout(() => {
              const replayMap = mapRef.current ?? map;
              if (!replayMap || replayed) return;
              if (replayMap.isStyleLoaded && replayMap.isStyleLoaded()) {
                replay("timer-ready");
                return;
              }
              scheduleTimerReplay(attempt + 1);
            }, 120);
          };

          map.once("style.load", () => replay("style.load"));
          map.once("idle", () => replay("idle"));
          map.on("styledata", onStyleData);
          console.log("[parcel] deferred replay scheduled", { reason });
          scheduleTimerReplay(0);

          // If style.load already fired before listener attachment, replay immediately.
          queueMicrotask(() => {
            const replayMap = mapRef.current ?? map;
            if (replayMap?.isStyleLoaded && replayMap.isStyleLoaded()) {
              replay("immediate-check");
            }
          });
        }
      }
    },
    [commitParcelRender]
  );

  const runParcelPipeline = useCallback(
    async function runParcelPipeline(trigger: "enter" | "button" | "geocoder") {
      setLastTrigger(trigger);
      setParcelPipelineStatus(trigger === "enter" ? "enter" : "idle");

      const map = mapRef.current;
      const center = lastSelectedRef.current;
      if (!map || !center) {
        console.log("[parcel] pipeline stop: missing map/center", {
          hasMap: !!map,
          hasCenter: !!center,
          trigger,
        });
        setParcelLoaded(false);
        setParcelRenderStatus("FAILED");
        setParcelPipelineStatus("render_failed");
        return false;
      }

      if (drawingFreehandRef.current) {
        console.log("[parcel] pipeline deferred: freehand in progress", { trigger });
        pendingParcelLoadRef.current = true;
        pendingParcelTriggerRef.current = trigger;
        return false;
      }

      setFreehandMode(false);
      freehandModeRef.current = false;
      drawingFreehandRef.current = false;
      freehandCoordsRef.current = [];
      map.dragPan.enable();
      map.doubleClickZoom.enable();

      const [lon, lat] = center;
      const selectedAddress = selectedAddressRef.current.trim();
      console.log("[parcel] parcel fetch started", { trigger, lat, lon, selectedAddress });
      const resp = await fetch(
        `/api/parcel?lat=${lat}&lon=${lon}&address=${encodeURIComponent(selectedAddress)}`,
        { cache: "no-store" }
      );
      if (!resp.ok) {
        console.log("[parcel] pipeline stop: parcel API non-200", { trigger, status: resp.status });
        setParcelLoaded(false);
        setParcelRenderStatus("FAILED");
        setParcelPipelineStatus("render_failed");
        setLawnFC(null);
        setAutoHardscapeFC(null);
        setLandscapeBedsFC(null);
        setEstimatedLawnSqft(0);
        setAutoHardscapeSqft(0);
        setDrivewaySqft(0);
        setSidewalkSqft(0);
        setLandscapeBedsSqft(0);
        setFinalLawnSqft(0);
        setHasHardscapeResult(false);
        clearLawnOnMap(map);
        clearAutoHardscapeOnMap(map);
        clearLandscapeBedsOnMap(map);
        return false;
      }
      const json = await resp.json();
      if (!json?.found || !json?.geometry) {
        console.log("[parcel] pipeline stop: no parcel geometry in API response", { trigger, json });
        setParcelLoaded(false);
        setParcelRenderStatus("FAILED");
        setParcelPipelineStatus("render_failed");
        setLawnFC(null);
        setAutoHardscapeFC(null);
        setLandscapeBedsFC(null);
        setEstimatedLawnSqft(0);
        setAutoHardscapeSqft(0);
        setDrivewaySqft(0);
        setSidewalkSqft(0);
        setLandscapeBedsSqft(0);
        setFinalLawnSqft(0);
        setHasHardscapeResult(false);
        clearLawnOnMap(map);
        clearAutoHardscapeOnMap(map);
        clearLandscapeBedsOnMap(map);
        return false;
      }
      setParcelPipelineStatus("fetched");

      const parcelGeometry = json.geometry as { type: string; coordinates: unknown };
      let normalizedGeometry = parcelGeometry;
      if (parcelGeometry.type === "Polygon") {
        const coords = parcelGeometry.coordinates as unknown;
        if (
          Array.isArray(coords) &&
          coords.length > 0 &&
          Array.isArray(coords[0]) &&
          (coords[0] as unknown[]).length > 0 &&
          typeof (coords[0] as unknown[])[0] === "number"
        ) {
          normalizedGeometry = {
            ...parcelGeometry,
            coordinates: [coords],
          };
        }
      }

      const feature = {
        type: "Feature",
        properties: { role: "parcel" },
        geometry: normalizedGeometry,
      } as const;
      const fc = { type: "FeatureCollection", features: [feature] } as const;
      lastParcelFcRef.current = fc as any;
      setParcelFC(fc as any);
      applyParcelToMap(fc as any, `pipeline:${trigger}`);
      void runLawnDetectionFromParcel(fc as any);
      if (process.env.NODE_ENV !== "production" && trigger === "enter") {
        requestAnimationFrame(() => {
          window.setTimeout(() => {
            const liveMap = mapRef.current;
            if (!liveMap) return;

            const source = liveMap.getSource(PARCEL_SOURCE_ID) as (mapboxgl.GeoJSONSource & { _data?: any }) | undefined;
            const sourceFeatureCount = Array.isArray(source?._data?.features) ? source._data.features.length : 0;
            const hasLineLayer = !!liveMap.getLayer(PARCEL_LINE_LAYER_ID);
            const lineVisibility = hasLineLayer
              ? (liveMap.getLayoutProperty(PARCEL_LINE_LAYER_ID, "visibility") as string | undefined)
              : undefined;
            const isVisible = hasLineLayer && lineVisibility !== "none";

            if (sourceFeatureCount > 0 && isVisible) return;

            const reapply = () => {
              ensureParcelLayers(liveMap);
              const liveSource = liveMap.getSource(PARCEL_SOURCE_ID) as mapboxgl.GeoJSONSource | undefined;
              if (liveSource) {
                liveSource.setData(fc as any);
              }
              setParcelData(liveMap, fc as any);
              bringParcelToFront(liveMap);
            };

            if (liveMap.isStyleLoaded && liveMap.isStyleLoaded()) {
              reapply();
            } else {
              liveMap.once("style.load", reapply);
            }
          }, 250);
        });
      }

      const draw = drawRef.current;
      draw?.deleteAll();
      updateArea();
      pushHistorySnapshot();
      return true;
    },
    [
      applyParcelToMap,
      clearAutoHardscapeOnMap,
      clearLandscapeBedsOnMap,
      clearLawnOnMap,
      pushHistorySnapshot,
      runLawnDetectionFromParcel,
      updateArea,
    ]
  );

  const loadParcelBoundaryFromCurrentAddress = useCallback(
    async (trigger: "enter" | "button" | "geocoder" = "geocoder") => {
      return runParcelPipeline(trigger);
    },
    [runParcelPipeline]
  );

  const runButtonEquivalentRenderPath = useCallback(
    async (source: "button" | "geocoder") => {
      return loadParcelBoundaryFromCurrentAddress(source);
    },
    [loadParcelBoundaryFromCurrentAddress]
  );

  useEffect(() => {
    excludeModeRef.current = excludeMode;
  }, [excludeMode]);

  useEffect(() => {
    excludeTypeRef.current = excludeType;
  }, [excludeType]);

  useEffect(() => {
    freehandModeRef.current = freehandMode;
    const draw = drawRef.current;
    if (!draw) return;
    if (freehandMode) {
      draw.changeMode("simple_select");
    } else {
      draw.changeMode("draw_polygon");
    }
  }, [freehandMode]);

  useEffect(() => {
    simplifyToleranceRef.current = simplifyTolerance;
  }, [simplifyTolerance]);

  useEffect(() => {
    if (!parcelFC) return;
    const map = mapRef.current;
    if (!map) return;

    let cancelled = false;
    const apply = () => {
      if (cancelled) return;
      applyParcelToMap(parcelFC as any, "parcelFC-effect");
      const ok = !!map.getLayer(PARCEL_LINE_LAYER_ID) && !!map.getSource(PARCEL_SOURCE_ID);
      if (!ok) {
        setParcelLoaded(false);
        setParcelRenderStatus("FAILED");
        setParcelPipelineStatus("render_failed");
        return;
      }
      setParcelLoaded(true);
      setParcelRenderStatus("OK");
      setParcelPipelineStatus("rendered");
    };

    if (map.isStyleLoaded && map.isStyleLoaded()) {
      apply();
    } else {
      map.once("style.load", apply);
    }

    return () => {
      cancelled = true;
    };
  }, [applyParcelToMap, parcelFC]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (!lawnFC) {
      clearLawnOnMap(map);
      return;
    }
    const apply = () => {
      setLawnData(map, lawnFC as any);
    };
    if (map.isStyleLoaded && map.isStyleLoaded()) {
      apply();
    } else {
      map.once("style.load", apply);
    }
  }, [clearLawnOnMap, lawnFC]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (!autoHardscapeFC) {
      clearAutoHardscapeOnMap(map);
      return;
    }
    const apply = () => {
      setAutoHardscapeData(map, autoHardscapeFC as any);
    };
    if (map.isStyleLoaded && map.isStyleLoaded()) {
      apply();
    } else {
      map.once("style.load", apply);
    }
  }, [autoHardscapeFC, clearAutoHardscapeOnMap]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (!landscapeBedsFC) {
      clearLandscapeBedsOnMap(map);
      return;
    }
    const apply = () => {
      setLandscapeBedData(map, landscapeBedsFC as any);
    };
    if (map.isStyleLoaded && map.isStyleLoaded()) {
      apply();
    } else {
      map.once("style.load", apply);
    }
  }, [clearLandscapeBedsOnMap, landscapeBedsFC]);

  useEffect(() => {
    console.log("[hardscape] displayed lawn sqft after state update", {
      displayedLawnSqft,
      finalLawnSqft,
      estimatedLawnSqft,
      sqft,
      hasHardscapeResult,
    });
  }, [displayedLawnSqft, estimatedLawnSqft, finalLawnSqft, hasHardscapeResult, sqft]);

  useEffect(() => {
    const token = process.env.NEXT_PUBLIC_MAPBOX_TOKEN;

    if (!token) {
      setError(
        "Missing Mapbox token. Create .env.local with NEXT_PUBLIC_MAPBOX_TOKEN=... then restart npm run dev."
      );
      return;
    }
    if (!mapContainerRef.current) return;
    if (mapRef.current) return;

    (mapboxgl as any).accessToken = token;

    const map = new mapboxgl.Map({
      container: mapContainerRef.current,
      style: "mapbox://styles/mapbox/satellite-streets-v12",
      center: [-85.7585, 38.2527],
      zoom: 16,
    });

    mapRef.current = map;
    if (!didBindMapEventsRef.current) {
      didBindMapEventsRef.current = true;
      map.on("style.load", () => {
        const parcelFc = pendingParcelRenderRef.current ?? lastParcelFcRef.current;
        if (parcelFc) {
          applyParcelToMap(parcelFc as any, "style.load-replay");
        }
      });
    }

    map.addControl(new mapboxgl.NavigationControl(), "top-right");

    const geocoder = new (MapboxGeocoder as any)({
      accessToken: token,
      mapboxgl,
      marker: false,
      placeholder: "Search address...",
    });

    map.addControl(geocoder, "top-left");

    const draw = new MapboxDraw({
      displayControlsDefault: false,
      controls: { polygon: true, trash: true },
      defaultMode: "draw_polygon",
      styles: DRAW_STYLES as any,
    });

    drawRef.current = draw;
    map.addControl(draw, "top-left");
    ensureParcelLayers(map);
    ensureLawnLayers(map);
    ensureAutoHardscapeLayers(map);
    ensureLandscapeBedLayers(map);

    const marker = new mapboxgl.Marker();
    historyRef.current = [cloneFeatureCollection(draw.getAll())];
    redoRef.current = [];

    const onGeocoderResult = async (e: any) => {
      enterSubmitPendingRef.current = false;
      const place = e?.result;
      const name = place?.place_name ?? "";
      console.log("[parcel] geocoder selected", { name });
      setAddress(name);
      selectedAddressRef.current = name;

      const center = place?.center;
      if (!Array.isArray(center) || center.length !== 2) return;
      const lon = Number(center[0]);
      const lat = Number(center[1]);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) return;

      lastSelectedRef.current = [lon, lat];
      marker.setLngLat([lon, lat]).addTo(map);
      map.flyTo({ center: [lon, lat], zoom: 18 });
      clearParcelBoundaryOnMap(map);
      lawnDetectSeqRef.current += 1;
      clearLawnOnMap(map);
      clearAutoHardscapeOnMap(map);
      clearLandscapeBedsOnMap(map);
      setLawnFC(null);
      setAutoHardscapeFC(null);
      setLandscapeBedsFC(null);
      setEstimatedLawnSqft(0);
      setAutoHardscapeSqft(0);
      setDrivewaySqft(0);
      setSidewalkSqft(0);
      setLandscapeBedsSqft(0);
      setFinalLawnSqft(0);
      setHasHardscapeResult(false);

      // Use the exact same final parcel render path as the working button.
      await runButtonEquivalentRenderPath("geocoder");
    };
    geocoder.on("result", onGeocoderResult);

    const geocoderInput = map
      .getContainer()
      .querySelector(".mapboxgl-ctrl-geocoder--input") as HTMLInputElement | null;
    const onGeocoderInputKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Enter") return;
      ev.preventDefault();
      ev.stopPropagation();
      const q = geocoderInput?.value?.trim() ?? "";
      if (!q) return;
      enterSubmitPendingRef.current = true;
      if (typeof (geocoder as any)?.query === "function") {
        geocoder.query(q);
      }
    };
    if (geocoderInput && !didBindGeocoderEnterRef.current) {
      geocoderInput.addEventListener("keydown", onGeocoderInputKeyDown);
      didBindGeocoderEnterRef.current = true;
    }

    const startFreehand = (e: any) => {
      if (!freehandModeRef.current) return;
      const ll = e?.lngLat;
      if (!ll) return;
      drawingFreehandRef.current = true;
      freehandCoordsRef.current = [[ll.lng, ll.lat]];
      map.dragPan.disable();
      map.doubleClickZoom.disable();
      e?.originalEvent?.preventDefault?.();
    };

    const moveFreehand = (e: any) => {
      if (!freehandModeRef.current || !drawingFreehandRef.current) return;
      const ll = e?.lngLat;
      if (!ll) return;
      freehandCoordsRef.current.push([ll.lng, ll.lat]);
      e?.originalEvent?.preventDefault?.();
    };

    const endFreehand = () => {
      if (!drawingFreehandRef.current) return;
      drawingFreehandRef.current = false;
      map.dragPan.enable();
      map.doubleClickZoom.enable();
      const runPendingParcelLoad = () => {
        if (pendingParcelLoadRef.current) {
          pendingParcelLoadRef.current = false;
          void runParcelPipeline(pendingParcelTriggerRef.current);
        }
      };

      const coords = freehandCoordsRef.current;
      if (coords.length < 3) {
        runPendingParcelLoad();
        return;
      }

      const line = turf.lineString(coords as any);
      const simplified = turf.simplify(line, {
        tolerance: simplifyToleranceRef.current,
        highQuality: false,
      }) as any;

      let ring = simplified?.geometry?.coordinates as number[][];
      if (!Array.isArray(ring) || ring.length < 3) {
        runPendingParcelLoad();
        return;
      }

      const first = ring[0];
      const last = ring[ring.length - 1];
      if (!first || !last || first[0] !== last[0] || first[1] !== last[1]) {
        ring = [...ring, first];
      }
      if (ring.length < 4) {
        runPendingParcelLoad();
        return;
      }

      draw.add({
        type: "Feature",
        properties: {},
        geometry: {
          type: "Polygon",
          coordinates: [ring],
        },
      } as any);
      runPendingParcelLoad();
    };

    map.on("mousedown", startFreehand);
    map.on("touchstart", startFreehand);
    map.on("mousemove", moveFreehand);
    map.on("touchmove", moveFreehand);
    map.on("mouseup", endFreehand);
    map.on("touchend", endFreehand);
    map.on("mouseleave", endFreehand);

    map.on("draw.create", (e: any) => {
      const drawInstance = drawRef.current;
      if (drawInstance) {
        const hasParcel = !!lastParcelFcRef.current?.features?.length;

        for (const feature of e?.features ?? []) {
          const featureId = feature?.id;
          if (!featureId) continue;
          if (feature?.properties?.role === "parcel") continue;

          if (excludeModeRef.current) {
            drawInstance.setFeatureProperty(featureId, "role", "exclude");
            drawInstance.setFeatureProperty(featureId, "excludeType", excludeTypeRef.current);
          } else if (!hasParcel) {
            drawInstance.setFeatureProperty(featureId, "role", "turf");
            // Turf polygons in manual mode should not carry exclude type.
            drawInstance.setFeatureProperty(featureId, "excludeType", null);
          }

        }
      }
      updateArea();
      pushHistorySnapshot();
      bringParcelToFront(map);
    });
    map.on("draw.update", () => {
      updateArea();
      pushHistorySnapshot();
      bringParcelToFront(map);
    });
    map.on("draw.delete", () => {
      updateArea();
      pushHistorySnapshot();
      bringParcelToFront(map);
    });
    map.on("draw.modechange", () => {
      bringParcelToFront(map);
    });

    return () => {
      geocoder.off("result", onGeocoderResult);
      if (geocoderInput && didBindGeocoderEnterRef.current) {
        geocoderInput.removeEventListener("keydown", onGeocoderInputKeyDown);
        didBindGeocoderEnterRef.current = false;
      }
      map.remove();
      mapRef.current = null;
      drawRef.current = null;
      didBindMapEventsRef.current = false;
      if (pendingDeferredReplayTimerRef.current) {
        clearTimeout(pendingDeferredReplayTimerRef.current);
        pendingDeferredReplayTimerRef.current = null;
      }
    };
  }, [
    applyParcelToMap,
    clearAutoHardscapeOnMap,
    clearLandscapeBedsOnMap,
    clearLawnOnMap,
    clearParcelBoundaryOnMap,
    pushHistorySnapshot,
    runButtonEquivalentRenderPath,
    runParcelPipeline,
    updateArea,
  ]);

  const handleUndo = useCallback(() => {
    if (historyRef.current.length <= 1) return;
    const current = historyRef.current.pop();
    if (current) {
      redoRef.current.push(current);
    }
    const prev = historyRef.current[historyRef.current.length - 1];
    if (prev) restoreSnapshot(prev);
  }, [restoreSnapshot]);

  const handleRedo = useCallback(() => {
    const next = redoRef.current.pop();
    if (!next) return;
    restoreSnapshot(next);
    historyRef.current.push(cloneFeatureCollection(next));
  }, [restoreSnapshot]);

  const handleAutoDetectHardscape = useCallback(async () => {
    const map = mapRef.current;
    const currentParcel = parcelFC ?? lastParcelFcRef.current;
    if (!currentParcel?.features?.length) return;
    const prevLawn = lawnFC;
    const prevHardscape = autoHardscapeFC;
    const prevLandscapeBeds = landscapeBedsFC;
    const prevEstimated = estimatedLawnSqft;
    const prevHardscapeSqft = autoHardscapeSqft;
    const prevDrivewaySqft = drivewaySqft;
    const prevSidewalkSqft = sidewalkSqft;
    const prevLandscapeBedsSqft = landscapeBedsSqft;
    const prevFinalLawnSqft = finalLawnSqft;
    const prevHasHardscapeResult = hasHardscapeResult;

    setAutoDetectLoading(true);
    try {
      console.log("[hardscape] request start", {
        parcelFeatures: currentParcel.features.length,
      });
      // Use the same backend geometry pipeline that computes:
      // clipped hardscape -> union -> parcel minus hardscape.
      const resp = await fetch("/api/autodetect/lawn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parcelFC: currentParcel }),
        cache: "no-store",
      });
      const json = await resp.json();
      console.log("[hardscape] response status", { status: resp.status, ok: resp.ok });
      console.log("[hardscape] response received", json);
      console.log("[hardscape] response body received", json);
      if (!resp.ok) {
        throw new Error(
          json?.details || json?.error || `autodetect_http_error_${resp.status}`
        );
      }
      const fc = json?.featureCollection;
      const hardscapeGeo = json?.hardscapeGeoJSON ?? fc;
      const landscapeBedsGeo = json?.landscapeBedsGeoJSON;
      const hardscapeFeatureCount = Array.isArray(hardscapeGeo?.features) ? hardscapeGeo.features.length : 0;
      const landscapeBedFeatureCount = Array.isArray(landscapeBedsGeo?.features) ? landscapeBedsGeo.features.length : 0;
      console.log("[hardscape] feature count", { hardscapeFeatureCount });
      if (!fc?.features?.length && !hardscapeGeo?.features?.length && !landscapeBedFeatureCount) {
        console.log("[hardscape] hardscapeGeoJSON empty");
        return;
      }
      console.log("[hardscape] stats", {
        hardscapePixelCount: Number(json?.hardscapePixelCount) || 0,
        hardscapePolygonsGenerated: Number(json?.hardscapePolygonsGenerated) || 0,
        hardscapeAreaSqft: Number(json?.hardscapeAreaSqft ?? json?.stats?.hardscapeAreaSqft) || 0,
        drivewaySqft: Number(json?.drivewaySqft ?? json?.stats?.drivewaySqft) || 0,
        sidewalkSqft: Number(json?.sidewalkSqft ?? json?.stats?.sidewalkSqft) || 0,
        landscapeBedsSqft: Number(json?.landscapeBedsSqft ?? json?.stats?.landscapeBedsSqft) || 0,
        finalLawnSqft:
          Number(json?.finalLawnSqft ?? json?.stats?.finalLawnSqft ?? json?.estimatedLawnSqft) || estimatedLawnSqft,
      });

      if (map) {
        const lawnFromApi = json?.lawnGeoJSON ?? json?.featureCollection;
        const normalizedLawnFc = {
          type: "FeatureCollection",
          features: Array.isArray(lawnFromApi?.features)
            ? lawnFromApi.features.filter((f: any) => {
                const t = f?.geometry?.type;
                return t === "Polygon" || t === "MultiPolygon";
              })
            : [],
        } as const;
        const normalizedHardscapeFc = {
          type: "FeatureCollection",
          features: Array.isArray(hardscapeGeo?.features)
            ? hardscapeGeo.features.filter((f: any) => {
                const t = f?.geometry?.type;
                return t === "Polygon" || t === "MultiPolygon";
              })
            : [],
        } as const;
        const normalizedLandscapeBedsFc = {
          type: "FeatureCollection",
          features: Array.isArray(landscapeBedsGeo?.features)
            ? landscapeBedsGeo.features.filter((f: any) => {
                const t = f?.geometry?.type;
                return t === "Polygon" || t === "MultiPolygon";
              })
            : [],
        } as const;
        console.log("[hardscape] render commit start", {
          lawnFeatures: normalizedLawnFc.features.length,
          hardscapeFeatures: normalizedHardscapeFc.features.length,
          landscapeBedFeatures: normalizedLandscapeBedsFc.features.length,
        });
        runWhenStyleReady(map, () => {
          ensureLawnLayers(map);
          ensureAutoHardscapeLayers(map);
          ensureLandscapeBedLayers(map);
          const lawnSrc = map.getSource(LAWN_SOURCE_ID) as mapboxgl.GeoJSONSource | undefined;
          const hardscapeSrc = map.getSource(AUTO_HARDSCAPE_SOURCE_ID) as mapboxgl.GeoJSONSource | undefined;
          const landscapeBedsSrc = map.getSource(LANDSCAPE_BEDS_SOURCE_ID) as mapboxgl.GeoJSONSource | undefined;
          if (lawnSrc) lawnSrc.setData(normalizedLawnFc as any);
          if (hardscapeSrc) hardscapeSrc.setData(normalizedHardscapeFc as any);
          if (landscapeBedsSrc) landscapeBedsSrc.setData(normalizedLandscapeBedsFc as any);
          if (map.getLayer(LAWN_FILL_LAYER_ID)) map.setLayoutProperty(LAWN_FILL_LAYER_ID, "visibility", "visible");
          if (map.getLayer(LAWN_LINE_LAYER_ID)) map.setLayoutProperty(LAWN_LINE_LAYER_ID, "visibility", "visible");
          if (map.getLayer(AUTO_HARDSCAPE_FILL_LAYER_ID)) {
            map.setLayoutProperty(AUTO_HARDSCAPE_FILL_LAYER_ID, "visibility", "visible");
            if (map.getLayer(PARCEL_LINE_LAYER_ID)) map.moveLayer(AUTO_HARDSCAPE_FILL_LAYER_ID, PARCEL_LINE_LAYER_ID);
          }
          if (map.getLayer(AUTO_HARDSCAPE_LINE_LAYER_ID)) {
            map.setLayoutProperty(AUTO_HARDSCAPE_LINE_LAYER_ID, "visibility", "visible");
            if (map.getLayer(PARCEL_LINE_LAYER_ID)) map.moveLayer(AUTO_HARDSCAPE_LINE_LAYER_ID, PARCEL_LINE_LAYER_ID);
          }
          if (map.getLayer(LAWN_FILL_LAYER_ID) && map.getLayer(AUTO_HARDSCAPE_FILL_LAYER_ID)) {
            map.moveLayer(LAWN_FILL_LAYER_ID, AUTO_HARDSCAPE_FILL_LAYER_ID);
          }
          if (map.getLayer(LAWN_LINE_LAYER_ID) && map.getLayer(AUTO_HARDSCAPE_LINE_LAYER_ID)) {
            map.moveLayer(LAWN_LINE_LAYER_ID, AUTO_HARDSCAPE_LINE_LAYER_ID);
          }
          if (map.getLayer(LAWN_FILL_LAYER_ID) && map.getLayer(LANDSCAPE_BEDS_FILL_LAYER_ID)) {
            map.moveLayer(LAWN_FILL_LAYER_ID, LANDSCAPE_BEDS_FILL_LAYER_ID);
          }
          if (map.getLayer(LANDSCAPE_BEDS_FILL_LAYER_ID) && map.getLayer(AUTO_HARDSCAPE_FILL_LAYER_ID)) {
            map.moveLayer(LANDSCAPE_BEDS_FILL_LAYER_ID, AUTO_HARDSCAPE_FILL_LAYER_ID);
          }
          if (map.getLayer(PARCEL_FILL_LAYER_ID)) map.moveLayer(PARCEL_FILL_LAYER_ID);
          if (map.getLayer(PARCEL_LINE_LAYER_ID)) map.moveLayer(PARCEL_LINE_LAYER_ID);
          console.log("[hardscape] render commit complete", {
            hasLawnSrc: !!map.getSource(LAWN_SOURCE_ID),
            hasHardscapeSrc: !!map.getSource(AUTO_HARDSCAPE_SOURCE_ID),
            hasLandscapeBedsSrc: !!map.getSource(LANDSCAPE_BEDS_SOURCE_ID),
            hasLawnFill: !!map.getLayer(LAWN_FILL_LAYER_ID),
            hasHardscapeFill: !!map.getLayer(AUTO_HARDSCAPE_FILL_LAYER_ID),
            hasLandscapeBedsFill: !!map.getLayer(LANDSCAPE_BEDS_FILL_LAYER_ID),
          });
        });
        setLawnFC(normalizedLawnFc as any);
        setAutoHardscapeFC(normalizedHardscapeFc as any);
        setLandscapeBedsFC(normalizedLandscapeBedsFc as any);
      }
      const finalLawnSqftFromApi = parseSqftValue(
        json?.finalLawnSqft ?? json?.stats?.finalLawnSqft ?? json?.estimatedLawnSqft
      );
      console.log("[hardscape] finalLawnSqft from response", { value: finalLawnSqftFromApi });
      if (Number.isFinite(finalLawnSqftFromApi)) {
        const rounded = Math.round(finalLawnSqftFromApi);
        setEstimatedLawnSqft(rounded);
        setFinalLawnSqft(rounded);
        setHasHardscapeResult(true);
        setSqft(rounded);
        console.log("[hardscape] finalLawnSqft", { value: rounded });
      }
      const hardscapeSqftFromApi = Number(json?.hardscapeAreaSqft ?? json?.stats?.hardscapeAreaSqft);
      if (Number.isFinite(hardscapeSqftFromApi)) {
        const rounded = Math.round(hardscapeSqftFromApi);
        setAutoHardscapeSqft(rounded);
        console.log("[hardscape] hardscapeAreaSqft", { value: rounded });
      }
      const drivewaySqftFromApi = parseSqftValue(json?.drivewaySqft ?? json?.stats?.drivewaySqft);
      if (Number.isFinite(drivewaySqftFromApi)) {
        setDrivewaySqft(Math.round(drivewaySqftFromApi));
      } else {
        setDrivewaySqft(0);
      }
      const sidewalkSqftFromApi = parseSqftValue(json?.sidewalkSqft ?? json?.stats?.sidewalkSqft);
      if (Number.isFinite(sidewalkSqftFromApi)) {
        setSidewalkSqft(Math.round(sidewalkSqftFromApi));
      } else {
        setSidewalkSqft(0);
      }
      const landscapeBedsSqftFromApi = parseSqftValue(json?.landscapeBedsSqft ?? json?.stats?.landscapeBedsSqft);
      if (Number.isFinite(landscapeBedsSqftFromApi)) {
        setLandscapeBedsSqft(Math.round(landscapeBedsSqftFromApi));
      }
      updateArea();
      if (map) bringParcelToFront(map);
    } catch (err) {
      console.log("[hardscape] detect failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      // Preserve current lawn and existing derived sqft when hardscape autodetect fails.
      setLawnFC(prevLawn);
      setAutoHardscapeFC(prevHardscape);
      setLandscapeBedsFC(prevLandscapeBeds);
      setEstimatedLawnSqft(prevEstimated);
      setAutoHardscapeSqft(prevHardscapeSqft);
      setDrivewaySqft(prevDrivewaySqft);
      setSidewalkSqft(prevSidewalkSqft);
      setLandscapeBedsSqft(prevLandscapeBedsSqft);
      setFinalLawnSqft(prevFinalLawnSqft);
      setHasHardscapeResult(prevHasHardscapeResult);
      if (map) {
        if (prevLawn) setLawnData(map, prevLawn as any);
        if (prevHardscape) setAutoHardscapeData(map, prevHardscape as any);
        if (prevLandscapeBeds) setLandscapeBedData(map, prevLandscapeBeds as any);
      }
      setError("Auto-detect hardscape failed.");
    } finally {
      setAutoDetectLoading(false);
    }
  }, [
    autoHardscapeFC,
    autoHardscapeSqft,
    drivewaySqft,
    estimatedLawnSqft,
    finalLawnSqft,
    hasHardscapeResult,
    landscapeBedsFC,
    landscapeBedsSqft,
    lawnFC,
    parcelFC,
    sidewalkSqft,
    updateArea,
  ]);

  return (
    <div className="min-h-screen bg-white p-4">
      <div className="mx-auto max-w-6xl">
        <div className="mb-3">
          <div className="text-xl font-semibold">ClearPath Measure (v0)</div>
          <div className="text-sm text-gray-500">Search an address, draw the lawn polygon, and see square footage.</div>
        </div>

        {error && (
          <div className="mb-3 rounded-xl border border-yellow-300 bg-yellow-50 p-3 text-sm text-yellow-900">
            {error}
          </div>
        )}

        <div className="grid grid-cols-1 gap-4 md:grid-cols-[1fr_420px]">
          <div className="relative overflow-hidden rounded-2xl border shadow-sm">
            <div ref={mapContainerRef} className="map-touch-zone h-[70vh] w-full touch-none" />
          </div>

          <div className="rounded-2xl border p-4 shadow-sm">
            <div className="text-sm font-semibold text-gray-500">ADDRESS</div>
            <div className="mb-4 text-base">{address || "Search an address (top-left)..."}</div>
            <div className="mb-3 text-sm text-gray-500">
              After entering an address, click Load Parcel Boundary to display official property lines.
            </div>

            <div className="mb-3 flex items-center gap-2">
              <button
                type="button"
                className="min-h-12 flex-1 rounded-lg border px-5 py-4 text-base font-semibold hover:bg-gray-50"
                onClick={() => {
                  void runButtonEquivalentRenderPath("button");
                }}
              >
                Load Parcel Boundary
              </button>
            </div>

            <div className="mb-3">
              <button
                type="button"
                className="min-h-12 w-full rounded-lg border px-5 py-4 text-base font-semibold hover:bg-gray-50 disabled:opacity-50"
                onClick={() => {
                  void handleAutoDetectHardscape();
                }}
                disabled={autoDetectLoading || !(parcelFC ?? lastParcelFcRef.current)}
              >
                {autoDetectLoading ? "Detecting Hardscape..." : "Auto-Detect Hardscape"}
              </button>
            </div>

            <div className="mb-4 grid grid-cols-2 gap-2">
              <button
                type="button"
                className="min-h-12 rounded-lg border px-5 py-4 text-base font-semibold hover:bg-gray-50 disabled:opacity-50"
                onClick={handleUndo}
                disabled={historyRef.current.length <= 1}
              >
                Undo
              </button>
              <button
                type="button"
                className="min-h-12 rounded-lg border px-5 py-4 text-base font-semibold hover:bg-gray-50 disabled:opacity-50"
                onClick={handleRedo}
                disabled={redoRef.current.length === 0}
              >
                Redo
              </button>
            </div>

            <div className="mb-4 rounded-xl bg-gray-50 p-3">
              <div className="flex items-center justify-between gap-3">
                <button
                  type="button"
                  className={`flex-1 rounded-lg border px-5 py-4 text-base font-semibold ${
                    freehandMode ? "bg-gray-900 text-white" : "bg-white hover:bg-gray-100"
                  }`}
                  onClick={() => setFreehandMode((v) => !v)}
                >
                  Freehand
                </button>
                <span className="rounded-md border bg-white px-3 py-2 text-xs font-semibold text-gray-600">
                  {freehandMode ? "ON" : "OFF"}
                </span>
              </div>
              <label className="mt-3 block text-sm font-semibold text-gray-600">Simplify Tolerance</label>
              <input
                type="range"
                min="0.00001"
                max="0.0005"
                step="0.00001"
                value={simplifyTolerance}
                onChange={(e) => setSimplifyTolerance(Number(e.target.value))}
                className="mt-2 w-full"
              />
              <div className="mt-1 text-sm text-gray-500">{simplifyTolerance.toFixed(5)}</div>
              <button
                type="button"
                className="mt-3 min-h-12 w-full rounded-lg border px-5 py-4 text-base font-semibold hover:bg-gray-100"
                onClick={() => {
                  const draw = drawRef.current;
                  if (!draw) return;
                  const selected = draw.getSelected().features as any[];
                  if (!selected?.length) return;

                  for (const feature of selected) {
                    if (!feature?.id) continue;
                    const geomType = feature?.geometry?.type;
                    if (geomType !== "Polygon" && geomType !== "MultiPolygon") continue;

                    const simplified = turf.simplify(feature as any, {
                      tolerance: simplifyToleranceRef.current,
                      highQuality: false,
                      mutate: false,
                    }) as any;
                    draw.delete(feature.id);
                    draw.add({
                      type: "Feature",
                      properties: feature.properties ?? {},
                      geometry: simplified.geometry,
                    });
                  }
                  updateArea();
                  pushHistorySnapshot();
                }}
              >
                Simplify Selected
              </button>
            </div>

            <div className="mb-4 rounded-xl bg-gray-50 p-3">
              <label className="flex items-center gap-2 text-base font-medium">
                <input
                  type="checkbox"
                  checked={excludeMode}
                  onChange={(e) => setExcludeMode(e.target.checked)}
                />
                Exclude Area Mode
              </label>
              <label className="mt-3 block text-sm font-semibold text-gray-600">Exclude Type</label>
              <select
                value={excludeType}
                onChange={(e) => setExcludeType(e.target.value as ExcludeType)}
                className="mt-1 min-h-12 w-full rounded-lg border bg-white px-4 py-3 text-base"
                disabled={!excludeMode}
              >
                <option value="hardscape">Hardscape</option>
                <option value="nomow">No-Mow</option>
              </select>
            </div>

            <div className="rounded-xl bg-gray-50 p-3">
              <div className="text-sm font-semibold text-gray-500">TURF AREA</div>
              <div className="mt-2 text-base text-gray-700">Lot Size: {parcelSqft.toLocaleString()} sqft</div>
              <div className="mt-1 text-base text-gray-700">Hardscape Sqft (Auto): {autoHardscapeSqft.toLocaleString()}</div>
              <div className="mt-1 text-base text-gray-700">Driveway Sqft: {drivewaySqft.toLocaleString()}</div>
              <div className="mt-1 text-base text-gray-700">Sidewalk Sqft: {sidewalkSqft.toLocaleString()}</div>
              <div className="mt-1 text-base text-gray-700">Landscape Beds Sqft: {landscapeBedsSqft.toLocaleString()}</div>
              <div className="mt-1 text-base text-gray-700">Final Lawn Sqft: {displayedLawnSqft.toLocaleString()}</div>
              <div className="mt-1 text-base text-gray-700">
                Estimated Lawn Sqft (Auto): {displayedLawnSqft.toLocaleString()}
              </div>
              <div className="mt-1 text-base text-gray-700">Hardscape Excluded Sqft: {hardscapeSqft.toLocaleString()}</div>
              <div className="mt-1 text-base text-gray-700">No-Mow Excluded Sqft: {noMowSqft.toLocaleString()}</div>
              <div className="mt-2 text-sm font-semibold text-gray-500">MOW AREA</div>
              <div className="mt-1 text-3xl font-bold">{displayedLawnSqft.toLocaleString()} sqft</div>
              <div className="text-sm text-gray-500">Tip: draw excludes while Exclude Area Mode is enabled.</div>
            </div>

            <div className="mt-4 rounded-xl bg-gray-50 p-3">
              <div className="mb-3 text-sm font-semibold text-gray-500">QUOTE PANEL</div>

              <label className="mb-2 block text-sm font-semibold text-gray-600">Service</label>
              <select
                value={service}
                onChange={(e) => setService(e.target.value as ServiceType)}
                className="mb-3 min-h-12 w-full rounded-lg border bg-white px-4 py-3 text-base"
              >
                <option value="Mow">Mow</option>
                <option value="Mow+Trim">Mow+Trim</option>
                <option value="Full">Full</option>
              </select>

              <label className="mb-2 block text-sm font-semibold text-gray-600">Condition</label>
              <select
                value={condition}
                onChange={(e) => setCondition(e.target.value as ConditionType)}
                className="mb-3 min-h-12 w-full rounded-lg border bg-white px-4 py-3 text-base"
              >
                <option value="Normal">Normal</option>
                <option value="Overgrown">Overgrown</option>
              </select>

              <label className="mb-2 block text-sm font-semibold text-gray-600">Frequency</label>
              <select
                value={frequency}
                onChange={(e) => setFrequency(e.target.value as FrequencyType)}
                className="mb-3 min-h-12 w-full rounded-lg border bg-white px-4 py-3 text-base"
              >
                <option value="Weekly">Weekly</option>
                <option value="Biweekly">Biweekly</option>
                <option value="One-time">One-time</option>
              </select>

              <div className="rounded-lg border bg-white p-3">
                <div className="text-sm font-semibold text-gray-500">SUGGESTED PRICE</div>
                <div className="mt-1 text-3xl font-bold">${suggestedPrice.toLocaleString()}</div>
              </div>

              <button
                type="button"
                className="mt-3 min-h-12 w-full rounded-lg border px-5 py-4 text-base font-semibold hover:bg-gray-100"
                onClick={async () => {
                  const quoteText = [
                    `Address: ${address || "Not selected"}`,
                    `Turf sqft: ${displayedLawnSqft.toLocaleString()}`,
                    `Service: ${service}`,
                    `Frequency: ${frequency}`,
                    `Condition: ${condition}`,
                    `Suggested Price: $${suggestedPrice.toLocaleString()}`,
                  ].join("\n");

                  try {
                    await navigator.clipboard.writeText(quoteText);
                    setCopyStatus("Copied");
                  } catch {
                    setCopyStatus("Copy failed");
                  }
                }}
              >
                Copy Quote
              </button>
              {copyStatus && <div className="mt-2 text-sm text-gray-500">{copyStatus}</div>}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
