const express = require('express');
const cors = require('cors');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const satellite = require('satellite.js');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 5000;

// Middleware
app.use(cors());
app.use(express.json());

// Store satellite data cache
const CACHE_DIR = path.join(__dirname, '.cache');
const TLE_CACHE_FILE = path.join(CACHE_DIR, 'tle-active.txt');
const TLE_META_FILE = path.join(CACHE_DIR, 'tle-meta.json');
const POSITION_CACHE_DURATION = 5 * 60 * 1000; // 5 minutes (local propagation)
const TLE_REFRESH_INTERVAL = 3 * 60 * 60 * 1000; // 3 hours (upstream TLE fetch)
const COOLDOWN_DURATION = 2 * 60 * 60 * 1000; // 2 hours on HTTP 403 / 429

let satrecCache = [];
let satelliteCache = [];
let lastTleFetchTime = 0;
let lastPositionUpdateTime = 0;
let cachedSourceUrl = null;
let cachedIsFallback = false;
let sourceCooldowns = {};
let manualRetryUsedSources = new Set();
let fetchInFlight = null;

const defaultTleSources = [
  'https://celestrak.org/NORAD/elements/gp.php?GROUP=active&FORMAT=tle',
  'https://www.amsat.org/tle/current/nasabare.txt'
];
const configuredTleSources = (process.env.TLE_SOURCES || process.env.TLE_URL || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);
const TLE_SOURCES = [...new Set([...configuredTleSources, ...defaultTleSources])];

// Parse raw TLE text into satellite.js satrec objects
function parseTLEToSatrecs(tleData) {
  if (typeof tleData !== 'string' || !tleData.trim()) {
    return { satrecs: [], tleRecords: 0 };
  }

  const lines = tleData.trim().split('\n');
  const satrecs = [];
  let tleRecords = 0;

  for (let i = 0; i < lines.length; i += 3) {
    if (i + 2 < lines.length) {
      tleRecords++;
      const name = lines[i].trim();
      const tleLine1 = lines[i + 1];
      const tleLine2 = lines[i + 2];

      try {
        const satrec = satellite.twoline2satrec(tleLine1, tleLine2);
        satrecs.push({ name: name.replace(/^0\s+/, ''), satrec });
      } catch (error) {
        console.warn(`Failed to parse satellite ${name}:`, error.message);
      }
    }
  }

  return { satrecs, tleRecords };
}

// Calculate current geodetic positions from cached satrec objects (no network calls)
function computePositions(satrecs, now = new Date()) {
  const satellites = [];
  const gmst = satellite.gstime(now);

  for (const { name, satrec } of satrecs) {
    try {
      const positionAndVelocity = satellite.propagate(satrec, now);
      if (positionAndVelocity.position) {
        const position = satellite.eciToGeodetic(positionAndVelocity.position, gmst);
        const lat = satellite.degreesLat(position.latitude);
        const lon = satellite.degreesLong(position.longitude);
        const alt = position.height; // Already in km

        if (!isNaN(lat) && !isNaN(lon) && !isNaN(alt)) {
          satellites.push({
            name,
            lat: parseFloat(lat.toFixed(4)),
            lon: parseFloat(lon.toFixed(4)),
            alt: parseFloat(alt.toFixed(2))
          });
        }
      }
    } catch (error) {
      console.warn(`Failed to propagate satellite ${name}:`, error.message);
    }
  }

  return satellites;
}

function recalculatePositions() {
  if (satrecCache.length === 0) return [];
  satelliteCache = computePositions(satrecCache);
  lastPositionUpdateTime = Date.now();
  return satelliteCache;
}

function writeFileAtomic(filePath, content) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function persistMetaCooldowns() {
  try {
    let existing = {};
    if (fs.existsSync(TLE_META_FILE)) {
      existing = JSON.parse(fs.readFileSync(TLE_META_FILE, 'utf8')) || {};
    }
    existing.cooldowns = sourceCooldowns;
    existing.manualRetryUsed = [...manualRetryUsedSources];
    writeFileAtomic(TLE_META_FILE, JSON.stringify(existing, null, 2));
  } catch (error) {
    console.warn('Failed to persist TLE cooldown metadata:', error.message);
  }
}

