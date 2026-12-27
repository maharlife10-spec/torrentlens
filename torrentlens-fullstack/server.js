import express from 'express';
import cors from 'cors';
import multer from 'multer';
import WebTorrent from 'webtorrent';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { spawn, execSync } from 'child_process';
import { Readable } from 'stream';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT || 3000;
const DOWNLOAD_DIR = path.join(__dirname, 'downloads');
fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });

// Deteksi apakah aria2c (engine C++ cepat) terpasang di sistem
let HAS_ARIA2 = false;
try {
  execSync('aria2c --version', { stdio: 'ignore' });
  HAS_ARIA2 = true;
} catch {
  HAS_ARIA2 = false;
}

const app = express();
app.use(cors({ origin: '*', methods: ['GET', 'POST', 'DELETE', 'OPTIONS'] }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

process.on('unhandledRejection', err => console.error('[Unhandled Rejection]', err?.message || err));
process.on('uncaughtException', err => console.error('[Uncaught Exception]', err?.message || err));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

const wtClient = new WebTorrent();
wtClient.on('error', err => console.error('[WebTorrent Error]', err.message));

// sessionId -> { id, dir, torrentPath, meta, rawBuffer, engine, torrent, ariaProc, ariaProgress, targetIndexes, createdAt }
const sessions = new Map();

// ============================================================
// PURE JS BENCODE PARSER (instan < 5 ms)
// ============================================================
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
function bytesToStr(val) {
  if (val instanceof Uint8Array) return utf8Decoder.decode(val);
  if (typeof val === 'string') return val;
  return '';
}

function decodeBencode(bytes) {
  let pos = 0, infoStart = -1, infoEnd = -1;
  function parseValue(depth = 0) {
    if (pos >= bytes.length) throw new Error('Data bencode tidak lengkap.');
    const ch = bytes[pos];
    if (ch === 0x69) {
      pos++;
      const end = bytes.indexOf(0x65, pos);
      if (end === -1) throw new Error('Format integer bencode tidak valid.');
      const num = Number(utf8Decoder.decode(bytes.subarray(pos, end)));
      pos = end + 1;
      return num;
    }
    if (ch === 0x6c) {
      pos++;
      const arr = [];
      while (pos < bytes.length && bytes[pos] !== 0x65) arr.push(parseValue(depth + 1));
      pos++;
      return arr;
    }
    if (ch === 0x64) {
      pos++;
      const obj = {};
      while (pos < bytes.length && bytes[pos] !== 0x65) {
        const key = utf8Decoder.decode(parseBytes());
        if (depth === 0 && key === 'info') {
          infoStart = pos;
          obj[key] = parseValue(depth + 1);
          infoEnd = pos;
        } else {
          obj[key] = parseValue(depth + 1);
        }
      }
      pos++;
      return obj;
    }
    if (ch >= 0x30 && ch <= 0x39) return parseBytes();
    throw new Error(`Byte bencode tidak dikenal di offset ${pos}`);
  }
  function parseBytes() {
    const colon = bytes.indexOf(0x3a, pos);
    if (colon === -1) throw new Error('Format panjang string bencode tidak valid.');
    const len = parseInt(utf8Decoder.decode(bytes.subarray(pos, colon)), 10);
    const start = colon + 1;
    const end = start + len;
    if (end > bytes.length) throw new Error('Data bencode terpotong.');
    pos = end;
    return bytes.subarray(start, end);
  }
  const data = parseValue(0);
  const infoRaw = (infoStart >= 0 && infoEnd > infoStart) ? bytes.subarray(infoStart, infoEnd) : null;
  return { data, infoRaw };
}

function parseTorrentFileInstant(buffer, sessionId) {
  const bytes = new Uint8Array(buffer);
  const { data, infoRaw } = decodeBencode(bytes);
  if (!data || !data.info) throw new Error('Struktur .torrent tidak valid (bagian info tidak ditemukan).');
  const info = data.info;
  const infoHash = crypto.createHash('sha1').update(infoRaw).digest('hex');
  const name = bytesToStr(info['name.utf-8'] || info.name) || 'Torrent Tanpa Nama';
  const pieceLength = Number(info['piece length']) || 0;
  const pieceCount = info.pieces instanceof Uint8Array ? Math.floor(info.pieces.length / 20) : 0;
  const isMulti = Array.isArray(info.files);

  const files = [];
  if (isMulti) {
    info.files.forEach((f, index) => {
      const parts = (f['path.utf-8'] || f.path || []).map(bytesToStr);
      const fileName = parts[parts.length - 1] || `file_${index + 1}`;
      files.push({
        index,
        name: fileName,
        path: parts.join('/'),
        parts,
        length: Number(f.length) || 0,
        downloaded: 0,
        progress: 0,
        done: false,
      });
    });
  } else {
    files.push({
      index: 0,
      name,
      path: name,
      parts: [name],
      length: Number(info.length) || 0,
      downloaded: 0,
      progress: 0,
      done: false,
    });
  }

  const totalSize = files.reduce((s, f) => s + f.length, 0);
  const trackerSet = new Set();
  if (data.announce) trackerSet.add(bytesToStr(data.announce).trim());
  if (Array.isArray(data['announce-list'])) {
    data['announce-list'].forEach(t => Array.isArray(t) && t.forEach(u => trackerSet.add(bytesToStr(u).trim())));
  }
  const announce = Array.from(trackerSet).filter(Boolean);

  // Ekstrak WebSeed HTTPS/HTTP (BEP-19 url-list)
  const webSeeds = [];
  const rawUrlList = data['url-list'];
  if (rawUrlList instanceof Uint8Array || typeof rawUrlList === 'string') {
    const u = bytesToStr(rawUrlList).trim();
    if (/^https?:\/\//i.test(u)) webSeeds.push(u);
  } else if (Array.isArray(rawUrlList)) {
    rawUrlList.forEach(item => {
      const u = bytesToStr(item).trim();
      if (/^https?:\/\//i.test(u)) webSeeds.push(u);
    });
  }

  let magnet = `magnet:?xt=urn:btih:${infoHash}&dn=${encodeURIComponent(name)}`;
  announce.slice(0, 15).forEach(tr => { magnet += `&tr=${encodeURIComponent(tr)}`; });

  const recommendedEngine = webSeeds.length > 0 ? 'WebSeed HTTPS' : (HAS_ARIA2 ? 'aria2c (C++)' : 'WebTorrent');

  return {
    id: sessionId,
    name,
    infoHash,
    magnet,
    isMulti,
    totalSize,
    pieceLength,
    pieceCount,
    announce,
    webSeeds,
    engine: recommendedEngine,
    comment: bytesToStr(data.comment) || '',
    createdBy: bytesToStr(data['created by']) || '',
    fileCount: files.length,
    files,
  };
}

function getWebSeedUrl(meta, file) {
  if (!meta.webSeeds || !meta.webSeeds.length) return null;
  const base = meta.webSeeds[0];
  if (!meta.isMulti) return base;
  const normalized = base.endsWith('/') ? base : base + '/';
  const encodedPath = (file.parts || file.path.split('/')).map(encodeURIComponent).join('/');
  return normalized + encodeURIComponent(meta.name) + '/' + encodedPath;
}

function getDiskFilePath(session, file) {
  if (session.meta.isMulti) {
    return path.join(session.dir, session.meta.name, ...(file.parts || file.path.split('/')));
  }
  return path.join(session.dir, file.name);
}

// ============================================================
// ENGINE START HELPERS
// ============================================================
function startAria2Download(session) {
  if (session.ariaProc) {
    try { session.ariaProc.kill(); } catch {}
    session.ariaProc = null;
  }
  const selectList = Array.from(session.targetIndexes).map(i => i + 1).join(',');
  const args = [
    '--dir=' + session.dir,
    '--seed-time=0',
    '--max-overall-download-limit=0',
    '--max-download-limit=0',
    '--max-overall-upload-limit=256K',
    '--enable-dht=true',
    '--enable-dht6=true',
    '--enable-peer-exchange=true',
    '--bt-enable-lpd=true',
    '--bt-max-peers=200',
    '--bt-request-peer-speed-limit=100M',
    '--bt-tracker-connect-timeout=10',
    '--bt-tracker-timeout=10',
    '--max-connection-per-server=16',
    '--split=16',
    '--min-split-size=1M',
    '--disk-cache=64M',
    '--file-allocation=none',
    '--continue=true',
    '--summary-interval=1',
    '--console-log-level=warn',
  ];
  if (selectList) args.push(`--select-file=${selectList}`);
  args.push(session.torrentPath || session.meta.magnet);

  console.log(`[aria2c] Starting download for ${session.meta.name}`);
  const proc = spawn('aria2c', args);
  session.ariaProc = proc;
  session.engine = 'aria2c (C++)';
  session.ariaProgress = { progress: 0, speed: 0, peers: 0, downloaded: 0 };

  const parseLine = text => {
    const mPct = text.match(/\((\d+)%\)/);
    if (mPct) session.ariaProgress.progress = Math.min(1, Number(mPct[1]) / 100);
    const mPeers = text.match(/CN:(\d+)/);
    if (mPeers) session.ariaProgress.peers = Number(mPeers[1]);
    const mSpd = text.match(/DL:([\d.]+)([KMGT]?i?B)/i);
    if (mSpd) {
      const val = Number(mSpd[1]);
      const unit = mSpd[2].toUpperCase();
      const mult = unit.startsWith('G') ? 1e9 : unit.startsWith('M') ? 1e6 : unit.startsWith('K') ? 1e3 : 1;
      session.ariaProgress.speed = Math.round(val * mult);
    }
  };

  proc.stdout.on('data', d => parseLine(d.toString()));
  proc.stderr.on('data', d => parseLine(d.toString()));
  proc.on('close', code => {
    console.log(`[aria2c] Finished with code ${code}`);
    if (code === 0) {
      session.ariaProgress.progress = 1;
      session.ariaProgress.speed = 0;
    }
    session.ariaProc = null;
  });
}

function attachWebTorrentIfNeeded(session) {
  if (session.torrent) return session.torrent;
  session.engine = 'WebTorrent';
  const input = session.rawBuffer || session.meta.magnet;
  const existing = wtClient.get(session.meta.infoHash);
  const torrent = existing || wtClient.add(input, { path: session.dir, destroyStoreOnDestroy: false });
  session.torrent = torrent;
  torrent.on('error', err => console.error('[Torrent Error]', err.message));
  torrent.once('metadata', () => {
    if (torrent.pieces?.length > 0 && session.targetIndexes.size === 0) {
      torrent.deselect(0, torrent.pieces.length - 1, false);
    }
    session.targetIndexes.forEach(idx => {
      if (torrent.files[idx]) torrent.files[idx].select();
    });
  });
  return torrent;
}

// ============================================================
// API ROUTES
// ============================================================
app.get('/api/health', (req, res) => {
  res.json({ ok: true, port: PORT, aria2: HAS_ARIA2, sessions: sessions.size });
});

// 1. Parse .torrent instan (< 5 ms!) atau magnet
app.post('/api/torrent/parse', upload.single('torrent'), async (req, res) => {
  console.log('[POST /api/torrent/parse]', req.file ? req.file.originalname : 'magnet');
  try {
    const sessionId = crypto.randomBytes(6).toString('hex');
    const sessionDir = path.join(DOWNLOAD_DIR, sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });

    if (req.file?.buffer) {
      const meta = parseTorrentFileInstant(req.file.buffer, sessionId);
      const torrentPath = path.join(sessionDir, '__meta.torrent');
      fs.writeFileSync(torrentPath, req.file.buffer);
      sessions.set(sessionId, {
        id: sessionId,
        dir: sessionDir,
        torrentPath,
        meta,
        rawBuffer: req.file.buffer,
        engine: meta.engine,
        torrent: null,
        ariaProc: null,
        ariaProgress: { progress: 0, speed: 0, peers: 0, downloaded: 0 },
        targetIndexes: new Set(),
        createdAt: Date.now(),
      });
      return res.json(meta);
    }

    if (req.body?.magnet) {
      const magnet = String(req.body.magnet).trim();
      const torrent = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Waktu tunggu metadata magnet habis (pastikan ada peer aktif).')), 60000);
        const t = wtClient.add(magnet, { path: sessionDir, destroyStoreOnDestroy: false });
        t.once('metadata', () => { clearTimeout(timer); resolve(t); });
        t.once('error', err => { clearTimeout(timer); reject(err); });
      });
      if (torrent.pieces?.length > 0) torrent.deselect(0, torrent.pieces.length - 1, false);
      const files = torrent.files.map((f, index) => ({
        index, name: f.name, path: f.path, parts: f.path.split(/[\\/]/), length: f.length, downloaded: 0, progress: 0, done: false,
      }));
      const meta = {
        id: sessionId,
        name: torrent.name,
        infoHash: torrent.infoHash,
        magnet: torrent.magnetURI,
        isMulti: files.length > 1,
        totalSize: torrent.length,
        pieceLength: torrent.pieceLength,
        pieceCount: torrent.pieces ? torrent.pieces.length : 0,
        announce: torrent.announce || [],
        webSeeds: [],
        engine: HAS_ARIA2 ? 'aria2c (C++)' : 'WebTorrent',
        fileCount: files.length,
        files,
      };
      sessions.set(sessionId, {
        id: sessionId, dir: sessionDir, torrentPath: null, meta, rawBuffer: null,
        engine: meta.engine, torrent, ariaProc: null, ariaProgress: { progress: 0, speed: 0, peers: 0, downloaded: 0 },
        targetIndexes: new Set(), createdAt: Date.now(),
      });
      return res.json(meta);
    }

    return res.status(400).json({ error: 'Unggah file .torrent atau masukkan magnet link.' });
  } catch (err) {
    console.error('[Parse Error]', err.message);
    res.status(500).json({ error: `Gagal membaca torrent: ${err.message}` });
  }
});

// 2. Mulai download (prioritas: WebSeed HTTPS -> aria2c C++ -> WebTorrent)
app.post('/api/torrent/:id/download', (req, res) => {
  const session = sessions.get(req.params.id);
  if (!session) return res.status(404).json({ error: 'Sesi torrent tidak ditemukan.' });

  const { fileIndexes } = req.body || {};
  const list = Array.isArray(fileIndexes) && fileIndexes.length > 0
    ? fileIndexes.map(Number)
    : session.meta.files.map(f => f.index);
  list.forEach(idx => session.targetIndexes.add(idx));

  // WebSeed HTTPS tidak perlu spawn P2P
  if (session.meta.webSeeds && session.meta.webSeeds.length > 0) {
    session.engine = 'WebSeed HTTPS';
    return res.json({ ok: true, engine: session.engine, mode: 'webseed', targetIndexes: Array.from(session.targetIndexes) });
  }

  // aria2c native C++ (jangan restart jika file sudah selesai atau sedang berjalan!)
  if (HAS_ARIA2) {
    const allDone = list.every(idx => {
      const f = session.meta.files[idx];
      if (!f) return false;
      const dp = getDiskFilePath(session, f);
      try {
        return fs.existsSync(dp) && !fs.existsSync(dp + '.aria2') && fs.statSync(dp).size >= f.length && f.length > 0;
      } catch {
        return false;
      }
    });
    if (allDone) {
      return res.json({ ok: true, engine: 'aria2c (C++)', mode: 'aria2', alreadyDone: true, targetIndexes: Array.from(session.targetIndexes) });
    }
    if (!session.ariaProc) {
      startAria2Download(session);
    }
    return res.json({ ok: true, engine: 'aria2c (C++)', mode: 'aria2', targetIndexes: Array.from(session.targetIndexes) });
  }

  // Fallback WebTorrent
  const torrent = attachWebTorrentIfNeeded(session);
  if (torrent.files?.length > 0) {
    session.targetIndexes.forEach(idx => {
      if (torrent.files[idx]) torrent.files[idx].select();
    });
  }
  res.json({ ok: true, engine: 'WebTorrent', mode: 'webtorrent', targetIndexes: Array.from(session.targetIndexes) });
});

// 3. Cek progres real-time
app.get('/api/torrent/:id/status', (req, res) => {
  const session = sessions.get(req.params.id);
  if (!session) return res.status(404).json({ error: 'Sesi torrent tidak ditemukan.' });

  // Mode aria2c: cek ukuran file di disk + output aria2c
  if (session.engine === 'aria2c (C++)') {
    let totalDl = 0;
    const files = session.meta.files.map(f => {
      const diskPath = getDiskFilePath(session, f);
      let dl = 0;
      let existsDone = false;
      try {
        if (fs.existsSync(diskPath) && !fs.existsSync(diskPath + '.aria2')) {
          const st = fs.statSync(diskPath);
          dl = st.size;
          existsDone = st.size >= f.length && f.length > 0;
        }
      } catch {}
      totalDl += dl;
      const pct = f.length > 0 ? Math.min(1, dl / f.length) : (existsDone ? 1 : 0);
      return {
        ...f,
        downloaded: dl,
        progress: Number((existsDone ? 1 : pct).toFixed(4)),
        done: existsDone || session.ariaProgress.progress >= 1,
        selected: session.targetIndexes.has(f.index),
      };
    });
    const overall = Math.max(session.ariaProgress.progress, session.meta.totalSize > 0 ? totalDl / session.meta.totalSize : 0);
    return res.json({
      id: session.id,
      name: session.meta.name,
      engine: 'aria2c (C++)',
      progress: Number(Math.min(1, overall).toFixed(4)),
      downloaded: totalDl,
      totalSize: session.meta.totalSize,
      downloadSpeed: session.ariaProgress.speed || 0,
      numPeers: session.ariaProgress.peers || 0,
      done: overall >= 1,
      files,
    });
  }

  // Mode WebTorrent
  const t = session.torrent;
  if (!t || !t.files || t.files.length === 0) {
    return res.json({
      id: session.id,
      name: session.meta.name,
      engine: session.engine,
      progress: 0,
      downloaded: 0,
      totalSize: session.meta.totalSize,
      downloadSpeed: 0,
      numPeers: t ? (t.numPeers || 0) : 0,
      done: false,
      files: session.meta.files,
    });
  }

  const files = t.files.map((f, index) => ({
    index,
    name: f.name,
    path: f.path,
    length: f.length,
    downloaded: f.downloaded || 0,
    progress: Number((f.progress || 0).toFixed(4)),
    done: (f.progress || 0) >= 1 || f.done,
    selected: session.targetIndexes.has(index),
  }));

  res.json({
    id: session.id,
    name: t.name,
    engine: session.engine,
    progress: Number((t.progress || 0).toFixed(4)),
    downloaded: t.downloaded || 0,
    totalSize: t.length || 0,
    downloadSpeed: t.downloadSpeed || 0,
    numPeers: t.numPeers || 0,
    done: (t.progress || 0) >= 1,
    files,
  });
});

// 4. Download / Stream file ASLI di dalam torrent ke browser (JSON error jika belum siap, bukan HTML!)
app.get('/api/torrent/:id/file/:fileIndex', async (req, res) => {
  const session = sessions.get(req.params.id);
  if (!session) return res.status(404).json({ error: 'Sesi torrent tidak ditemukan.' });

  const idx = Number(req.params.fileIndex);
  const metaFile = session.meta.files[idx];
  if (!metaFile) return res.status(404).json({ error: 'File tidak ditemukan di dalam torrent.' });

  const safeName = metaFile.name.replace(/["\r\n]/g, '_');

  // Prioritas 1: Langsung proxy streaming dari WebSeed HTTPS (paling cepat!)
  const wsUrl = getWebSeedUrl(session.meta, metaFile);
  if (wsUrl) {
    try {
      const upstream = await fetch(wsUrl);
      if (!upstream.ok) return res.status(502).json({ error: `WebSeed gagal: HTTP ${upstream.status}` });
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(safeName)}`);
      res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream');
      const len = upstream.headers.get('content-length');
      if (len) res.setHeader('Content-Length', len);
      return Readable.fromWeb(upstream.body).pipe(res);
    } catch (err) {
      return res.status(502).json({ error: `Gagal mengunduh dari WebSeed: ${err.message}` });
    }
  }

  // Prioritas 2: File hasil unduhan aria2c di disk
  if (session.engine === 'aria2c (C++)') {
    const diskPath = getDiskFilePath(session, metaFile);
    if (!fs.existsSync(diskPath) || fs.existsSync(diskPath + '.aria2')) {
      return res.status(202).json({ error: 'File masih diunduh oleh aria2c. Tunggu sampai progres 100%.' });
    }
    return res.download(diskPath, metaFile.name);
  }

  // Prioritas 3: WebTorrent streaming
  session.targetIndexes.add(idx);
  const torrent = attachWebTorrentIfNeeded(session);
  const startStream = () => {
    const file = torrent.files[idx];
    if (!file) return res.status(404).json({ error: 'File tidak ditemukan.' });
    file.select();
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(safeName)}`);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', String(file.length));
    const stream = file.createReadStream();
    req.on('close', () => { try { stream.destroy(); } catch {} });
    stream.on('error', err => {
      if (!res.headersSent) res.status(500).json({ error: err.message });
    });
    stream.pipe(res);
  };

  if (torrent.files && torrent.files[idx]) startStream();
  else torrent.once('metadata', startStream);
});

// 5. Hapus sesi & bersihkan disk
app.delete('/api/torrent/:id', (req, res) => {
  const session = sessions.get(req.params.id);
  if (!session) return res.status(404).json({ error: 'Sesi tidak ditemukan.' });
  sessions.delete(req.params.id);
  if (session.ariaProc) { try { session.ariaProc.kill(); } catch {} }
  if (session.torrent) {
    session.torrent.destroy({ destroyStore: true }, () => {
      fs.rm(session.dir, { recursive: true, force: true }, () => {});
    });
  } else {
    fs.rm(session.dir, { recursive: true, force: true }, () => {});
  }
  res.json({ ok: true });
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n========================================`);
  console.log(` TorrentLens Full-Stack berjalan!`);
  console.log(` Engine cepat : ${HAS_ARIA2 ? 'aria2c (C++) AKTIF' : 'WebTorrent (pasang aria2c agar lebih cepat)'}`);
  console.log(` WebSeed HTTPS: Otomatis jika tersedia`);
  console.log(` Buka browser : http://127.0.0.1:${PORT}`);
  console.log(`========================================\n`);
});

server.on('error', err => console.error('[Server Error]', err.message));
