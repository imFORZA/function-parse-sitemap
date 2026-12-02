'use strict';

// Listens on port 80 and records every request as a JSON line.
// Started with privileges when the test process cannot bind port 80.

const http = require('http');
const fs = require('fs');

const logFile = process.argv[2];
if (!logFile) {
  console.error('usage: port80-sink.js <log-file>');
  process.exit(1);
}

const server = http.createServer((req, res) => {
  const record = {
    local: req.socket.localAddress,
    url: req.url,
    host: req.headers.host || '',
    metadataFlavor: req.headers['metadata-flavor'] || null
  };
  fs.appendFileSync(logFile, JSON.stringify(record) + '\n');
  const loc = 'http://' + record.local + '/BARE-SENTINEL';
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/xml');
  res.end(
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<urlset><url><loc>' + loc + '</loc></url></urlset>'
  );
});

server.listen(80, '0.0.0.0', () => {
  process.stdout.write('ready\n');
});
