'use strict';
/**
 * MeetSpace pilot server: compares LiveKit Cloud and the Zoom Video SDK.
 * - Issues short-lived join credentials (secrets never reach the browser)
 * - Keeps everyone in a room on the same provider
 * - Stores call-quality samples and participant ratings in MySQL
 * - Serves a password-protected results page
 */
require('dotenv').config();

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');
const { AccessToken } = require('livekit-server-sdk');
const { pool, migrate } = require('./db');

const cfg = {
  port: Number(process.env.PORT || 3000),
  livekitUrl: process.env.LIVEKIT_URL || '',
  livekitKey: process.env.LIVEKIT_API_KEY || '',
  livekitSecret: process.env.LIVEKIT_API_SECRET || '',
  zoomKey: process.env.ZOOM_SDK_KEY || '',
  zoomSecret: process.env.ZOOM_SDK_SECRET || '',
  adminUser: process.env.ADMIN_USER || 'admin',
  adminPassword: process.env.ADMIN_PASSWORD || '',
  roomTtlHours: Number(process.env.ROOM_TTL_HOURS || 12),
  tokenTtlSeconds: 2 * 60 * 60,
};

const enabled = {
  livekit: Boolean(cfg.livekitUrl && cfg.livekitKey && cfg.livekitSecret),
  zoom: Boolean(cfg.zoomKey && cfg.zoomSecret),
};

const app = express();
app.set('trust proxy', 1); // GoDaddy / Passenger sits behind a proxy
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'same-origin');
  res.set('Permissions-Policy', 'camera=(self), microphone=(self), display-capture=(self)');
  if (process.env.ENABLE_ISOLATION === '1') {
    // Lets the Zoom Web SDK use SharedArrayBuffer (better video handling). See README.
    res.set('Cross-Origin-Opener-Policy', 'same-origin');
    res.set('Cross-Origin-Embedder-Policy', 'require-corp');
  }
  next();
});

// ---------- helpers ----------
const ROOM_RE = /^[a-zA-Z0-9_-]{3,40}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function badRequest(res, message) {
  return res.status(400).json({ error: message });
}

function num(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.min(max, Math.max(min, n));
}

