// ---------------------------------------------------------------------------
// /api/overpass — fast "nearby hospitals, clinics & pharmacies".
//
// Uses Komoot's free keyless Photon OSM API (https://photon.komoot.io/api/),
// queried in parallel for hospital / clinic / pharmacy. Photon is
// location-biased rather than radius-scoped, so results are filtered by
// Haversine distance (radius clamped 1km–50km), deduplicated, sorted by
// distance ascending, and capped at 24.
//
//   GET /api/overpass?lat=<n>&lon=<n>&radius=<metres>
//   -> 200 { results: [{ id, name, lat, lon, type, address }] } (max 24)
//   -> 400 { error: 'Missing coordinates' }
//   -> 503 { error: 'Failed to fetch map data', detail }
// ---------------------------------------------------------------------------

export const config = { runtime: 'nodejs' };

const PHOTON_URL = 'https://photon.komoot.io/api/';
const CATEGORIES = ['hospital', 'clinic', 'pharmacy'] as const;
const DEFAULT_RADIUS_M = 10_000;
const MIN_RADIUS_M = 1_000;
const MAX_RADIUS_M = 50_000;
const TIMEOUT_MS = 7_000;
const LIMIT_PER_CATEGORY = 10;
const MAX_RESULTS = 24;

type ProxyRequest = {
  method?: string;
  query?: Record<string, string | string[] | undefined>;
};

type ProxyResponse = {
  status: (code: number) => ProxyResponse;
  json: (body: unknown) => void;
};

type PhotonFeature = {
  geometry?: { coordinates?: number[] };
  properties?: {
    osm_id?: number;
    name?: string;
    osm_value?: string;
    country?: string;
    state?: string;
    city?: string;
    district?: string;
    suburb?: string;
    street?: string;
    housenumber?: string;
  };
};

type NearbyResult = {
  id: number | null;
  name: string;
  lat: number;
  lon: number;
  type: string;
  address: string;
};

const asString = (value: unknown): string => {
  if (Array.isArray(value)) return String(value[0] ?? '');
  return typeof value === 'string' ? value : '';
};

const haversineMetres = (lat1: number, lon1: number, lat2: number, lon2: number): number => {
  const toRadians = (degrees: number): number => (degrees * Math.PI) / 180;
  const earthRadiusM = 6_371_000;
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * earthRadiusM * Math.asin(Math.sqrt(a));
};

const fetchCategory = async (category: string, lat: number, lon: number): Promise<NearbyResult[]> => {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const params = new URLSearchParams({
      q: category,
      lat: String(lat),
      lon: String(lon),
      limit: String(LIMIT_PER_CATEGORY),
    });
    const response = await fetch(`${PHOTON_URL}?${params}`, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Caremunicate/1.0 (+https://caremunicate.online)',
        Accept: 'application/json',
      },
    });

    if (!response.ok) {
      throw new Error(`Photon API error: ${response.status}`);
    }

    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      throw new Error(`Photon returned non-JSON (${contentType})`);
    }

    const data = (await response.json()) as { features?: PhotonFeature[] };
    const results: NearbyResult[] = [];

    for (const feature of data.features ?? []) {
      const placeLat = Number(feature.geometry?.coordinates?.[1]);
      const placeLon = Number(feature.geometry?.coordinates?.[0]);
      if (!Number.isFinite(placeLat) || !Number.isFinite(placeLon)) continue;
      const p = feature.properties || {};
      const address = [p.country, p.state || p.city, p.district || p.suburb, p.street, p.housenumber].filter(Boolean).join(' ');
      results.push({
        id: feature.properties?.osm_id ?? null,
        name: feature.properties?.name || 'Unknown Facility',
        lat: placeLat,
        lon: placeLon,
        type: feature.properties?.osm_value || category,
        address,
      });
    }

    return results;
  } finally {
    clearTimeout(timeoutId);
  }
};

export default async function handler(req: ProxyRequest, res: ProxyResponse): Promise<void> {
  if (req.method && req.method !== 'GET') {
    res.status(405).json({ error: 'method not allowed' });
    return;
  }

  const latRaw = asString(req.query?.lat).trim();
  const lonRaw = asString(req.query?.lon).trim();
  if (!latRaw || !lonRaw) {
    res.status(400).json({ error: 'Missing coordinates' });
    return;
  }

  const lat = Number(latRaw);
  const lon = Number(lonRaw);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    res.status(400).json({ error: 'Missing coordinates' });
    return;
  }

  const rawRadius = Number(asString(req.query?.radius)) || DEFAULT_RADIUS_M;
  const radius = Math.max(MIN_RADIUS_M, Math.min(MAX_RADIUS_M, rawRadius));

  // Diagnostic: confirms the exact lat/lon + metre radius received from the UI.
  console.log('Photon request:', { lat, lon, radius });

  const settled = await Promise.all(
    CATEGORIES.map(async (category) => {
      try {
        return { results: await fetchCategory(category, lat, lon) };
      } catch (error) {
        console.warn(`Photon ${category} query failed:`, error);
        return { results: null, error };
      }
    })
  );

  const failures = settled.filter((outcome) => outcome.results === null);
  if (failures.length === settled.length) {
    const lastError = failures[failures.length - 1]?.error;
    console.error('Photon API error:', lastError);
    res.status(503).json({
      error: 'Failed to fetch map data',
      detail: lastError instanceof Error ? lastError.message : String(lastError ?? 'unknown'),
    });
    return;
  }

  const seen = new Set<string>();
  const collected: { result: NearbyResult; distance: number }[] = [];

  for (const outcome of settled) {
    for (const result of outcome.results ?? []) {
      const key = result.id !== null ? `id:${result.id}` : `pos:${result.lat},${result.lon}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const distance = haversineMetres(lat, lon, result.lat, result.lon);
      if (distance > radius) continue;
      collected.push({ result, distance });
    }
  }

  collected.sort((a, b) => a.distance - b.distance);
  const results = collected.slice(0, MAX_RESULTS).map((entry) => entry.result);
  res.status(200).json({ results });
}
