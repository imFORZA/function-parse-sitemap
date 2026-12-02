'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const index = require('../index.js');

// Each successful getAllURLs response must list only URLs extracted for that
// request. These tests fail while extracted URLs accumulate in the process-wide
// list and are returned to later callers.

function unique(urls) {
  const seen = [];
  for (const url of urls) {
    if (!seen.includes(url)) seen.push(url);
  }
  return seen;
}

function urlset(locs) {
  const urls = locs.map((loc) => `<url><loc>${loc}</loc></url>`).join('');
  return '<?xml version="1.0" encoding="UTF-8"?>' +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`;
}

function sitemapIndex(locs) {
  const entries = locs.map((loc) => `<sitemap><loc>${loc}</loc></sitemap>`).join('');
  return '<?xml version="1.0" encoding="UTF-8"?>' +
    `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries}</sitemapindex>`;
}

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

function invoke(site, via) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`timed out waiting for getAllURLs via ${via}`));
    }, 8000);
    const res = {
      statusCode: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      send(payload) {
        clearTimeout(timer);
        const body = typeof payload === 'string'
          ? payload
          : JSON.parse(JSON.stringify(payload));
        resolve({ statusCode: this.statusCode, body });
      }
    };
    const req = { body: {}, query: {} };
    if (via === 'query') req.query.site = site;
    else req.body.site = site;
    index.getAllURLs(req, res);
  });
}

async function pageSite(paths) {
  const server = await listen((req, res) => {
    if (req.url !== '/sitemap.xml') {
      res.writeHead(404);
      res.end();
      return;
    }
    const port = server.address().port;
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(urlset(paths.map((path) => `http://127.0.0.1:${port}${path}`)));
  });
  const port = server.address().port;
  return {
    server,
    site: `http://127.0.0.1:${port}`,
    urls: paths.map((path) => `http://127.0.0.1:${port}${path}`)
  };
}

async function indexSite(nestedPath) {
  const server = await listen((req, res) => {
    const port = server.address().port;
    if (req.url === '/sitemap.xml') {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(sitemapIndex([`http://127.0.0.1:${port}/nested.xml`]));
      return;
    }
    if (req.url === '/nested.xml') {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(urlset([`http://127.0.0.1:${port}${nestedPath}`]));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const port = server.address().port;
  return {
    server,
    site: `http://127.0.0.1:${port}`,
    urls: [`http://127.0.0.1:${port}${nestedPath}`],
    sitemaps: [
      `http://127.0.0.1:${port}/sitemap.xml`,
      `http://127.0.0.1:${port}/nested.xml`
    ]
  };
}

async function assertCurrentRequestOnly(firstSite, viaFirst, secondSite, viaSecond) {
  const first = await invoke(firstSite.site, viaFirst);
  const second = await invoke(secondSite.site, viaSecond);

  assert.equal(first.statusCode, 200);
  assert.deepEqual(first.body.domains, unique(firstSite.urls));
  assert.equal(second.statusCode, 200);
  assert.deepEqual(second.body.domains, unique(secondSite.urls));
  return { first, second };
}

test('a later body call returns only URLs from that call', async () => {
  const callerA = await pageSite([
    '/unreleased/draft-page',
    '/unreleased/draft-page',
    '/unreleased/second-page'
  ]);
  const callerB = await pageSite(['/catalog/public-page']);
  try {
    await assertCurrentRequestOnly(callerA, 'body', callerB, 'body');
  } finally {
    await close(callerA.server);
    await close(callerB.server);
  }
});

test('a later query call returns only URLs from that call', async () => {
  const callerA = await pageSite(['/unreleased/query-draft']);
  const callerB = await pageSite(['/catalog/query-page']);
  try {
    await assertCurrentRequestOnly(callerA, 'query', callerB, 'query');
  } finally {
    await close(callerA.server);
    await close(callerB.server);
  }
});

test('a query call does not receive URLs extracted for an earlier body call', async () => {
  const callerA = await pageSite(['/unreleased/body-only']);
  const callerB = await pageSite(['/catalog/query-only']);
  try {
    await assertCurrentRequestOnly(callerA, 'body', callerB, 'query');
  } finally {
    await close(callerA.server);
    await close(callerB.server);
  }
});

test('a body call does not receive URLs extracted for an earlier query call', async () => {
  const callerA = await pageSite([
    '/shared/item',
    '/unreleased/query-private'
  ]);
  const callerB = await pageSite([
    '/shared/item',
    '/catalog/body-only'
  ]);
  try {
    await assertCurrentRequestOnly(callerA, 'query', callerB, 'body');
  } finally {
    await close(callerA.server);
    await close(callerB.server);
  }
});

test('URLs found through a sitemap index do not leak to the next caller', async () => {
  const callerA = await indexSite('/unreleased/from-index');
  const callerB = await pageSite(['/catalog/after-index']);
  try {
    const { first } = await assertCurrentRequestOnly(callerA, 'body', callerB, 'query');
    assert.deepEqual(first.body.sitemaps, callerA.sitemaps);
  } finally {
    await close(callerA.server);
    await close(callerB.server);
  }
});

test('a sitemap index call does not return URLs extracted for an earlier urlset', async () => {
  const callerA = await pageSite(['/unreleased/before-index']);
  const callerB = await indexSite('/catalog/index-page');
  try {
    const { second } = await assertCurrentRequestOnly(callerA, 'body', callerB, 'query');
    assert.deepEqual(second.body.sitemaps, callerB.sitemaps);
  } finally {
    await close(callerA.server);
    await close(callerB.server);
  }
});

test('a sitemap with no page URLs does not return URLs extracted earlier', async () => {
  const callerA = await pageSite(['/unreleased/still-private']);
  const callerB = await pageSite([]);
  try {
    await assertCurrentRequestOnly(callerA, 'body', callerB, 'query');
  } finally {
    await close(callerA.server);
    await close(callerB.server);
  }
});