function cleanText(v, max) {
  return String(v ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function requireAdmin(req, res, next) {
  if (!cfg.adminPassword) {
    return res.status(503).send('Set ADMIN_PASSWORD in the environment to enable the results page.');
  }
  const header = req.get('authorization') || '';
  const [scheme, encoded] = header.split(' ');
  if (scheme === 'Basic' && encoded) {
    const [user, ...rest] = Buffer.from(encoded, 'base64').toString().split(':');
    if (safeEqual(user, cfg.adminUser) && safeEqual(rest.join(':'), cfg.adminPassword)) return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="Pilot results"');
  return res.status(401).send('Authentication required');
}

async function livekitToken(room, identity, name) {
  const at = new AccessToken(cfg.livekitKey, cfg.livekitSecret, {
    identity,
    name,
    ttl: cfg.tokenTtlSeconds,
  });
  at.addGrant({ roomJoin: true, room: `pilot-${room}`, canPublish: true, canSubscribe: true });
  return at.toJwt();
}

function zoomSignature(room, isHost) {
  const iat = Math.floor(Date.now() / 1000) - 30;
  const payload = {
    app_key: cfg.zoomKey,
    tpc: `pilot-${room}`,
    role_type: isHost ? 1 : 0,
    version: 1,
    iat,
    exp: iat + cfg.tokenTtlSeconds,
  };
  return jwt.sign(payload, cfg.zoomSecret, { algorithm: 'HS256', header: { alg: 'HS256', typ: 'JWT' } });
}

// Keep every participant of a room on the same provider.
// Safe when several people open the same new room at once: only one insert or takeover wins,
// and everyone else reads the winner's choice.
async function resolveRoom(roomCode, requested, attempt = 0) {
  const blind = requested === 'blind';
  const options = Object.keys(enabled).filter((p) => enabled[p]);
  const provider = blind ? options[crypto.randomInt(options.length)] : requested;

  const [ins] = await pool.query(
    'INSERT IGNORE INTO rooms (room_code, provider, blind, created_at) VALUES (?, ?, ?, UTC_TIMESTAMP())',
    [roomCode, provider, blind ? 1 : 0],
  );
  if (ins.affectedRows === 1) return { provider, blind, created: true };

  const [rows] = await pool.query(
    'SELECT provider, blind, created_at FROM rooms WHERE room_code = ?',
    [roomCode],
  );
  const existing = rows[0];
  const fresh = Date.now() - new Date(existing.created_at).getTime() < cfg.roomTtlHours * 3600e3;
  if (fresh && enabled[existing.provider]) {
    return { provider: existing.provider, blind: Boolean(existing.blind), created: false };
  }

  // Expired, or its provider is no longer configured: take the room over, unless someone just did.
  // The WHERE clause re-checks staleness in the database, so only one request can win.
  const [upd] = await pool.query(
    `UPDATE rooms SET provider = ?, blind = ?, created_at = UTC_TIMESTAMP()
     WHERE room_code = ? AND (created_at < UTC_TIMESTAMP() - INTERVAL ? SECOND OR provider NOT IN (?))`,
    [provider, blind ? 1 : 0, roomCode, Math.round(cfg.roomTtlHours * 3600), options],
  );
  if (upd.affectedRows === 1) return { provider, blind, created: true };
  if (attempt >= 2) throw new Error(`Could not set up room ${roomCode}`);
  return resolveRoom(roomCode, requested, attempt + 1);
}

async function sessionExists(id) {
  if (!UUID_RE.test(id)) return false;
  const [rows] = await pool.query('SELECT id FROM sessions WHERE id = ?', [id]);
  return rows.length > 0;
}

// ---------- rate limits ----------
const joinLimiter = rateLimit({ windowMs: 60e3, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false });
const apiLimiter = rateLimit({ windowMs: 60e3, limit: 240, standardHeaders: 'draft-7', legacyHeaders: false });
app.use('/api', apiLimiter);

// ---------- API ----------
app.get('/api/config', (req, res) => {
  res.json({ providers: enabled });
});

app.post('/api/join', joinLimiter, async (req, res) => {
  const room = cleanText(req.body.room, 40).toLowerCase();
  const name = cleanText(req.body.name, 50);
  const requested = req.body.provider;

  if (!ROOM_RE.test(room)) return badRequest(res, 'Room code: 3 to 40 letters, numbers, - or _.');
  if (!name) return badRequest(res, 'Please enter your name.');
  if (!['livekit', 'zoom', 'blind'].includes(requested)) return badRequest(res, 'Unknown provider.');
  if (requested !== 'blind' && !enabled[requested]) return badRequest(res, `${requested} is not configured on the server.`);
  if (requested === 'blind' && !(enabled.livekit && enabled.zoom)) {
    return badRequest(res, 'Blind mode needs both LiveKit and Zoom configured.');
  }

  const { provider, blind, created } = await resolveRoom(room, requested);
  const sessionId = crypto.randomUUID();
  const device = cleanText(req.get('user-agent'), 255);
  const networkType = cleanText(req.body.networkType, 16) || null;

  await pool.query(
    'INSERT INTO sessions (id, provider, room_code, user_name, device, network_type, started_at) VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())',
    [sessionId, provider, room, name, device, networkType],
  );

  const response = { sessionId, provider, blind, room };
  if (provider === 'livekit') {
    response.livekit = { url: cfg.livekitUrl, token: await livekitToken(room, sessionId, name) };
  } else {
    response.zoom = { topic: `pilot-${room}`, signature: zoomSignature(room, created) };
  }
  res.json(response);
});

app.post('/api/sessions/:id/joined', async (req, res) => {
  const joinMs = num(req.body.joinMs, 0, 600000);
  const [r] = await pool.query('UPDATE sessions SET join_ms = ? WHERE id = ? AND join_ms IS NULL', [
    joinMs,
    req.params.id,
  ]);
  res.status(r.affectedRows ? 204 : 404).end();
});

app.post('/api/sessions/:id/metrics', async (req, res) => {
  const id = req.params.id;
  const samples = Array.isArray(req.body.samples) ? req.body.samples.slice(0, 60) : [];
  if (!samples.length) return res.status(204).end();
  if (!(await sessionExists(id))) return res.status(404).end();

  const rows = samples.map((s) => [
    id,
    new Date(num(s.ts, 0, 4102444800000) || Date.now()),
    num(s.rttMs, 0, 60000),
    num(s.jitterMs, 0, 60000),
    num(s.videoLossPct, 0, 100),
    num(s.audioLossPct, 0, 100),
    num(s.fps, 0, 240),
    num(s.width, 0, 10000),
    num(s.height, 0, 10000),
    num(s.freezes, 0, 10000),
    cleanText(s.quality, 16) || null,
  ]);
  await pool.query(
    'INSERT INTO metrics (session_id, ts, rtt_ms, jitter_ms, video_loss_pct, audio_loss_pct, fps, width, height, freezes, quality) VALUES ?',
    [rows],
  );
  res.status(204).end();
});

app.post('/api/sessions/:id/end', async (req, res) => {
  const duration = num(req.body.durationS, 0, 86400);
  await pool.query(
    'UPDATE sessions SET ended_at = UTC_TIMESTAMP(), duration_s = ? WHERE id = ? AND ended_at IS NULL',
    [duration, req.params.id],
  );
  res.status(204).end();
});

app.post('/api/sessions/:id/rating', async (req, res) => {
  const id = req.params.id;
  const audio = num(req.body.audio, 1, 5);
  const video = num(req.body.video, 1, 5);
  const overall = num(req.body.overall, 1, 5);
  if (!audio || !video || !overall) return badRequest(res, 'Please rate audio, video and overall from 1 to 5.');
  if (!(await sessionExists(id))) return res.status(404).end();
  await pool.query(
    'REPLACE INTO ratings (session_id, audio_score, video_score, overall, comment) VALUES (?, ?, ?, ?, ?)',
    [id, Math.round(audio), Math.round(video), Math.round(overall), cleanText(req.body.comment, 1000) || null],
  );
  res.status(204).end();
});

// ---------- results (admin only) ----------
app.get('/results/data', requireAdmin, async (req, res) => {
  const [byProvider] = await pool.query(`
    SELECT s.provider,
           COUNT(*)                         AS sessions,
           COUNT(DISTINCT s.room_code)      AS rooms,
           ROUND(AVG(s.join_ms))            AS avg_join_ms,
           ROUND(SUM(s.duration_s) / 60, 1) AS total_minutes,
           ROUND(AVG(m.rtt), 0)             AS avg_rtt_ms,
           ROUND(AVG(m.jitter), 1)          AS avg_jitter_ms,
           ROUND(AVG(m.vloss), 2)           AS avg_video_loss_pct,
           ROUND(AVG(m.aloss), 2)           AS avg_audio_loss_pct,
           ROUND(AVG(m.fps), 1)             AS avg_fps,
           ROUND(AVG(m.height), 0)          AS avg_height,
           ROUND(SUM(m.freezes) / NULLIF(SUM(s.duration_s) / 60, 0), 2) AS freezes_per_min,
           COUNT(r.session_id)              AS ratings,
           ROUND(AVG(r.audio_score), 2)     AS avg_audio_rating,
           ROUND(AVG(r.video_score), 2)     AS avg_video_rating,
           ROUND(AVG(r.overall), 2)         AS avg_overall_rating
    FROM sessions s
    LEFT JOIN (
      SELECT session_id, AVG(rtt_ms) rtt, AVG(jitter_ms) jitter, AVG(video_loss_pct) vloss,
             AVG(audio_loss_pct) aloss, AVG(fps) fps, AVG(height) height, SUM(freezes) freezes
      FROM metrics GROUP BY session_id
    ) m ON m.session_id = s.id
    LEFT JOIN ratings r ON r.session_id = s.id
    GROUP BY s.provider`);

  const [byNetwork] = await pool.query(`
    SELECT s.provider, COALESCE(s.network_type, 'unknown') AS network_type,
           COUNT(*) AS sessions,
           ROUND(AVG(r.overall), 2) AS avg_overall_rating,
           ROUND(AVG(m.vloss), 2)   AS avg_video_loss_pct,
           ROUND(AVG(m.rtt), 0)     AS avg_rtt_ms
    FROM sessions s
    LEFT JOIN (SELECT session_id, AVG(video_loss_pct) vloss, AVG(rtt_ms) rtt FROM metrics GROUP BY session_id) m
      ON m.session_id = s.id
    LEFT JOIN ratings r ON r.session_id = s.id
    GROUP BY s.provider, network_type
    ORDER BY network_type, s.provider`);

  const [comments] = await pool.query(`
    SELECT s.provider, r.overall, r.comment, r.created_at
    FROM ratings r JOIN sessions s ON s.id = r.session_id
    WHERE r.comment IS NOT NULL
    ORDER BY r.created_at DESC LIMIT 50`);

  res.json({ byProvider, byNetwork, comments, generatedAt: new Date().toISOString() });
});

app.get(['/results', '/results/'], requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, 'private', 'results.html'));
});

app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));

// Errors (Express 5 forwards rejected promises here)
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Server error. Please try again.' });
});

migrate()
  .then(() => console.log('Database ready'))
  .catch((err) => console.error('Database setup failed. Check DB_* settings:', err.message));

app.listen(cfg.port, () => {
  console.log(`Pilot running on port ${cfg.port}. Providers: ${JSON.stringify(enabled)}`);
});
