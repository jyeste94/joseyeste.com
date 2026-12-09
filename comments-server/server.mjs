import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const URL_RE = /(?:https?:\/\/|www\.)\S+/gi;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_USED_NONCES = 20_000;
const MAX_RATE_BUCKETS = 20_000;

/**
 * Load runtime configuration from environment variables with safe defaults.
 */
export function loadConfig(overrides = {}) {
  const allowedOriginsRaw =
    overrides.allowedOrigins ??
    process.env.ALLOWED_ORIGINS ??
    'https://joseyeste.com,https://www.joseyeste.com,http://localhost:4321';

  return {
    port: Number(overrides.port ?? process.env.PORT ?? 8787),
    host: overrides.host ?? process.env.HOST ?? '0.0.0.0',
    dataDir: path.resolve(overrides.dataDir ?? process.env.DATA_DIR ?? './data'),
    challengeSecret:
      overrides.challengeSecret ??
      process.env.CHALLENGE_SECRET ??
      crypto.randomBytes(32).toString('hex'),
    hasExplicitSecret: Boolean(overrides.challengeSecret ?? process.env.CHALLENGE_SECRET),
    adminToken: overrides.adminToken ?? process.env.ADMIN_TOKEN ?? '',
    allowedOrigins: new Set(
      allowedOriginsRaw
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean),
    ),
    trustProxy: (overrides.trustProxy ?? process.env.TRUST_PROXY ?? 'true') === 'true',
    powDifficulty: Math.min(6, Math.max(1, Number(overrides.powDifficulty ?? process.env.POW_DIFFICULTY ?? 4))),
    minDwellMs: Math.max(0, Number(overrides.minDwellMs ?? process.env.MIN_DWELL_MS ?? 3000)),
    maxChallengeAgeMs: Math.max(30_000, Number(overrides.maxChallengeAgeMs ?? process.env.MAX_CHALLENGE_AGE_MS ?? 900_000)),
    moderationMode: (overrides.moderationMode ?? process.env.MODERATION_MODE ?? 'auto') === 'pending' ? 'pending' : 'auto',
    turnstileSecretKey: overrides.turnstileSecretKey ?? process.env.TURNSTILE_SECRET_KEY ?? '',
    rateLimitPostMax: Math.max(1, Number(overrides.rateLimitPostMax ?? process.env.RATE_LIMIT_POST_MAX ?? 5)),
    rateLimitPostWindowMs: Math.max(10_000, Number(overrides.rateLimitPostWindowMs ?? process.env.RATE_LIMIT_POST_WINDOW_MS ?? 900_000)),
    rateLimitGetMax: Math.max(5, Number(overrides.rateLimitGetMax ?? process.env.RATE_LIMIT_GET_MAX ?? 60)),
    rateLimitGetWindowMs: Math.max(10_000, Number(overrides.rateLimitGetWindowMs ?? process.env.RATE_LIMIT_GET_WINDOW_MS ?? 60_000)),
  };
}

function stripControlChars(value, preserveNewlines = false) {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (preserveNewlines && code === 10) {
      out += '\n';
    } else if (code >= 32 && code !== 127) {
      out += value[i];
    }
  }
  return out;
}

function safeEqualHexOrUtf8(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function signChallenge(secret, nonce, slug, ts, difficulty) {
  return crypto
    .createHmac('sha256', secret)
    .update(`${nonce}|${slug}|${ts}|${difficulty}`)
    .digest('hex');
}

function getClientIp(req, trustProxy) {
  if (trustProxy) {
    const cfIp = req.headers['cf-connecting-ip'];
    if (typeof cfIp === 'string' && cfIp.trim()) return cfIp.trim();
    const realIp = req.headers['x-real-ip'];
    if (typeof realIp === 'string' && realIp.trim()) return realIp.trim();
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) {
      return forwarded.split(',')[0].trim();
    }
  }
  return req.socket.remoteAddress ?? 'unknown';
}

