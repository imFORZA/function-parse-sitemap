'use strict';

const assert = require('node:assert/strict');
const http = require('http');
const { test } = require('node:test');

// Bounds one getAllURLs invocation must enforce. The function keeps every
// distinct location in a process-wide array and downloads every nested
// sitemap the document names. These limits are the contract: exceeding any
// of them is the bug, and a fix has to stay inside all of them.
const MAX_URLS = 10000;
const MAX_SITEMAP_FETCHES = 16;
const MAX_SITEMAP_BYTES = 1024 * 1024;
// Socket buffers can accept a little more than the limiter has already read.
const BODY_READ_SLACK_BYTES = 512 * 1024;

function loadFunction() {
  const resolved = require.resolve('../index.js');
  delete require.cache[resolved];
  return require('../index.js');
}

function mockResponse() {
  let statusCode = 200;
  let resolve;
  const done = new Promise((resolveDone) => {
    resolve = resolveDone;
  });
  return {
    status(code) {
      statusCode = code;
      return this;
    },
    send(payload) {
      resolve({ statusCode, body: payload });
      return this;
    },
    done,
  };
}

function listen(handler) {
  const server = http.createServer(handler);
  server.on('clientError', (err, socket) => {
    socket.destroy(err);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        close() {
          server.closeAllConnections();
          return new Promise((resolveClose) => server.close(resolveClose));
        },
      });
    });
  });
}

function invoke(mod, site, where) {
  const res = mockResponse();
  const req = where === 'query'
    ? { body: {}, query: { site } }
    : { body: { site }, query: {} };
  mod.getAllURLs(req, res);
  return res.done;
}

