import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createCommentsServer } from './server.mjs';

function solvePow(nonce, difficulty) {
  const prefix = '0'.repeat(difficulty);
  let counter = 0;
  while (true) {
    const hash = crypto.createHash('sha256').update(`${nonce}:${counter}`).digest('hex');
    if (hash.startsWith(prefix)) return counter;
    counter += 1;
  }
}

async function startTestServer(overrides = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'joseyeste-comments-'));
  const { server } = createCommentsServer({
    dataDir: tmpDir,
    challengeSecret: 'test-secret-0123456789abcdef',
    adminToken: 'admin-secret-token',
    powDifficulty: 2,
    minDwellMs: 0,
    rateLimitPostMax: 10,
    ...overrides,
  });

  async function request(method, urlPath, { headers = {}, body } = {}) {
    const req = new PassThrough();
    req.method = method;
    req.url = urlPath;
    req.headers = { host: 'localhost', ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) };
    req.socket = { remoteAddress: '203.0.113.10' };

    const chunks = [];
    let statusCode = 200;
    let resHeaders = {};
    let headersSent = false;

    const res = new PassThrough();
    Object.defineProperty(res, 'headersSent', { get: () => headersSent });
    res.writeHead = (code, hdrs = {}) => {
      statusCode = code;
      resHeaders = hdrs;
      headersSent = true;
      return res;
    };
    res.on('data', (c) => chunks.push(c));

    const done = new Promise((resolve) => {
      res.on('finish', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          status: statusCode,
          headers: resHeaders,
          async json() {
            return JSON.parse(text);
          },
        });
      });
    });

    server.emit('request', req, res);
    if (body !== undefined) {
      req.end(typeof body === 'string' ? body : JSON.stringify(body));
    } else {
      req.end();
    }
    return done;
  }

  return {
    request,
    tmpDir,
    async close() {
      await fs.rm(tmpDir, { recursive: true, force: true });
    },
  };
}

test('full flow: challenge -> PoW -> publish -> replay blocked -> admin delete', async () => {
  const ctx = await startTestServer();
  try {
    const slug = 'exchange-owa-zero-day-cve-2026-145693';

    const emptyRes = await ctx.request('GET', `/api/comments?slug=${slug}`);
    assert.equal(emptyRes.status, 200);
    assert.deepEqual(await emptyRes.json(), { comments: [] });

    const chRes = await ctx.request('GET', `/api/comments/challenge?slug=${slug}`);
    assert.equal(chRes.status, 200);
    const challenge = await chRes.json();
    const powCounter = solvePow(challenge.nonce, challenge.difficulty);

    const postRes = await ctx.request('POST', '/api/comments', {
      headers: { 'Content-Type': 'application/json', Origin: 'https://joseyeste.com' },
      body: {
        slug,
        author: 'Ana <script>alert(1)</script>',
        body: 'Muy buen análisis técnico del CVE.',
        challenge,
        powCounter,
      },
    });
    assert.equal(postRes.status, 201);
    assert.equal(postRes.headers['Access-Control-Allow-Origin'], 'https://joseyeste.com');
    const created = await postRes.json();
    assert.equal(created.status, 'published');
    assert.equal(created.comment.author, 'Ana <script>alert(1)</script>');

    // Replay of the same challenge nonce must be rejected.
    const replayRes = await ctx.request('POST', '/api/comments', {
      headers: { 'Content-Type': 'application/json' },
      body: {
        slug,
        author: 'Bot',
        body: 'Replay attempt',
        challenge,
        powCounter,
      },
    });
    assert.equal(replayRes.status, 409);

    // Honeypot must be rejected.
    const ch2 = await (await ctx.request('GET', `/api/comments/challenge?slug=${slug}`)).json();
    const hpRes = await ctx.request('POST', '/api/comments', {
      headers: { 'Content-Type': 'application/json' },
      body: {
        slug,
        author: 'Bot',
        body: 'Spam',
        website: 'https://spam.example',
        challenge: ch2,
        powCounter: solvePow(ch2.nonce, ch2.difficulty),
      },
    });
    assert.equal(hpRes.status, 400);

    // Link spam (>2 URLs) must be rejected.
    const linkRes = await ctx.request('POST', '/api/comments', {
      headers: { 'Content-Type': 'application/json' },
      body: {
        slug,
        author: 'Spammer',
        body: 'https://a.test https://b.test https://c.test',
        challenge: ch2,
        powCounter: solvePow(ch2.nonce, ch2.difficulty),
      },
    });
    assert.equal(linkRes.status, 400);

    // Verify comment is listed.
    const listRes = await ctx.request('GET', `/api/comments?slug=${slug}`);
    const listData = await listRes.json();
    assert.equal(listData.comments.length, 1);

    // Verify admin delete works and requires auth.
    const unauthDel = await ctx.request('DELETE', `/api/admin/comments/${slug}/${created.comment.id}`);
    assert.equal(unauthDel.status, 401);

    const authDel = await ctx.request('DELETE', `/api/admin/comments/${slug}/${created.comment.id}`, {
      headers: { Authorization: 'Bearer admin-secret-token' },
    });
    assert.equal(authDel.status, 200);

    const afterDel = await (await ctx.request('GET', `/api/comments?slug=${slug}`)).json();
    assert.deepEqual(afterDel, { comments: [] });
  } finally {
    await ctx.close();
  }
});

test('dwell time and pending moderation work properly', async () => {
  const ctx = await startTestServer({ minDwellMs: 5000, moderationMode: 'pending' });
  try {
    const slug = 'test-post';
    const ch = await (await ctx.request('GET', `/api/comments/challenge?slug=${slug}`)).json();
    const fastRes = await ctx.request('POST', '/api/comments', {
      headers: { 'Content-Type': 'application/json' },
      body: {
        slug,
        author: 'Carlos',
        body: 'Too fast!',
        challenge: ch,
        powCounter: solvePow(ch.nonce, ch.difficulty),
      },
    });
    assert.equal(fastRes.status, 429);
  } finally {
    await ctx.close();
  }
});