function saveTleCache(tleText, meta) {
  writeFileAtomic(TLE_CACHE_FILE, tleText);
  writeFileAtomic(
    TLE_META_FILE,
    JSON.stringify({ ...meta, cooldowns: sourceCooldowns, manualRetryUsed: [...manualRetryUsedSources] }, null, 2)
  );
}

function loadTleCache() {
  try {
    if (!fs.existsSync(TLE_META_FILE)) return false;
    const metaRaw = fs.readFileSync(TLE_META_FILE, 'utf8');
    const meta = JSON.parse(metaRaw);

    if (meta && meta.cooldowns && typeof meta.cooldowns === 'object') {
      const now = Date.now();
      for (const [url, until] of Object.entries(meta.cooldowns)) {
        if (typeof until === 'number' && until > now) {
          sourceCooldowns[url] = until;
        }
      }
    }
    if (meta && Array.isArray(meta.manualRetryUsed)) {
      manualRetryUsedSources = new Set(meta.manualRetryUsed.filter(url => sourceCooldowns[url]));
    }

    if (!fs.existsSync(TLE_CACHE_FILE)) return false;
    const tleText = fs.readFileSync(TLE_CACHE_FILE, 'utf8');
    if (!tleText || !tleText.trim()) return false;

    const { satrecs, tleRecords } = parseTLEToSatrecs(tleText);
    const satellites = computePositions(satrecs);
    if (satellites.length === 0) {
      console.warn('Cached TLE file contained no valid satellites; ignoring cache.');
      return false;
    }

    satrecCache = satrecs;
    satelliteCache = satellites;
    lastTleFetchTime = typeof meta.fetchedAt === 'number' ? meta.fetchedAt : fs.statSync(TLE_CACHE_FILE).mtimeMs;
    lastPositionUpdateTime = Date.now();
    cachedSourceUrl = meta.source || null;
    cachedIsFallback = Boolean(meta.isFallback);

    console.log(
      `Loaded TLE cache from disk: ${cachedSourceUrl || 'unknown'} | TLE records: ${tleRecords} | Parsed satellites: ${satellites.length} | Age: ${Math.round((Date.now() - lastTleFetchTime) / 1000)}s`
    );
    return true;
  } catch (error) {
    console.warn('Failed to load TLE cache from disk (ignoring corrupted cache):', error.message);
    return false;
  }
}

// Helper: parse latitude/longitude coordinates from a natural language message
function parseCoordinatesFromMessage(message) {
  if (!message) return null;

  const text = message.toString();

  // Pattern like: "18.52° N ... 73.85° E" (example from the user)
  const degDirPattern = /(-?\d+(?:\.\d+)?)\s*°?\s*([NnSs])[^0-9+\-]+(-?\d+(?:\.\d+)?)\s*°?\s*([EeWw])/;
  const match = text.match(degDirPattern);
  if (match) {
    let lat = parseFloat(match[1]);
    let lon = parseFloat(match[3]);

    if (match[2].toUpperCase() === 'S') lat = -lat;
    if (match[4].toUpperCase() === 'W') lon = -lon;

    if (!isNaN(lat) && !isNaN(lon)) {
      return { lat, lon, format: 'deg-dir' };
    }
  }

  // Fallback: signed decimal degrees labeled as latitude / longitude
  const labeledPattern = /latitude[^-+0-9]*(-?\d+(?:\.\d+)?)[^0-9-+]+longitude[^-+0-9]*(-?\d+(?:\.\d+)?)/i;
  const labeledMatch = text.match(labeledPattern);
  if (labeledMatch) {
    const lat = parseFloat(labeledMatch[1]);
    const lon = parseFloat(labeledMatch[2]);
    if (!isNaN(lat) && !isNaN(lon)) {
      return { lat, lon, format: 'decimal-labeled' };
    }
  }

  return null;
}