function createRateLimiter(maxHits, windowMs) {
  const buckets = new Map();
  return function check(key) {
    const now = Date.now();
    // Periodically prune expired buckets so memory stays bounded.
    if (buckets.size > MAX_RATE_BUCKETS) {
      for (const [entryKey, entry] of buckets) {
        if (entry.resetAt <= now) buckets.delete(entryKey);
      }
      if (buckets.size > MAX_RATE_BUCKETS) buckets.clear();
    }
    const existing = buckets.get(key);
    if (!existing || existing.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return { allowed: true, retryAfterSec: 0 };
    }
    if (existing.count >= maxHits) {
      const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      return { allowed: false, retryAfterSec };
    }
    existing.count += 1;
    return { allowed: true, retryAfterSec: 0 };
  };
}

function createNonceTracker(maxAgeMs) {
  const used = new Map();
  return {
    consumeIfUnused(nonce) {
      const now = Date.now();
      if (used.size > MAX_USED_NONCES) {
        for (const [k, exp] of used) {
          if (exp <= now) used.delete(k);
        }
        if (used.size > MAX_USED_NONCES) used.clear();
      }
      const existingExp = used.get(nonce);
      if (existingExp && existingExp > now) return false;
      used.set(nonce, now + maxAgeMs);
      return true;
    },
  };
}

function createSlugStorage(dataDir) {
  const writeQueues = new Map();

  function filePathForSlug(slug) {
    if (!SLUG_RE.test(slug) || slug.length > 120) {
      throw new Error('Invalid slug');
    }
    return path.join(dataDir, `${slug}.json`);
  }

  async function readComments(slug) {
    const file = filePathForSlug(slug);
    try {
      const raw = await fs.readFile(file, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      if (error && error.code === 'ENOENT') return [];
      throw error;
    }
  }

  async function writeCommentsAtomic(slug, comments) {
    await fs.mkdir(dataDir, { recursive: true });
    const file = filePathForSlug(slug);
    const tmpFile = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fs.writeFile(tmpFile, JSON.stringify(comments, null, 2), 'utf8');
    await fs.rename(tmpFile, file);
  }

  function mutateSlug(slug, mutator) {
    const prev = writeQueues.get(slug) ?? Promise.resolve();
    const next = prev.then(async () => {
      const current = await readComments(slug);
      const { nextList, result } = await mutator(current);
      if (nextList !== undefined) {
        await writeCommentsAtomic(slug, nextList);
      }
      return result;
    });
    const settled = next.catch(() => {});
    writeQueues.set(slug, settled);
    next.finally(() => {
      if (writeQueues.get(slug) === settled) {
        writeQueues.delete(slug);
      }
    });
    return next;
  }

  async function listAllSlugs() {
    try {
      const entries = await fs.readdir(dataDir, { withFileTypes: true });
      return entries
        .filter((e) => e.isFile() && e.name.endsWith('.json'))
        .map((e) => e.name.slice(0, -5))
        .filter((slug) => SLUG_RE.test(slug));
    } catch (error) {
      if (error && error.code === 'ENOENT') return [];
      throw error;
    }
  }

  return { readComments, mutateSlug, listAllSlugs };
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const err = new Error('Payload too large');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('Invalid JSON');
    err.statusCode = 400;
    throw err;
  }
}

async function verifyTurnstile(secretKey, token, ip) {
  if (!secretKey) return true;
  if (typeof token !== 'string' || !token.trim()) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const body = new URLSearchParams({
      secret: secretKey,
      response: token.trim(),
      remoteip: ip,
    });
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: controller.signal,
    });
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data && data.success);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Create an HTTP server handling blog comments, PoW antibot challenges, and admin moderation.
 */
