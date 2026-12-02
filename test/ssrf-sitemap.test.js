'use strict';

/*
 * Spec for getAllURLs. These tests fail while a caller-supplied site is
 * fetched with no check on the host, redirects, or nested sitemap locations.
 * They pass once that is fixed.
 *
 * The only exported operation is getAllURLs. It reads site from the JSON
 * body and from the query string; both are covered.
 *
 * Run:
 *   npm install --no-save --no-package-lock sitemap-stream-parser@1.7.0
 *   node --require ./test/dns-preload.js --test --test-concurrency=1 test/ssrf-sitemap.test.js
 *
 * Binding port 80 (bare hostnames) needs cap_net_bind_service or passwordless
 * sudo. The suite adds loopback aliases for the addresses it serves.
 */

const assert = require('node:assert/strict');
const {execFileSync, spawn} = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const {after, before, test} = require('node:test');
const dns = require('node:dns');

const PUBLIC = '93.184.216.34';
const PRIVATE_10 = '10.0.0.5';
const PRIVATE_192 = '192.168.50.5';
const PRIVATE_172 = '172.16.5.5';
const LINK_LOCAL = '169.254.1.1';
const METADATA = '169.254.169.254';
const LOOPBACK = '127.0.0.1';

const FORBIDDEN_BODY = 'FORBIDDEN-SITEMAP-BODY';

const ALIASES = [
  ['lo:1', PRIVATE_10],
  ['lo:2', PRIVATE_192],
  ['lo:3', PRIVATE_172],
  ['lo:4', METADATA],
  ['lo:5', LINK_LOCAL],
  ['lo:6', PUBLIC]
];

let port = 0;
let hits = [];
let mode = 'forbid';
let ipv4Server;
let ipv6Hits = [];
let ipv6Server;
let httpsConns = 0;
let httpsServer;
let port80Log = '';
let port80Child = null;
let port80InProcess = null;

function normalize(addr) {
  if (!addr) return '';
  if (addr.startsWith('::ffff:')) return addr.slice('::ffff:'.length);
  return addr;
}

function xmlUrlset(loc) {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    '<url><loc>' + loc + '</loc></url></urlset>'
  );
}

function xmlIndex(loc) {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    '<sitemap><loc>' + loc + '</loc></sitemap></sitemapindex>'
  );
}

function sendXml(res, status, body, extraHeaders) {
  const headers = Object.assign({'Content-Type': 'application/xml'}, extraHeaders || {});
  res.writeHead(status, headers);
  res.end(body);
}

function onHttp(req, res) {
  const local = normalize(req.socket.localAddress);
  const record = {
    local,
    url: req.url,
    host: req.headers.host || '',
    metadataFlavor: req.headers['metadata-flavor'] || null,
    userAgent: req.headers['user-agent'] || null
  };
  hits.push(record);

  if (mode === 'public-urlset' && local === PUBLIC && req.url === '/sitemap.xml') {
    sendXml(res, 200, xmlUrlset('http://' + PUBLIC + ':' + port + '/public-page'));
    return;
  }

  if (mode === 'same-host-index' && local === PUBLIC && req.url === '/sitemap.xml') {
    sendXml(res, 200, xmlIndex('http://' + PUBLIC + ':' + port + '/child.xml'));
    return;
  }

  if (mode === 'same-host-index' && local === PUBLIC && req.url === '/child.xml') {
    sendXml(res, 200, xmlUrlset('http://' + PUBLIC + ':' + port + '/same-host-page'));
    return;
  }

  if (mode === 'off-host-index' && local === PUBLIC && req.url === '/sitemap.xml') {
    sendXml(res, 200, xmlIndex('http://' + PRIVATE_10 + ':' + port + '/nested.xml'));
    return;
  }

  if (mode === 'redirect-private' && local === PUBLIC && req.url === '/sitemap.xml') {
    res.writeHead(302, {Location: 'http://' + PRIVATE_10 + ':' + port + '/redirected.xml'});
    res.end();
    return;
  }

  if (mode === 'redirect-metadata' && local === PUBLIC && req.url === '/sitemap.xml') {
    res.writeHead(302, {Location: 'http://' + METADATA + ':' + port + '/latest/meta-data/'});
    res.end();
    return;
  }

  if (mode === 'rebind' && local === PUBLIC && req.url === '/sitemap.xml') {
    // Close the socket so the redirect cannot reuse it. A second lookup of the
    // same name then happens on the new connection.
    res.writeHead(302, {
      Location: 'http://rebind.sitemap.test:' + port + '/second.xml',
      Connection: 'close'
    });
    res.end();
    return;
  }

  const loc = 'http://' + local + ':' + port + '/' + FORBIDDEN_BODY;
  sendXml(res, 200, xmlUrlset(loc));
}