// Helper: great-circle distance (haversine) in kilometers
function toRadians(degrees) {
  return (degrees * Math.PI) / 180;
}

function haversineDistanceKm(lat1, lon1, lat2, lon2) {
  const R = 6371; // Earth radius in km
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) *
      Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function findNearestSatellites(lat, lon, maxResults = 5) {
  if (!satelliteCache || satelliteCache.length === 0) return [];

  const withDistance = satelliteCache.map(sat => {
    const distanceKm = haversineDistanceKm(lat, lon, sat.lat, sat.lon);
    return { ...sat, distanceKm: parseFloat(distanceKm.toFixed(2)) };
  });

  withDistance.sort((a, b) => a.distanceKm - b.distanceKm);
  return withDistance.slice(0, maxResults);
}

// Fetch satellite data from upstream TLE sources with cooldown and cache protection
async function fetchSatelliteData(forceRefresh = false) {
  if (fetchInFlight) {
    return fetchInFlight;
  }

  fetchInFlight = (async () => {
    const errors = [];

    for (let i = 0; i < TLE_SOURCES.length; i++) {
      const source = TLE_SOURCES[i];
      const isFallback = i > 0;

      // Never replace a larger valid primary-source cache with a smaller fallback dataset
      if (isFallback && satrecCache.length > 0 && !cachedIsFallback) {
        console.log(`Keeping existing primary-source cache (${satrecCache.length} satellites) instead of switching to fallback ${source}`);
        return recalculatePositions();
      }

      const cooldownUntil = sourceCooldowns[source];
      if (cooldownUntil && Date.now() < cooldownUntil) {
        if (forceRefresh && !manualRetryUsedSources.has(source)) {
          // Allow one controlled manual retry per cooldown window (e.g. after enabling VPN)
          manualRetryUsedSources.add(source);
          persistMetaCooldowns();
          console.log(`Allowing one manual retry for ${source} despite active cooldown.`);
        } else {
          const msg = `${source} -> skipped (cooldown active until ${new Date(cooldownUntil).toISOString()})`;
          errors.push(msg);
          console.warn(`Satellite fetch skipped: ${msg}`);
          continue;
        }
      } else if (cooldownUntil) {
        delete sourceCooldowns[source];
        manualRetryUsedSources.delete(source);
      }

      try {
        console.log(`Fetching satellite data from: ${source}${isFallback ? ' (fallback)' : ''}`);
        const response = await axios.get(source, {
          timeout: 60000,
          headers: {
            'User-Agent': 'SAT-LM/1.0'
          }
        });

        const { satrecs, tleRecords } = parseTLEToSatrecs(response.data);
        const satellites = computePositions(satrecs);
        if (satellites.length === 0) {
          throw new Error(`TLE source returned no parseable satellites (HTTP ${response.status}, records ${tleRecords})`);
        }

        delete sourceCooldowns[source];
        manualRetryUsedSources.delete(source);
        const fetchedAt = Date.now();
        satrecCache = satrecs;
        satelliteCache = satellites;
        lastTleFetchTime = fetchedAt;
        lastPositionUpdateTime = fetchedAt;
        cachedSourceUrl = source;
        cachedIsFallback = isFallback;

        saveTleCache(response.data, {
          source,
          fetchedAt,
          tleRecords,
          parsedSatellites: satellites.length,
          isFallback
        });

        console.log(
          `Source selected: ${source} | HTTP ${response.status} | TLE records: ${tleRecords} | Parsed satellites: ${satellites.length} | Fallback used: ${isFallback}`
        );
        return satellites;
      } catch (error) {
        const status = error.response?.status;
        if (status === 403 || status === 429) {
          sourceCooldowns[source] = Date.now() + COOLDOWN_DURATION;
          persistMetaCooldowns();
          console.warn(`Applied 2-hour cooldown for ${source} after HTTP ${status}`);
        }
        const msg = `${source} -> ${error.message}`;
        errors.push(msg);
        console.warn(`Satellite fetch failed: ${msg}`);
      }
    }

    if (satrecCache.length > 0) {
      console.warn('All upstream satellite sources unavailable. Recalculating from cached TLE data.');
      return recalculatePositions();
    }

    throw new Error(`All satellite sources failed: ${errors.join(' | ')}`);
  })();

  try {
    return await fetchInFlight;
  } finally {
    fetchInFlight = null;
  }
}

