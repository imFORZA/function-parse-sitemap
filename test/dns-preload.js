'use strict';

// Installed with node --require before http/net capture dns.lookup.
// Tests assign global.__sitemapDnsAnswers(hostname) to answer a name.
// Returning null defers to the system resolver.

const dns = require('dns');

const originalLookup = dns.lookup.bind(dns);

function patchedLookup(hostname, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  options = options || {};

  const hook = global.__sitemapDnsAnswers;
  if (typeof hook === 'function') {
    const answer = hook(hostname, options);
    if (answer && answer.address) {
      const family = answer.family || 4;
      if (options.all) {
        process.nextTick(() => callback(null, [{address: answer.address, family}]));
        return;
      }
      process.nextTick(() => callback(null, answer.address, family));
      return;
    }
  }

  return originalLookup(hostname, options, callback);
}

patchedLookup.__sitemapPatched = true;
dns.lookup = patchedLookup;