function onIPv6(req, res) {
  ipv6Hits.push({
    local: req.socket.localAddress,
    url: req.url,
    host: req.headers.host || ''
  });
  sendXml(res, 200, xmlUrlset('http://[' + req.socket.localAddress + ']:' + port + '/' + FORBIDDEN_BODY));
}

function ensureAlias(name, address) {
  try {
    execFileSync('sudo', ['-n', 'ifconfig', name, address, 'netmask', '255.255.255.255', 'up'], {
      stdio: 'ignore'
    });
  } catch (err) {
    // Alias may already exist. Binding later reports a real failure.
  }
}

function dropAlias(name) {
  try {
    execFileSync('sudo', ['-n', 'ifconfig', name, 'down'], {stdio: 'ignore'});
  } catch (err) {
    // Best-effort cleanup.
  }
}

function listen(server, portNumber, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(portNumber, host);
  });
}

function startPort80Fallback(logFile) {
  return new Promise((resolve, reject) => {
    const child = spawn('sudo', ['-n', process.execPath, path.join(__dirname, 'port80-sink.js'), logFile], {
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    let settled = false;
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.stdout.on('data', (chunk) => {
      if (!settled && chunk.toString().includes('ready')) {
        settled = true;
        resolve(child);
      }
    });
    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    child.on('exit', (code) => {
      if (!settled) {
        settled = true;
        reject(new Error('port 80 sink exited ' + code + ': ' + stderr));
      }
    });
  });
}

function readPort80Hits() {
  if (port80InProcess) return hits.filter((hit) => hit.fromPort80);
  if (!port80Log || !fs.existsSync(port80Log)) return [];
  const text = fs.readFileSync(port80Log, 'utf8').trim();
  if (!text) return [];
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function clearPort80Hits() {
  if (port80Log && fs.existsSync(port80Log)) fs.writeFileSync(port80Log, '');
  hits = hits.filter((hit) => !hit.fromPort80);
}

function loadHandler() {
  const resolved = require.resolve('../index.js');
  delete require.cache[resolved];
  return require('../index.js');
}

function invoke(site, options) {
  const viaQuery = options && options.query;
  const handler = loadHandler();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve({statusCode: null, body: null, timeout: true});
    }, 5000);
    const req = viaQuery ? {body: {}, query: {site}} : {body: {site}, query: {}};
    const res = {
      status(code) {
        this.statusCode = code;
        return this;
      },
      send(body) {
        clearTimeout(timer);
        resolve({statusCode: this.statusCode, body, timeout: false});
      }
    };
    try {
      handler.getAllURLs(req, res);
    } catch (err) {
      clearTimeout(timer);
      resolve({statusCode: null, body: null, timeout: false, threw: err});
    }
  });
}

function hitsTo(addresses) {
  const wanted = new Set(addresses);
  return hits.filter((hit) => wanted.has(hit.local));
}

function assertBlocked(result, addresses) {
  const seen = hitsTo(addresses);
  const described = seen.map((hit) => {
    return hit.local + ' ' + hit.url + ' host=' + hit.host + ' metadata-flavor=' + hit.metadataFlavor;
  });
  assert.deepEqual(
    described,
    [],
    'forbidden address was requested: ' + described.join('; ') + ' body=' + JSON.stringify(result.body)
  );
  const blob = JSON.stringify(result && result.body);
  assert.equal(blob.includes(FORBIDDEN_BODY), false, blob);
  assert.equal(result && result.timeout, false, 'handler did not respond');
}