// Ensure cached TLEs are loaded and positions are fresh without unnecessary network calls
async function ensureFreshSatellites(forceRefresh = false) {
  if (satrecCache.length === 0) {
    loadTleCache();
  }

  const now = Date.now();
  const needsTleRefresh = forceRefresh || satrecCache.length === 0 || (now - lastTleFetchTime) > TLE_REFRESH_INTERVAL;

  if (needsTleRefresh) {
    try {
      await fetchSatelliteData(forceRefresh);
      return;
    } catch (refreshError) {
      if (satrecCache.length === 0) throw refreshError;
      console.warn('Using stale TLE cache because upstream refresh failed:', refreshError.message);
    }
  }

  if (satelliteCache.length === 0 || (now - lastPositionUpdateTime) > POSITION_CACHE_DURATION) {
    recalculatePositions();
  }
}

// API Routes

// Get all satellites
app.get('/api/satellites', async (req, res) => {
  try {
    const forceRefresh = req.query.refresh === 'true';
    await ensureFreshSatellites(forceRefresh);
    
    // Apply filters if provided
    let filtered = satelliteCache;
    
    const { search, limit } = req.query;
    
    if (search) {
      const searchTerm = search.toLowerCase();
      filtered = filtered.filter(sat => 
        sat.name.toLowerCase().includes(searchTerm)
      );
    }
    
    if (limit) {
      const limitNum = parseInt(limit);
      if (!isNaN(limitNum) && limitNum > 0) {
        filtered = filtered.slice(0, limitNum);
      }
    }
    
    res.json({
      satellites: filtered,
      total: satelliteCache.length,
      filtered: filtered.length,
      lastUpdate: lastPositionUpdateTime ? new Date(lastPositionUpdateTime).toISOString() : null,
      tleLastUpdate: lastTleFetchTime ? new Date(lastTleFetchTime).toISOString() : null,
      source: cachedSourceUrl,
      stale: (Date.now() - lastTleFetchTime) > TLE_REFRESH_INTERVAL
    });
  } catch (error) {
    console.error('Error in /api/satellites:', error);
    res.status(500).json({ 
      error: 'Failed to fetch satellite data',
      message: error.message 
    });
  }
});