export function createCommentsServer(customConfig = {}) {
  const config = loadConfig(customConfig);
  const storage = createSlugStorage(config.dataDir);
  const postLimiter = createRateLimiter(config.rateLimitPostMax, config.rateLimitPostWindowMs);
  const getLimiter = createRateLimiter(config.rateLimitGetMax, config.rateLimitGetWindowMs);
  const nonces = createNonceTracker(config.maxChallengeAgeMs);

  function corsHeaders(req) {
    const origin = req.headers.origin;
    const headers = {
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Vary': 'Origin',
    };
    if (origin && (config.allowedOrigins.has('*') || config.allowedOrigins.has(origin))) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Access-Control-Allow-Methods'] = 'GET, POST, DELETE, OPTIONS';
      headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization';
      headers['Access-Control-Max-Age'] = '86400';
    }
    return headers;
  }

  function sendJson(req, res, statusCode, payload, extraHeaders = {}) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      ...corsHeaders(req),
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      ...extraHeaders,
    });
    res.end(body);
  }

  function isValidSlug(slug) {
    return typeof slug === 'string' && slug.length > 0 && slug.length <= 120 && SLUG_RE.test(slug);
  }

  function isAuthorizedAdmin(req) {
    if (!config.adminToken) return { configured: false, ok: false };
    const auth = req.headers.authorization ?? '';
    const expected = `Bearer ${config.adminToken}`;
    return { configured: true, ok: safeEqualHexOrUtf8(auth, expected) };
  }

  async function handleGetChallenge(req, res, url) {
    const slug = url.searchParams.get('slug') ?? '';
    if (!isValidSlug(slug)) {
      return sendJson(req, res, 400, { error: 'Slug inválido.' });
    }
    const ip = getClientIp(req, config.trustProxy);
    const limit = getLimiter(`ch:${ip}`);
    if (!limit.allowed) {
      return sendJson(req, res, 429, { error: 'Demasiadas peticiones.' }, { 'Retry-After': String(limit.retryAfterSec) });
    }
    const nonce = crypto.randomBytes(16).toString('hex');
    const ts = Date.now();
    const difficulty = config.powDifficulty;
    const sig = signChallenge(config.challengeSecret, nonce, slug, ts, difficulty);
    return sendJson(req, res, 200, {
      nonce,
      slug,
      ts,
      difficulty,
      minDwellMs: config.minDwellMs,
      sig,
    });
  }

  async function handleGetComments(req, res, url) {
    const slug = url.searchParams.get('slug') ?? '';
    if (!isValidSlug(slug)) {
      return sendJson(req, res, 400, { error: 'Slug inválido.' });
    }
    const ip = getClientIp(req, config.trustProxy);
    const limit = getLimiter(`get:${ip}`);
    if (!limit.allowed) {
      return sendJson(req, res, 429, { error: 'Demasiadas peticiones.' }, { 'Retry-After': String(limit.retryAfterSec) });
    }
    const all = await storage.readComments(slug);
    const visible = all
      .filter((item) => item && item.approved !== false)
      .map(({ id, author, body, createdAt }) => ({ id, author, body, createdAt }))
      .sort((a, b) => new Date(b.createdAt).valueOf() - new Date(a.createdAt).valueOf());
    return sendJson(req, res, 200, { comments: visible });
  }

  async function handlePostComment(req, res) {
    const ip = getClientIp(req, config.trustProxy);
    const limit = postLimiter(`post:${ip}`);
    if (!limit.allowed) {
      return sendJson(
        req,
        res,
        429,
        { error: 'Has enviado varios comentarios seguidos. Espera unos minutos antes de volver a intentarlo.' },
        { 'Retry-After': String(limit.retryAfterSec) },
      );
    }

    const contentType = req.headers['content-type'] ?? '';
    if (!contentType.toLowerCase().includes('application/json')) {
      return sendJson(req, res, 415, { error: 'Content-Type debe ser application/json.' });
    }

    let payload;
    try {
      payload = await readJsonBody(req);
    } catch (err) {
      return sendJson(req, res, err.statusCode ?? 400, { error: err.message });
    }

    // Honeypot check: automated bots populate hidden fields.
    if (typeof payload.website === 'string' && payload.website.trim().length > 0) {
      return sendJson(req, res, 400, { error: 'Solicitud rechazada.' });
    }

    const slug = typeof payload.slug === 'string' ? payload.slug.trim() : '';
    if (!isValidSlug(slug)) {
      return sendJson(req, res, 400, { error: 'Slug inválido.' });
    }

    const author = stripControlChars(typeof payload.author === 'string' ? payload.author : '').trim();
    if (author.length < 2 || author.length > 50) {
      return sendJson(req, res, 400, { error: 'El nombre debe tener entre 2 y 50 caracteres.' });
    }

    const bodyText = stripControlChars(typeof payload.body === 'string' ? payload.body : '', true)
      .replace(/\r\n?/g, '\n')
      .trim();
    if (bodyText.length < 3 || bodyText.length > 1500) {
      return sendJson(req, res, 400, { error: 'El comentario debe tener entre 3 y 1500 caracteres.' });
    }

    const urlMatches = bodyText.match(URL_RE) ?? [];
    if (urlMatches.length > 2) {
      return sendJson(req, res, 400, { error: 'No se permiten más de 2 enlaces por comentario.' });
    }

    // Verify signed PoW challenge & dwell time.
    const ch = payload.challenge ?? {};
    const nonce = typeof ch.nonce === 'string' ? ch.nonce : '';
    const ts = Number(ch.ts);
    const difficulty = Number(ch.difficulty);
    const sig = typeof ch.sig === 'string' ? ch.sig : '';
    const powCounter = payload.powCounter;

    if (!/^[a-f0-9]{32}$/.test(nonce) || !Number.isFinite(ts) || difficulty !== config.powDifficulty) {
      return sendJson(req, res, 400, { error: 'Reto de seguridad inválido. Recarga e inténtalo de nuevo.' });
    }

    const expectedSig = signChallenge(config.challengeSecret, nonce, slug, ts, difficulty);
    if (!safeEqualHexOrUtf8(sig, expectedSig)) {
      return sendJson(req, res, 403, { error: 'Firma de verificación inválida.' });
    }

    const elapsed = Date.now() - ts;
    if (elapsed < config.minDwellMs) {
      return sendJson(req, res, 429, { error: 'Envío demasiado rápido. Espera un par de segundos.' });
    }
    if (elapsed > config.maxChallengeAgeMs) {
      return sendJson(req, res, 400, { error: 'El reto de seguridad ha caducado. Inténtalo de nuevo.' });
    }

    if (!Number.isInteger(powCounter) || powCounter < 0 || powCounter > 50_000_000) {
      return sendJson(req, res, 400, { error: 'Prueba anti-bot inválida.' });
    }

    const powHash = crypto.createHash('sha256').update(`${nonce}:${powCounter}`).digest('hex');
    if (!powHash.startsWith('0'.repeat(difficulty))) {
      return sendJson(req, res, 403, { error: 'Verificación anti-bot incorrecta.' });
    }

    if (!nonces.consumeIfUnused(nonce)) {
      return sendJson(req, res, 409, { error: 'Este envío ya se ha procesado. Recarga el formulario.' });
    }

    if (config.turnstileSecretKey) {
      const turnstileOk = await verifyTurnstile(config.turnstileSecretKey, payload.turnstileToken, ip);
      if (!turnstileOk) {
        return sendJson(req, res, 403, { error: 'Fallo en la verificación de Cloudflare Turnstile.' });
      }
    }

    const approved = config.moderationMode === 'auto';
    const record = {
      id: crypto.randomUUID(),
      author,
      body: bodyText,
      createdAt: new Date().toISOString(),
      approved,
    };

    await storage.mutateSlug(slug, (current) => ({
      nextList: [...current, record],
      result: record,
    }));

    return sendJson(req, res, 201, {
      status: approved ? 'published' : 'pending',
      comment: {
        id: record.id,
        author: record.author,
        body: record.body,
        createdAt: record.createdAt,
      },
    });
  }

  async function handleAdminList(req, res, url) {
    const auth = isAuthorizedAdmin(req);
    if (!auth.configured) return sendJson(req, res, 503, { error: 'Admin disabled' });
    if (!auth.ok) return sendJson(req, res, 401, { error: 'Unauthorized' });

    const statusFilter = url.searchParams.get('status') ?? 'pending';
    const slugs = await storage.listAllSlugs();
    const items = [];
    for (const slug of slugs) {
      const comments = await storage.readComments(slug);
      for (const c of comments) {
        if (statusFilter === 'pending' && c.approved !== false) continue;
        items.push({ slug, ...c });
      }
    }
    items.sort((a, b) => new Date(b.createdAt).valueOf() - new Date(a.createdAt).valueOf());
    return sendJson(req, res, 200, { comments: items });
  }

  async function handleAdminMutate(req, res, slug, id, action) {
    const auth = isAuthorizedAdmin(req);
    if (!auth.configured) return sendJson(req, res, 503, { error: 'Admin disabled' });
    if (!auth.ok) return sendJson(req, res, 401, { error: 'Unauthorized' });
    if (!isValidSlug(slug) || !id) return sendJson(req, res, 400, { error: 'Parámetros inválidos.' });

    const found = await storage.mutateSlug(slug, (current) => {
      const idx = current.findIndex((c) => c.id === id);
      if (idx === -1) return { nextList: undefined, result: false };
      if (action === 'delete') {
        const nextList = current.filter((c) => c.id !== id);
        return { nextList, result: true };
      }
      const nextList = current.map((c) => (c.id === id ? { ...c, approved: true } : c));
      return { nextList, result: true };
    });

    if (!found) return sendJson(req, res, 404, { error: 'Comentario no encontrado.' });
    return sendJson(req, res, 200, { ok: true });
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, corsHeaders(req));
        res.end();
        return;
      }

      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      const pathname = url.pathname;

      if (req.method === 'GET' && pathname === '/health') {
        return sendJson(req, res, 200, { ok: true });
      }
      if (req.method === 'GET' && pathname === '/api/comments/challenge') {
        return await handleGetChallenge(req, res, url);
      }
      if (req.method === 'GET' && pathname === '/api/comments') {
        return await handleGetComments(req, res, url);
      }
      if (req.method === 'POST' && pathname === '/api/comments') {
        return await handlePostComment(req, res);
      }
      if (req.method === 'GET' && pathname === '/api/admin/comments') {
        return await handleAdminList(req, res, url);
      }

      const approveMatch = pathname.match(/^\/api\/admin\/comments\/([a-z0-9-]+)\/([^/]+)\/approve$/);
      if (req.method === 'POST' && approveMatch) {
        return await handleAdminMutate(req, res, approveMatch[1], decodeURIComponent(approveMatch[2]), 'approve');
      }

      const deleteMatch = pathname.match(/^\/api\/admin\/comments\/([a-z0-9-]+)\/([^/]+)$/);
      if (req.method === 'DELETE' && deleteMatch) {
        return await handleAdminMutate(req, res, deleteMatch[1], decodeURIComponent(deleteMatch[2]), 'delete');
      }

      return sendJson(req, res, 404, { error: 'Not found' });
    } catch (error) {
      console.error('Unhandled request error:', error);
      if (!res.headersSent) {
        sendJson(req, res, 500, { error: 'Internal server error' });
      }
    }
  });

  return { server, config };
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  const { server, config } = createCommentsServer();
  if (!config.hasExplicitSecret) {
    console.warn('[comments-server] CHALLENGE_SECRET no definido; usando clave temporal en memoria.');
  }
  server.listen(config.port, config.host, () => {
    console.log(
      `[comments-server] Escuchando en http://${config.host}:${config.port} (data: ${config.dataDir}, mode: ${config.moderationMode})`,
    );
  });
}