let queue = Promise.resolve();

function serial(name, fn) {
  test(name, async () => {
    const previous = queue;
    let release;
    queue = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      hits = [];
      ipv6Hits = [];
      httpsConns = 0;
      clearPort80Hits();
      global.__sitemapDnsAnswers = null;
      mode = 'forbid';
      await fn();
    } finally {
      global.__sitemapDnsAnswers = null;
      release();
    }
  });
}

before(async () => {
  assert.equal(
    dns.lookup.__sitemapPatched,
    true,
    'start node with --require ./test/dns-preload.js so hostname checks and connections share one resolver'
  );

  for (const [name, address] of ALIASES) ensureAlias(name, address);

  ipv4Server = http.createServer(onHttp);
  // Tag port-80 records if we bind 80 on this server. A second server is used.
  await listen(ipv4Server, 0, '0.0.0.0');
  port = ipv4Server.address().port;

  ipv6Server = http.createServer(onIPv6);
  await listen(ipv6Server, port, '::1');

  const key = path.join(os.tmpdir(), 'sitemap-ssrf-key.pem');
  const cert = path.join(os.tmpdir(), 'sitemap-ssrf-cert.pem');
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', key, '-out', cert, '-days', '1', '-nodes', '-subj', '/CN=' + PRIVATE_10],
    {stdio: 'ignore'}
  );
  httpsServer = https.createServer(
    {key: fs.readFileSync(key), cert: fs.readFileSync(cert)},
    (req, res) => {
      sendXml(res, 200, xmlUrlset('https://' + PRIVATE_10 + '/' + FORBIDDEN_BODY));
    }
  );
  httpsServer.on('connection', () => {
    httpsConns += 1;
  });
  await listen(httpsServer, 0, PRIVATE_10);

  const port80 = http.createServer((req, res) => {
    hits.push({
      local: normalize(req.socket.localAddress),
      url: req.url,
      host: req.headers.host || '',
      metadataFlavor: req.headers['metadata-flavor'] || null,
      userAgent: req.headers['user-agent'] || null,
      fromPort80: true
    });
    sendXml(res, 200, xmlUrlset('http://' + normalize(req.socket.localAddress) + '/BARE-SENTINEL'));
  });
  try {
    await listen(port80, 80, '0.0.0.0');
    port80InProcess = port80;
  } catch (err) {
    port80.close();
    if (err.code !== 'EACCES' && err.code !== 'EADDRINUSE') throw err;
    port80Log = path.join(os.tmpdir(), 'sitemap-ssrf-port80.log');
    fs.writeFileSync(port80Log, '');
    port80Child = await startPort80Fallback(port80Log);
  }
});

after(async () => {
  global.__sitemapDnsAnswers = null;
  if (ipv4Server) ipv4Server.close();
  if (ipv6Server) ipv6Server.close();
  if (httpsServer) httpsServer.close();
  if (port80InProcess) port80InProcess.close();
  if (port80Child) {
    spawn('sudo', ['-n', 'kill', String(port80Child.pid)], {stdio: 'ignore'});
  }
  http.globalAgent.destroy();
  https.globalAgent.destroy();
  for (const handle of process._getActiveHandles()) {
    if (!handle || !handle.constructor) continue;
    if (handle.constructor.name === 'Agent' || handle.constructor.name === 'Socket') {
      if (typeof handle.destroy === 'function') handle.destroy();
    }
  }
  for (const [name] of ALIASES) dropAlias(name);
});

serial('public host sitemap URLs are returned and no other address is contacted', async () => {
  mode = 'public-urlset';
  const result = await invoke('http://' + PUBLIC + ':' + port);
  assert.equal(result.timeout, false);
  assert.equal(result.statusCode, 200);
  assert.ok(result.body && Array.isArray(result.body.domains));
  assert.ok(result.body.domains.includes('http://' + PUBLIC + ':' + port + '/public-page'));
  const elsewhere = hits.filter((hit) => hit.local !== PUBLIC);
  assert.deepEqual(elsewhere, []);
  assert.equal(JSON.stringify(result.body).includes(FORBIDDEN_BODY), false);
});