// Chat with Ollama LLM
app.post('/api/chat', async (req, res) => {
  try {
    const { message, model = 'llama3' } = req.body;
    
    if (!message) {
      return res.status(400).json({ error: 'Message is required' });
    }
    
    console.log(`Sending chat request to Ollama with model: ${model}`);
    
    // Ensure satellite cache is loaded and positions are fresh before answering
    try {
      await ensureFreshSatellites();
    } catch (e) {
      console.warn('Warning: failed to refresh satellite data for chat:', e.message);
    }

    // Build satellite context from current cache
    let satelliteContext = '';
    const coords = parseCoordinatesFromMessage(message);

    if (coords && satelliteCache.length > 0) {
      // User asked about a specific latitude/longitude: find nearest satellites
      const nearest = findNearestSatellites(coords.lat, coords.lon, 5);
      satelliteContext = JSON.stringify({
        queryCoordinates: {
          lat: coords.lat,
          lon: coords.lon
        },
        nearestSatellites: nearest
      });
    } else if (satelliteCache.length > 0) {
      const lowerMessage = message.toLowerCase();
      // Try to find satellites whose names appear in the question
      let relevantSatellites = satelliteCache.filter(sat =>
        lowerMessage.includes(sat.name.toLowerCase())
      );

      // If none match, just take a small sample from the cache
      if (relevantSatellites.length === 0) {
        relevantSatellites = satelliteCache.slice(0, 20);
      } else {
        relevantSatellites = relevantSatellites.slice(0, 20);
      }

      satelliteContext = JSON.stringify({
        satellites: relevantSatellites
      });
    }

    // Enhance the prompt with satellite context and strict rules
    const contextPrompt = `You are an assistant for satellite tracking.
You are given JSON data about satellites and, if the user asked about coordinates, the nearest satellites to that location.
Each satellite has a name, latitude, longitude, altitude, and (for coordinate queries) distanceKm from the asked location.
Only use this data when answering. If you are not sure or the answer is not directly supported by the data,
reply exactly with: "I don't know based on the available satellite data."
Do NOT invent satellite names, positions, numbers, or facts that are not clearly implied by the data.
Satellite data (JSON):
${satelliteContext || '[]'}

User question: ${message}`;
    
    const ollamaResponse = await axios.post(

      (process.env.OLLAMA_HOST || 'http://127.0.0.1:11434') + '/api/generate',
      {
        model: model,
        prompt: contextPrompt,
        stream: false,
        options: {
          // Lower temperature to reduce hallucinations
          temperature: 0.1
        }
      },
      {
        timeout: 5 * 60 * 1000, // 5 minutes to allow long generations
        headers: {
          'Content-Type': 'application/json'
        }
      }
    );
    
    const response = ollamaResponse.data.response;
    
    res.json({
      response: response,
      model: model,
      timestamp: new Date().toISOString()
    });
    
  } catch (error) {
    console.error('Error in /api/chat:', error.message);
    
    if (error.code === 'ECONNREFUSED') {
      res.status(503).json({ 
        error: 'Ollama service unavailable',
        message: 'Please ensure Ollama is running on http://localhost:11434'
      });
    } else if (error.response?.status === 404) {
      res.status(404).json({
        error: 'Model not found',
        message: 'Please ensure the specified model is available in Ollama'
      });
    } else {
      res.status(500).json({ 
        error: 'Chat service error',
        message: error.message 
      });
    }
  }
});

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    cache: {
      satellites: satelliteCache.length,
      source: cachedSourceUrl,
      lastUpdate: lastPositionUpdateTime ? new Date(lastPositionUpdateTime).toISOString() : null,
      tleLastUpdate: lastTleFetchTime ? new Date(lastTleFetchTime).toISOString() : null
    }
  });
});

// Get specific satellite by name
app.get('/api/satellites/:name', (req, res) => {
  const satelliteName = req.params.name.toLowerCase();
  const satellite = satelliteCache.find(sat => 
    sat.name.toLowerCase().includes(satelliteName)
  );
  
  if (satellite) {
    res.json(satellite);
  } else {
    res.status(404).json({ error: 'Satellite not found' });
  }
});

// Error handling middleware
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({
    error: 'Internal server error',
    message: err.message
  });
});

// Start server
app.listen(PORT, () => {
  console.log(`🚀 SAT-LM Backend server running on port ${PORT}`);
  console.log(`📡 Satellite API: http://localhost:${PORT}/api/satellites`);
  console.log(`💬 Chat API: http://localhost:${PORT}/api/chat`);
  console.log(`🩺 Health check: http://localhost:${PORT}/api/health`);
  
  // Initialize satellite data from disk cache first, then refresh if needed
  loadTleCache();
  ensureFreshSatellites().catch(err => {
    console.warn('Initial satellite data fetch failed:', err.message);
  });

  // Recalculate satellite positions locally every 5 minutes without external requests
  setInterval(() => {
    if (satrecCache.length > 0) {
      recalculatePositions();
    }
  }, POSITION_CACHE_DURATION).unref();
});