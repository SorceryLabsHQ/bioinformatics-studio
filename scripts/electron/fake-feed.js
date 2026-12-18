/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Fake update feed — answers POST /getLatestRelease with a release
 * newer than the running build and serves a dummy artifact for
 * download, so the desktop updater's check → download → "downloaded"
 * (Restart to update) path can be exercised without a real release.
 * The payload is synthesized in memory: installModeFor() only looks at
 * the file extension, so the bytes just need to sha512-match.
 *
 *   node scripts/electron/fake-feed.js        # serves on :9877
 *
 * Env: FAKE_UPDATE_PORT (9877), FAKE_UPDATE_VERSION (9.9.9).
 * Used by scripts/dev-electron.sh --update.
 */
'use strict';
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

/* Build a real archive Archive Utility accepts — `ditto -c -k` is the
 * same engine Finder's Compress uses (`zip -j` is the fallback, the
 * hand-rolled stored zip the last resort on minimal systems). */
function makeArtifact(zipName, innerName, innerText) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-feed-'));
  const src = path.join(dir, innerName);
  const out = path.join(dir, zipName);
  fs.writeFileSync(src, innerText);
  for (const [cmd, args] of [
    ['ditto', ['-c', '-k', src, out]],
    ['zip', ['-j', '-q', out, src]],
  ]) {
    const r = spawnSync(cmd, args);
    if (r.status === 0 && fs.existsSync(out)) return fs.readFileSync(out);
  }
  return storedZip(innerName, Buffer.from(innerText));
}

/* hand-rolled single-file .zip (stored, no compression) — fallback only */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

function storedZip(name, data) {
  const n = Buffer.from(name);
  const crc = crc32(data);
  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);            // version needed
  // flags(6)=0 method(8)=stored mtime(10)=0 mdate(12)=0
  lfh.writeUInt32LE(crc, 14);
  lfh.writeUInt32LE(data.length, 18);  // compressed size
  lfh.writeUInt32LE(data.length, 22);  // uncompressed size
  lfh.writeUInt16LE(n.length, 26);
  // extra len(28)=0
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);             // version made by
  cd.writeUInt16LE(20, 6);             // version needed
  // flags(8)=0 method(10)=stored mtime(12)=0 mdate(14)=0
  cd.writeUInt32LE(crc, 16);
  cd.writeUInt32LE(data.length, 20);
  cd.writeUInt32LE(data.length, 24);
  cd.writeUInt16LE(n.length, 28);
  // extra(30)/comment(32)/disk(34)/int-attr(36)=0, ext-attr(38)=0, lfh off(42)=0
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);            // entries on this disk
  eocd.writeUInt16LE(1, 10);           // entries total
  eocd.writeUInt32LE(cd.length + n.length, 12);
  eocd.writeUInt32LE(lfh.length + n.length + data.length, 16);
  return Buffer.concat([lfh, n, data, cd, n, eocd]);
}

const PORT = Number(process.env.FAKE_UPDATE_PORT || 9877);
const VERSION = process.env.FAKE_UPDATE_VERSION || '9.9.9';
const NAME = `Sorcery-Studio-${VERSION}-mac.zip`;
const BODY = makeArtifact(NAME, 'README.txt',
  `Sorcery Studio ${VERSION} — fake update payload for the dev feed.\n` +
  `A packaged build swaps the .app in place instead of opening this.\n`);
const SHA512 = crypto.createHash('sha512').update(BODY).digest('hex');

http.createServer((req, res) => {
  console.log(`[fake-feed] ${req.method} ${req.url}`);
  if (req.method === 'POST' && req.url === '/getLatestRelease') {
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result: { update: {
        version: VERSION,
        name: NAME,
        url: `http://127.0.0.1:${PORT}/download/${NAME}`,
        sha512: SHA512,
        size: BODY.length,
        notes: 'Fake update — exercises the restart-to-update flow.',
      } } }));
    });
    return;
  }
  if (req.method === 'GET' && req.url.startsWith('/download/')) {
    res.setHeader('content-type', 'application/zip');
    res.setHeader('content-length', BODY.length);
    res.end(BODY);
    return;
  }
  res.statusCode = 404;
  res.end('not found');
}).listen(PORT, () =>
  console.log(`[fake-feed] :${PORT}  v${VERSION}  sha512=${SHA512.slice(0, 16)}…`));