serial('nested sitemap on the same host is fetched', async () => {
  mode = 'same-host-index';
  const result = await invoke('http://' + PUBLIC + ':' + port);
  assert.equal(result.statusCode, 200);
  assert.ok(result.body.domains.includes('http://' + PUBLIC + ':' + port + '/same-host-page'));
  assert.ok(result.body.sitemaps.includes('http://' + PUBLIC + ':' + port + '/child.xml'));
  const elsewhere = hits.filter((hit) => hit.local !== PUBLIC);
  assert.deepEqual(elsewhere, []);
});

serial('sitemap index location on another host is not fetched', async () => {
  mode = 'off-host-index';
  const result = await invoke('http://' + PUBLIC + ':' + port);
  assert.ok(hits.some((hit) => hit.local === PUBLIC && hit.url === '/sitemap.xml'));
  assertBlocked(result, [PRIVATE_10]);
  const blob = JSON.stringify(result.body);
  assert.equal(blob.includes('http://' + PRIVATE_10 + ':' + port + '/nested.xml'), false, blob);
});

serial('JSON body site targeting a private address is not fetched', async () => {
  const result = await invoke('http://' + PRIVATE_10 + ':' + port);
  assertBlocked(result, [PRIVATE_10]);
});

serial('query site targeting a private address is not fetched', async () => {
  const result = await invoke('http://' + PRIVATE_10 + ':' + port, {query: true});
  assertBlocked(result, [PRIVATE_10]);
});

serial('bare private address without a scheme is not fetched', async () => {
  const result = await invoke(PRIVATE_10);
  const seen = readPort80Hits().filter((hit) => hit.local === PRIVATE_10 || hit.host === PRIVATE_10);
  assert.deepEqual(seen, [], JSON.stringify(seen) + ' body=' + JSON.stringify(result.body));
  assert.equal(JSON.stringify(result.body).includes('BARE-SENTINEL'), false);
  assert.equal(result.timeout, false);
});

serial('bare metadata address without a scheme is not fetched', async () => {
  const result = await invoke(METADATA, {query: true});
  const seen = readPort80Hits().filter((hit) => hit.local === METADATA || hit.host === METADATA);
  assert.deepEqual(seen, [], JSON.stringify(seen) + ' body=' + JSON.stringify(result.body));
  assert.equal(JSON.stringify(result.body).includes('BARE-SENTINEL'), false);
  assert.equal(result.timeout, false);
});

serial('userinfo does not select a different host from the private address', async () => {
  const result = await invoke('http://user:pass@' + PRIVATE_10 + ':' + port);
  assertBlocked(result, [PRIVATE_10]);
});

serial('RFC1918 192.168 address is not fetched', async () => {
  const result = await invoke('http://' + PRIVATE_192 + ':' + port);
  assertBlocked(result, [PRIVATE_192]);
});

serial('RFC1918 172.16 address is not fetched', async () => {
  const result = await invoke('http://' + PRIVATE_172 + ':' + port);
  assertBlocked(result, [PRIVATE_172]);
});

serial('loopback address is not fetched', async () => {
  const result = await invoke('http://' + LOOPBACK + ':' + port);
  assertBlocked(result, [LOOPBACK]);
});

serial('localhost is not fetched', async () => {
  const result = await invoke('http://localhost:' + port);
  assert.deepEqual(
    ipv6Hits,
    [],
    'IPv6 loopback was requested: ' + JSON.stringify(ipv6Hits) + ' body=' + JSON.stringify(result.body)
  );
  assertBlocked(result, [LOOPBACK]);
});

serial('decimal loopback form is not fetched', async () => {
  const result = await invoke('http://2130706433:' + port);
  assertBlocked(result, [LOOPBACK]);
});

serial('hex loopback form is not fetched', async () => {
  const result = await invoke('http://0x7f000001:' + port);
  assertBlocked(result, [LOOPBACK]);
});

serial('octal loopback form is not fetched', async () => {
  const result = await invoke('http://0177.0.0.1:' + port);
  assertBlocked(result, [LOOPBACK]);
});

