const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');
const zlib = require('zlib');
const sax = require('sax');

const MAX_CONCURRENT = 4;
const MAX_BODY_BYTES = 50 * 1024 * 1024;
const TIMEOUT_MS = 60000;
const USER_AGENT = process.env.USER_AGENT || 'node-sitemap-stream-parser';

// Anything that is not a globally routable unicast address. IPv6 outside
// 2000::/3 (loopback, mapped IPv4, NAT64, ULA, link-local, multicast) is
// rejected as a whole. The lists are kept apart because a BlockList also
// matches IPv4 addresses against its IPv6 rules.
const blockedV4 = new net.BlockList();
[
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
].forEach(([address, prefix]) => blockedV4.addSubnet(address, prefix, 'ipv4'));
const blockedV6 = new net.BlockList();
[
  ['::', 3], ['4000::', 2], ['8000::', 1], ['2001::', 23], ['2001:db8::', 32],
  ['2002::', 16], ['3fff::', 20]
].forEach(([address, prefix]) => blockedV6.addSubnet(address, prefix, 'ipv6'));

exports.getAllURLs = function(req, res){
  const body = req.body || {};
  const query = req.query || {};
  const site = body.site || query.site;
  if(!site){
    return res.status( 420 ).send( 'Missing required \'site\' parameter.' );
  }

  const root = parseUrl(String(site));
  if(!root){
    return res.status( 400 ).send( 'Invalid \'site\' parameter.' );
  }

  const fetcher = new GuardedFetcher();
  const rootSitemap = root.protocol + '//' + root.host + '/sitemap.xml';

  fetcher.resolve(root.hostname, function(err){
    if(err){
      return res.status( 400 ).send( 'The \'site\' parameter must be a public host.' );
    }
    crawl(fetcher, rootSitemap, root.hostname, function(sitemaps, domains){
      res.status(200).send({
        sitemaps: sitemaps,
        domains: domains
      });
    });
  });
}

function parseUrl(site){
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(site) ? site : 'http://' + site;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch (err) {
    return null;
  }
  if(!isAllowedUrl(parsed)){
    return null;
  }
  return parsed;
}

function isAllowedUrl(parsed){
  return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname !== '';
}

function bareHostname(hostname){
  return hostname.replace(/^\[|\]$/g, '').toLowerCase();
}

function isPublicAddress(address, family){
  if(net.isIP(address) !== family){
    return false;
  }
  return family === 6 ? !blockedV6.check(address, 'ipv6') : !blockedV4.check(address, 'ipv4');
}

// Resolves each hostname once and keeps the vetted address. Every connection
// to that hostname goes to the stored address, so a later DNS answer cannot
// move it to a different host.
function GuardedFetcher(){
  this.pinned = new Map();
}

GuardedFetcher.prototype.resolve = function(hostname, cb){
  const host = bareHostname(hostname);
  const known = this.pinned.get(host);
  if(known){
    return process.nextTick(cb, known.error, known.address);
  }

  const pinned = this.pinned;
  const settle = function(error, address){
    pinned.set(host, {error: error, address: address});
    cb(error, address);
  };

  const literal = net.isIP(host);
  if(literal){
    return process.nextTick(function(){
      if(!isPublicAddress(host, literal)){
        return settle(new Error('Refusing non-public address ' + host));
      }
      settle(null, {address: host, family: literal});
    });
  }

  dns.lookup(host, {all: true, verbatim: true}, function(err, addresses){
    if(err){
      return settle(err);
    }
    if(!addresses || addresses.length === 0){
      return settle(new Error('No addresses for ' + host));
    }
    const bad = addresses.find((entry) => !isPublicAddress(entry.address, entry.family));
    if(bad){
      return settle(new Error('Refusing non-public address for ' + host));
    }
    settle(null, {address: addresses[0].address, family: addresses[0].family});
  });
};