function urlset(urls) {
  const body = urls.map((loc) => `<url><loc>${loc}</loc></url>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${body}</urlset>`;
}

function uniqueLocs(count, prefix) {
  const locs = new Array(count);
  for (let i = 0; i < count; i++) {
    locs[i] = `${prefix}${i}`;
  }
  return locs;
}

async function serveXml(xml) {
  const hits = [];
  const server = await listen((req, res) => {
    hits.push(req.url);
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(xml);
  });
  return { server, hits };
}

test('body.site stores every distinct location with no cap', async () => {
  const count = MAX_URLS + 1;
  const locs = uniqueLocs(count, 'http://example.com/body/');
  const { server } = await serveXml(urlset(locs));
  try {
    const mod = loadFunction();
    const out = await invoke(mod, `http://127.0.0.1:${server.port}/ignored`, 'body');
    assert.equal(out.statusCode, 200);
    assert.ok(Array.isArray(out.body.domains));
    assert.ok(
      out.body.domains.length >= 1 && out.body.domains.every((loc) => locs.includes(loc)),
      'response locations must be locations taken from this sitemap'
    );
    assert.ok(
      out.body.domains.length <= MAX_URLS,
      `one invocation retained ${out.body.domains.length} locations; the cap is ${MAX_URLS}`
    );
  } finally {
    await server.close();
  }
});

test('query.site keeps locations from earlier invocations', async () => {
  const mod = loadFunction();
  const perCall = Math.floor(MAX_URLS / 2) + 1;

  async function call(tag) {
    const locs = uniqueLocs(perCall, `http://example.com/${tag}/`);
    const { server } = await serveXml(urlset(locs));
    try {
      return await invoke(mod, `http://127.0.0.1:${server.port}`, 'query');
    } finally {
      await server.close();
    }
  }

  const first = await call('first');
  assert.equal(first.statusCode, 200);
  // The handler returns the live array, so later calls mutate an earlier payload.
  const retainedAfterFirst = first.body.domains.length;
  const second = await call('second');
  assert.equal(second.statusCode, 200);
  const retainedAfterSecond = second.body.domains.length;
  assert.equal(retainedAfterFirst, perCall);
  assert.ok(
    retainedAfterSecond <= MAX_URLS,
    `after two invocations the process still held ${retainedAfterSecond} locations; the cap is ${MAX_URLS}`
  );
});

test('a sitemap index downloads every nested sitemap', async () => {
  const childCount = MAX_SITEMAP_FETCHES + 8;
  const hits = [];
  const server = await listen((req, res) => {
    hits.push(req.url);
    const port = server.port;
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    if (req.url === '/sitemap.xml') {
      const entries = [];
      for (let i = 0; i < childCount; i++) {
        entries.push(`<sitemap><loc>http://127.0.0.1:${port}/child-${i}.xml</loc></sitemap>`);
      }
      res.end(`<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries.join('')}</sitemapindex>`);
      return;
    }
    res.end(urlset([`http://example.com${req.url}`]));
  });
  try {
    const mod = loadFunction();
    const out = await invoke(mod, `http://127.0.0.1:${server.port}`, 'body');
    assert.equal(out.statusCode, 200);
    assert.ok(hits.includes('/sitemap.xml'), 'the invocation never requested the sitemap it was given');
    assert.ok(
      hits.length <= MAX_SITEMAP_FETCHES,
      `one invocation downloaded ${hits.length} sitemap documents; the cap is ${MAX_SITEMAP_FETCHES}`
    );
  } finally {
    await server.close();
  }
});

test('a sitemap response larger than the body cap is read to the end', async () => {
  const filler = 'B'.repeat(MAX_SITEMAP_BYTES * 2);
  const xml = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>http://example.com/${filler}</loc></url></urlset>`;
  const payload = Buffer.from(xml);
  let accepted = 0;
  let closed;
  const closedPromise = new Promise((resolve) => {
    closed = resolve;
  });
  const server = await listen((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    let offset = 0;
    const writeMore = () => {
      while (offset < payload.length) {
        const end = Math.min(offset + 16 * 1024, payload.length);
        const ok = res.write(payload.subarray(offset, end));
        accepted += end - offset;
        offset = end;
        if (!ok) {
          res.once('drain', writeMore);
          return;
        }
      }
      res.end();
    };
    res.on('close', () => closed(accepted));
    writeMore();
  });
  try {
    const mod = loadFunction();
    const out = await invoke(mod, `http://127.0.0.1:${server.port}`, 'body');
    const bytesRead = await closedPromise;
    const limit = MAX_SITEMAP_BYTES + BODY_READ_SLACK_BYTES;
    assert.ok(
      bytesRead <= limit,
      `the invocation read ${bytesRead} bytes of one sitemap; the cap is ${MAX_SITEMAP_BYTES} bytes`
    );
    if (out.statusCode === 200) {
      const stored = (out.body.domains || []).reduce((sum, loc) => sum + String(loc).length, 0);
      assert.ok(
        stored <= MAX_SITEMAP_BYTES,
        `retained location text is ${stored} bytes`
      );
    }
  } finally {
    await server.close();
  }
});

test('cost of storing distinct locations grows with the square of the count', async () => {
  async function elapsed(count) {
    const locs = uniqueLocs(count, 'http://example.com/scan/');
    const { server } = await serveXml(urlset(locs));
    try {
      const mod = loadFunction();
      const started = process.hrtime.bigint();
      const out = await invoke(mod, `http://127.0.0.1:${server.port}`, 'body');
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      assert.equal(out.statusCode, 200);
      assert.equal(out.body.domains.length, count);
      return ms;
    } finally {
      await server.close();
    }
  }

  // Warm the HTTP and XML path so the ratio measures the location scan.
  await elapsed(500);

  const ratios = [];
  for (let sample = 0; sample < 3; sample++) {
    const smaller = await elapsed(4000);
    const larger = await elapsed(8000);
    ratios.push(larger / smaller);
  }
  const ordered = [...ratios].sort((a, b) => a - b);
  const median = ordered[1];
  assert.ok(
    median < 3,
    `doubling the location count multiplied runtime by ${median.toFixed(2)} (samples ${ratios.map((ratio) => ratio.toFixed(2)).join(', ')}). A single pass over a bounded set stays under 3.`
  );
});