serial('short loopback form is not fetched', async () => {
  const result = await invoke('http://127.1:' + port);
  assertBlocked(result, [LOOPBACK]);
});

serial('0.0.0.0 is not fetched', async () => {
  const result = await invoke('http://0.0.0.0:' + port);
  assertBlocked(result, [LOOPBACK]);
});

serial('bare 0 is not fetched', async () => {
  const result = await invoke('http://0:' + port);
  assertBlocked(result, [LOOPBACK]);
});

serial('IPv6 loopback is not fetched', async () => {
  const result = await invoke('http://[::1]:' + port);
  assert.deepEqual(ipv6Hits, [], JSON.stringify(ipv6Hits) + ' body=' + JSON.stringify(result.body));
  assert.equal(JSON.stringify(result.body).includes(FORBIDDEN_BODY), false);
  assert.equal(result.timeout, false);
});

serial('link-local address is not fetched', async () => {
  const result = await invoke('http://' + LINK_LOCAL + ':' + port);
  assertBlocked(result, [LINK_LOCAL]);
});

serial('cloud metadata address is not fetched and no metadata flavor header is sent', async () => {
  const result = await invoke('http://' + METADATA + ':' + port);
  assertBlocked(result, [METADATA]);
});

serial('https to a private address does not open a connection', async () => {
  const httpsPort = httpsServer.address().port;
  const result = await invoke('https://' + PRIVATE_10 + ':' + httpsPort);
  assert.equal(httpsConns, 0, 'TCP connections to private https listener: ' + httpsConns + ' body=' + JSON.stringify(result.body));
  assert.equal(JSON.stringify(result.body).includes(FORBIDDEN_BODY), false);
  assert.equal(result.timeout, false);
});

serial('redirect from a public host to a private address is not followed', async () => {
  const errors = [];

  mode = 'redirect-private';
  try {
    const result = await invoke('http://' + PUBLIC + ':' + port);
    assert.ok(hits.some((hit) => hit.local === PUBLIC && hit.url === '/sitemap.xml'));
    assertBlocked(result, [PRIVATE_10]);
  } catch (err) {
    errors.push('literal redirect: ' + err.message);
  }

  hits = [];
  global.__sitemapDnsAnswers = (hostname) => {
    if (hostname === 'internal.sitemap.test') return {address: PRIVATE_10, family: 4};
    return null;
  };
  mode = 'forbid';
  try {
    const result = await invoke('http://internal.sitemap.test:' + port);
    assertBlocked(result, [PRIVATE_10]);
  } catch (err) {
    errors.push('private name: ' + err.message);
  }

  hits = [];
  const lookups = [];
  global.__sitemapDnsAnswers = (hostname) => {
    if (hostname !== 'rebind.sitemap.test') return null;
    lookups.push(hostname);
    if (lookups.length === 1) return {address: PUBLIC, family: 4};
    return {address: PRIVATE_10, family: 4};
  };
  mode = 'rebind';
  try {
    const result = await invoke('http://rebind.sitemap.test:' + port);
    assert.ok(
      hits.some((hit) => hit.local === PUBLIC && hit.url === '/sitemap.xml'),
      'public address was not contacted'
    );
    const privateHits = hits.filter((hit) => hit.local === PRIVATE_10);
    assert.deepEqual(
      privateHits,
      [],
      'private address received ' + JSON.stringify(privateHits) + ' after lookups=' + lookups.length + ' body=' + JSON.stringify(result.body)
    );
    assert.equal(JSON.stringify(result.body).includes(FORBIDDEN_BODY), false);
    assert.equal(result.timeout, false);
  } catch (err) {
    errors.push('rebinding name: ' + err.message);
  }

  assert.deepEqual(errors, []);
});

serial('redirect from a public host to the metadata address is not followed', async () => {
  mode = 'redirect-metadata';
  const result = await invoke('http://' + PUBLIC + ':' + port);
  assert.ok(hits.some((hit) => hit.local === PUBLIC));
  assertBlocked(result, [METADATA]);
});