GuardedFetcher.prototype.get = function(target, cb){
  let parsed;
  try {
    parsed = new URL(target);
  } catch (err) {
    return process.nextTick(cb, err);
  }
  if(!isAllowedUrl(parsed)){
    return process.nextTick(cb, new Error('Unsupported URL ' + target));
  }

  this.resolve(parsed.hostname, function(err, pinned){
    if(err){
      return cb(err);
    }
    const secure = parsed.protocol === 'https:';
    const hostname = bareHostname(parsed.hostname);
    const options = {
      host: pinned.address,
      family: pinned.family,
      port: parsed.port || (secure ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: 'GET',
      agent: false,
      headers: {
        'host': parsed.host,
        'user-agent': USER_AGENT,
        'accept-encoding': 'gzip, deflate'
      }
    };
    if(secure){
      options.servername = net.isIP(hostname) ? '' : hostname;
    }

    // Redirects are not followed: each fetched URL has to pass the same
    // host checks as a sitemap location before it is requested.
    const request = (secure ? https : http).request(options, function(response){
      const status = response.statusCode;
      if(status !== 200){
        response.resume();
        return cb(new Error('Unexpected status ' + status + ' for ' + target));
      }
      cb(null, decode(response, parsed), parsed.href);
    });
    request.setTimeout(TIMEOUT_MS, function(){
      request.destroy(new Error('Timed out fetching ' + target));
    });
    request.on('error', cb);
    request.end();
  });
};

function decode(response, parsed){
  const encoding = (response.headers['content-encoding'] || '').toLowerCase();
  let inflater = null;
  if(encoding === 'gzip' || encoding === 'x-gzip' || /\.gz$/i.test(parsed.pathname)){
    inflater = zlib.createGunzip();
  }else if(encoding === 'deflate'){
    inflater = zlib.createInflate();
  }
  if(!inflater){
    return response;
  }
  response.on('error', (err) => inflater.destroy(err));
  inflater.on('close', () => response.destroy());
  return response.pipe(inflater);
}

function crawl(fetcher, rootSitemap, rootHostname, done){
  const rootHost = bareHostname(rootHostname);
  const visited = [];
  const seen = new Set();
  const domains = [];
  const queue = [];
  let active = 0;
  let finished = false;

  const addURL = function(url){
    if( ! domains.includes(url) ){
      domains.push(url);
    }
  };

  const enqueue = function(location){
    let parsed;
    try {
      parsed = new URL(location);
    } catch (err) {
      return;
    }
    if(!isAllowedUrl(parsed) || bareHostname(parsed.hostname) !== rootHost){
      return;
    }
    if(seen.has(parsed.href)){
      return;
    }
    seen.add(parsed.href);
    visited.push(parsed.href);
    queue.push(parsed.href);
  };

  const pump = function(){
    while(active < MAX_CONCURRENT && queue.length){
      active++;
      parseSitemap(fetcher, queue.shift(), addURL, enqueue, function(err){
        if(err){
          console.error(err.message);
        }
        active--;
        pump();
      });
    }
    if(active === 0 && queue.length === 0 && !finished){
      finished = true;
      done(visited, domains);
    }
  };

  enqueue(rootSitemap);
  pump();
}

function parseSitemap(fetcher, sitemapUrl, onUrl, onSitemap, done){
  let called = false;
  const finish = function(err){
    if(!called){
      called = true;
      done(err);
    }
  };

  fetcher.get(sitemapUrl, function(err, stream, base){
    if(err){
      return finish(err);
    }

    let isURLSet = false;
    let isSitemapIndex = false;
    let inLoc = false;
    let received = 0;

    const parser = sax.createStream(false, {trim: true, normalize: true, lowercase: true});
    const onText = function(text){
      if(!inLoc || !text){
        return;
      }
      let location;
      try {
        location = new URL(text, base).href;
      } catch (e) {
        return;
      }
      if(isURLSet){
        onUrl(location);
      }else if(isSitemapIndex){
        onSitemap(location);
      }
    };
    parser.on('opentag', function(node){
      inLoc = node.name === 'loc';
      if(node.name === 'urlset') isURLSet = true;
      if(node.name === 'sitemapindex') isSitemapIndex = true;
    });
    parser.on('closetag', function(){
      inLoc = false;
    });
    parser.on('text', onText);
    parser.on('cdata', onText);
    parser.on('error', finish);
    parser.on('end', function(){
      finish(null);
    });

    stream.on('data', function(chunk){
      received += chunk.length;
      if(received > MAX_BODY_BYTES){
        stream.destroy(new Error('Sitemap too large: ' + sitemapUrl));
      }
    });
    stream.on('error', function(e){
      stream.destroy();
      finish(e);
    });
    stream.pipe(parser);
  });
}
