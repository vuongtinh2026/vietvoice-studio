/**
 * VoiceViet - Local Server with Cheap-TTS Backend & Rate-Limit Shield
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { CheapTts, CheapTtsApiError } from '@cheap-tts/node';
import { createLicenseManager } from './license_manager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const APP_DIR = process.env.VOXLY_APP_DIR || __dirname;
const DATA_DIR = process.env.VOXLY_DATA_DIR || __dirname;
const RUNTIME_DIR = process.env.VOXLY_RUNTIME_DIR || __dirname;
const LICENSE_SERVER_ONLY = process.env.VOXLY_LICENSE_SERVER_ONLY === '1';
const licenseMgr = createLicenseManager(APP_DIR, DATA_DIR);

const PORT = process.env.PORT || 3000;
const DEFAULT_KEY = process.env.CHEAP_TTS_KEY || 'sk_live_I_cohehhbgkJqZjJiB-JifshNNcIgSCumq07SIpMsIQ';

function resolvePythonBin() {
  const envPy = (process.env.VOXLY_PYTHON_BIN || '').trim();
  if (envPy && fs.existsSync(envPy)) return envPy;
  const isWin = process.platform === 'win32';
  const candidates = isWin
    ? [
        path.join(RUNTIME_DIR, 'runtime', 'python', 'python.exe'),
        path.join(RUNTIME_DIR, 'python_embed', 'python.exe'),
        path.join(APP_DIR, 'runtime', 'python', 'python.exe'),
        path.join(APP_DIR, 'python_embed', 'python.exe'),
        path.join(APP_DIR, 'venv', 'Scripts', 'python.exe')
      ]
    : [
        path.join(RUNTIME_DIR, 'runtime', 'python', 'bin', 'python3'),
        path.join(APP_DIR, 'runtime', 'python', 'bin', 'python3'),
        path.join(APP_DIR, 'venv', 'bin', 'python3')
      ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return isWin ? 'python' : 'python3';
}

function resolveFfmpegBin() {
  const envFf = (process.env.VOXLY_FFMPEG_BIN || '').trim();
  if (envFf && fs.existsSync(envFf)) return envFf;
  const isWin = process.platform === 'win32';
  const binName = isWin ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [
    path.join(RUNTIME_DIR, 'runtime', 'bin', binName),
    path.join(APP_DIR, 'runtime', 'bin', binName),
    path.join(APP_DIR, 'bin', binName),
    ...(isWin ? [] : ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg'])
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'ffmpeg';
}

function resolveFfprobeBin(ffmpegBin) {
  const envFp = (process.env.VOXLY_FFPROBE_BIN || '').trim();
  if (envFp && fs.existsSync(envFp)) return envFp;
  const isWin = process.platform === 'win32';
  const probeName = isWin ? 'ffprobe.exe' : 'ffprobe';
  if (ffmpegBin && path.isAbsolute(ffmpegBin)) {
    const sibling = path.join(path.dirname(ffmpegBin), probeName);
    if (fs.existsSync(sibling)) return sibling;
  }
  if (!isWin) {
    for (const p of ['/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe', '/usr/bin/ffprobe']) {
      if (fs.existsSync(p)) return p;
    }
  }
  return 'ffprobe';
}

const PYTHON_BIN = resolvePythonBin();
const FFMPEG_BIN = resolveFfmpegBin();
const FFPROBE_BIN = resolveFfprobeBin(FFMPEG_BIN);
const ENGINE_PRO_SCRIPT = path.join(APP_DIR, 'engine_pro.py');
const ENGINE_FREE_SCRIPT = path.join(APP_DIR, 'engine_free.py');
const DUB_SESSIONS_DIR = path.join(os.tmpdir(), 'voxly_dub_sessions');

let cachedTts = null;
let currentKey = DEFAULT_KEY;

function getTtsClient(key) {
  const activeKey = key || currentKey;
  if (!cachedTts || currentKey !== activeKey) {
    if (cachedTts) {
      cachedTts.destroy().catch(() => {});
    }
    cachedTts = new CheapTts({ secretKey: activeKey, telemetry: false });
    currentKey = activeKey;
  }
  return cachedTts;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Fetch voices catalog using Python SDK 0.3.0+ (includes all 24 new Pro Vietnamese voices)
 */
let cachedPythonVoices = null;

function buildPythonSpawnEnv() {
  const childEnv = {
    ...process.env,
    VOXLY_APP_DIR: APP_DIR,
    VOXLY_DATA_DIR: DATA_DIR,
    VOXLY_RUNTIME_DIR: RUNTIME_DIR,
    VOXLY_FFMPEG_BIN: FFMPEG_BIN,
    VOXLY_FFPROBE_BIN: FFPROBE_BIN,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1'
  };
  const runtimeBinDir = path.dirname(FFMPEG_BIN);
  if (FFMPEG_BIN && path.isAbsolute(FFMPEG_BIN) && fs.existsSync(runtimeBinDir)) {
    const sep = process.platform === 'win32' ? ';' : ':';
    childEnv.PATH = `${runtimeBinDir}${sep}${process.env.PATH || ''}`;
  }
  return childEnv;
}

function getVoicesWithPython(key) {
  return new Promise((resolve, reject) => {
    if (cachedPythonVoices && cachedPythonVoices.length > 0) {
      return resolve(cachedPythonVoices);
    }
    const py = spawn(PYTHON_BIN, [ENGINE_PRO_SCRIPT, 'voices', key || DEFAULT_KEY], {
      cwd: APP_DIR,
      env: buildPythonSpawnEnv()
    });
    let out = '';
    let err = '';
    py.stdout.on('data', d => { out += d; });
    py.stderr.on('data', d => { err += d; });
    py.on('error', (err) => {
      if (err.code === 'ENOENT') {
        return reject(new Error('Chưa tìm thấy môi trường Python trên máy để chạy giọng AI Pro. Vui lòng cài Python (hoặc chạy cai_dat_tu_dong.bat) hoặc chọn giọng Tiêu Chuẩn để sử dụng ngay.'));
      }
      reject(err);
    });
    py.on('close', code => {
      if (code !== 0) return reject(new Error(err || `Python voices exited with ${code}`));
      try {
        const data = JSON.parse(out);
        cachedPythonVoices = data.voices || [];
        resolve(cachedPythonVoices);
      } catch (e) {
        reject(e);
      }
    });
  });
}

/**
 * Synthesizes a chunk using the Python SDK 0.3.0+ engine (Pro voices support)
 */
function synthesizeWithPython(text, voice, rate = 1.0, key = DEFAULT_KEY) {
  return new Promise((resolve, reject) => {
    const py = spawn(PYTHON_BIN, [ENGINE_PRO_SCRIPT], {
      cwd: APP_DIR,
      env: buildPythonSpawnEnv()
    });
    const chunks = [];
    const errChunks = [];

    py.stdout.on('data', d => chunks.push(d));
    py.stderr.on('data', d => errChunks.push(d));
    py.on('error', (err) => {
      if (err.code === 'ENOENT') {
        return reject(new Error('Chưa tìm thấy môi trường Python trên máy để chạy giọng AI Pro. Vui lòng cài Python (hoặc chạy cai_dat_tu_dong.bat) hoặc chọn giọng Tiêu Chuẩn để sử dụng ngay.'));
      }
      reject(err);
    });

    py.on('close', code => {
      if (code !== 0) {
        const errMsg = Buffer.concat(errChunks).toString('utf-8');
        return reject(new Error(errMsg || `Python engine exited with code ${code}`));
      }
      const audio = Buffer.concat(chunks);
      // WAV duration: (pcm bytes) / (sample_rate * 2)
      const dataSize = Math.max(0, audio.length - 44);
      const sampleRate = audio.length >= 28 ? audio.readUInt32LE(24) : 48000;
      const seconds = dataSize / (sampleRate * 2);
      resolve({ audio, seconds, voice: { id: voice, name: voice } });
    });

    py.stdin.write(JSON.stringify({ text, voice, rate, key }));
    py.stdin.end();
  });
}

/**
 * Free Engine v3.0 (48kHz Studio Pro Warm Daemon + Piper Offline + Edge Neural + Google)
 */
const FREE_DAEMON_PORT = process.env.FREE_DAEMON_PORT || 3099;
let freeDaemonProc = null;
let cachedFreeVoices = null;

function startFreeDaemon() {
  if (LICENSE_SERVER_ONLY) return;
  if (freeDaemonProc) return;
  try {
    freeDaemonProc = spawn(PYTHON_BIN, [ENGINE_FREE_SCRIPT, 'daemon', String(FREE_DAEMON_PORT)], {
      cwd: APP_DIR,
      env: buildPythonSpawnEnv(),
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true
    });
    if (freeDaemonProc.stderr) {
      freeDaemonProc.stderr.on('data', chunk => {
        try { process.stderr.write(chunk); } catch {}
      });
    }
    freeDaemonProc.on('exit', (code) => {
      console.warn(`[Free Daemon] Exited with code ${code}. Auto-restarting in 2s...`);
      freeDaemonProc = null;
      setTimeout(startFreeDaemon, 2000);
    });
  } catch (err) {
    console.warn('[Free Daemon] Could not spawn daemon:', err.message);
  }
}

startFreeDaemon();

process.on('exit', () => {
  if (freeDaemonProc) {
    try { freeDaemonProc.kill(); } catch {}
  }
});
process.on('SIGTERM', () => {
  if (freeDaemonProc) {
    try { freeDaemonProc.kill(); } catch {}
  }
  process.exit(0);
});
process.on('SIGINT', () => {
  if (freeDaemonProc) {
    try { freeDaemonProc.kill(); } catch {}
  }
  process.exit(0);
});

function filterCustomerSafeVoices(list) {
  const arr = Array.isArray(list) ? list : [];
  if (licenseMgr.getClientConfig().isCustomerClient) {
    return arr.filter(v => !v.isPrivate && !String(v.id || '').startsWith('private-'));
  }
  return arr;
}

async function getVoicesFree() {
  if (cachedFreeVoices && cachedFreeVoices.length > 0) {
    return filterCustomerSafeVoices(cachedFreeVoices);
  }
  try {
    const res = await fetch(`http://127.0.0.1:${FREE_DAEMON_PORT}/voices`);
    if (res.ok) {
      const data = await res.json();
      if (data.voices && data.voices.length > 0) {
        cachedFreeVoices = data.voices;
        return filterCustomerSafeVoices(cachedFreeVoices);
      }
    }
  } catch {}

  return new Promise((resolve, reject) => {
    const py = spawn(PYTHON_BIN, [ENGINE_FREE_SCRIPT, 'voices'], { cwd: APP_DIR, env: buildPythonSpawnEnv() });
    let out = '';
    let err = '';
    py.stdout.on('data', d => { out += d; });
    py.stderr.on('data', d => { err += d; });
    py.on('error', reject);
    py.on('close', code => {
      if (code !== 0) return reject(new Error(err || `Free voices exited with ${code}`));
      try {
        const data = JSON.parse(out);
        cachedFreeVoices = data.voices || [];
        resolve(filterCustomerSafeVoices(cachedFreeVoices));
      } catch (e) {
        reject(e);
      }
    });
  });
}

async function synthesizeFree(text, voice, rate = 1.0, pause = 0.40, ownerToken = '') {
  // 1. Try ultra-fast warm daemon in RAM first
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (ownerToken) {
      headers['X-Owner-Token'] = ownerToken;
    }
    const res = await fetch(`http://127.0.0.1:${FREE_DAEMON_PORT}/synthesize`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text, voice, rate, pause, ownerToken: ownerToken || undefined })
    });
    if (res.ok) {
      const arrayBuf = await res.arrayBuffer();
      const audio = Buffer.from(arrayBuf);
      const dataSize = Math.max(0, audio.length - 44);
      const sampleRate = audio.length >= 28 ? audio.readUInt32LE(24) : 48000;
      const seconds = Math.max(0.2, dataSize / (sampleRate * 2));
      const found = (cachedFreeVoices || []).find(v => v.id === voice);
      const voiceName = found ? found.name : voice;
      return { audio, seconds, voice: { id: voice, name: voiceName } };
    } else {
      const errData = await res.json().catch(() => ({}));
      const e = new Error(errData.error || `Daemon HTTP ${res.status}`);
      e.status = res.status;
      e.code = errData.code || (res.status === 403 ? 'private_locked' : 'synthesis_failed');
      throw e;
    }
  } catch (daemonErr) {
    // Never bypass daemon token enforcement for private voices; only fallback to CLI if daemon is still booting for public voices
    if (
      voice.startsWith('private-') ||
      (!String(daemonErr.message || '').includes('fetch failed') && !String(daemonErr.cause?.code || '').includes('ECONNREFUSED'))
    ) {
      throw daemonErr;
    }
  }

  // 2. Fallback one-shot CLI (public voices only while daemon warms up)
  return new Promise((resolve, reject) => {
    const py = spawn(PYTHON_BIN, [ENGINE_FREE_SCRIPT], { cwd: APP_DIR, env: buildPythonSpawnEnv() });
    const chunks = [];
    const errChunks = [];
    py.stdout.on('data', d => chunks.push(d));
    py.stderr.on('data', d => errChunks.push(d));
    py.on('error', reject);
    py.on('close', code => {
      if (code !== 0) {
        const errMsg = Buffer.concat(errChunks).toString('utf-8').trim();
        return reject(new Error(errMsg || `Free engine exited with code ${code}`));
      }
      const audio = Buffer.concat(chunks);
      const dataSize = Math.max(0, audio.length - 44);
      const sampleRate = audio.length >= 28 ? audio.readUInt32LE(24) : 48000;
      const seconds = Math.max(0.2, dataSize / (sampleRate * 2));
      const found = (cachedFreeVoices || []).find(v => v.id === voice);
      const voiceName = found ? found.name : voice;
      resolve({ audio, seconds, voice: { id: voice, name: voiceName } });
    });
    py.stdin.write(JSON.stringify({ text, voice, rate, pause }));
    py.stdin.end();
  });
}

// Rate limit queue manager (Cheap-TTS allows ~3 requests per minute)
let lastRequestTime = 0;
const MIN_GAP_BETWEEN_REQUESTS_MS = 20000; // 20s gap between multi-chunk requests

const LEGACY_MONOLINGUAL_VI_VOICES = new Set([
  'free-vi-ngoc-ngan',
  'free-vi-tai-an',
  'free-vi-manh-dung',
  'free-vi-ban-mai',
  'free-vi-duy-oryx',
  'free-vi-minh-khang',
  'free-vi-google'
]);

/**
 * Chuẩn hóa văn bản theo ngôn ngữ & năng lực phát âm song ngữ của từng Engine:
 * - Giọng Quốc tế (free-intl-*): giữ nguyên 100% chữ bản ngữ.
 * - Giọng Việt Studio 48kHz (VieNeu v3 Turbo), Nhân bản độc quyền (private-*) & Edge Neural:
 *   CÓ SẴN bộ từ điển phát âm tiếng Anh chuẩn bản xứ (IPA) -> GIỮ NGUYÊN các từ tiếng Anh (Studio, YouTube, TikTok, AI, VIP, CapCut...)
 *   để đọc nối âm tự nhiên, tuyệt đối KHÔNG băm thành "X-tu-đi-ô" hay đánh vần từng chữ!
 * - Chỉ các giọng Piper Offline cổ điển mới dùng bảng phiên âm tiếng Việt.
 */
function normalizeTextForVoice(text, voice = '') {
  if (!text) return '';
  const isInternational = voice.startsWith('free-intl-') || (
    voice && !voice.startsWith('vi-') && !voice.startsWith('free-vi-') && !voice.startsWith('private-')
  );
  if (isInternational) {
    return text
      .normalize('NFC')
      .replace(/[\u00a0\u200b\u200e\u200f\ufeff]/g, ' ')
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+/g, ' ')
      .trim();
  }
  const useLegacyPhonetics = LEGACY_MONOLINGUAL_VI_VOICES.has(voice) || voice.startsWith('vi-');
  return normalizeVietnameseText(text, useLegacyPhonetics);
}

function normalizeVietnameseText(text, useLegacyPhonetics = false) {
  if (!text) return '';
  let clean = text
    .normalize('NFC')
    .replace(/[\u00a0\u200b\u200e\u200f\ufeff]/g, ' ')
    .replace(/\r\n/g, '\n');

  if (useLegacyPhonetics) {
    // Chỉ phiên âm sang âm tiết Việt cho các model đơn ngữ cũ (Piper / Cheap-TTS cổ điển)
    clean = clean
      .replace(/\bAI\b/g, 'Ây Ai')
      .replace(/\bVoiceViet\b/gi, 'Voi Việt')
      .replace(/\bStudio\b/gi, 'Xờ tiu đi ô')
      .replace(/\baudio\b/gi, 'ao đi ô')
      .replace(/\bvideo\b/gi, 'vi đê ô')
      .replace(/\byoutube\b/gi, 'Du túp')
      .replace(/\btiktok\b/gi, 'Tíc tóc')
      .replace(/\bwebsite\b/gi, 'uép sai')
      .replace(/\bpodcast\b/gi, 'pót cát');
  }

  // Chuyển từ IN HOA tiếng Việt (có dấu tiếng Việt hoặc từ tiêu đề CHƯƠNG/PHẦN/QUYỂN/HỒI/TẬP) thành chữ thường viết hoa đầu từ
  // để tránh đánh vần T-I-Ê-U, NHƯNG giữ nguyên 100% từ viết tắt tiếng Anh (AI, VIP, MP3, WAV, PRO, USB, CEO, QR, USD...)!
  clean = clean.replace(/(?:(?<=[\s,.:;!?"'\(\)\[\]«»“”‘’—\-\n…\/~]|^))(\p{Lu}{2,})(?=(?:[\s,.:;!?"'\(\)\[\]«»“”‘’—\-\n…\/~]|$))/gu, (match) => {
    const hasViDiacritic = /[ÀÁÂÃÈÉÊÌÍÒÓÔÕÙÚĂĐĨŨƠƯẠẢẤẦẨẪẬẮẰẲẴẶẸẺẼẾỀỂỄỆỈỊỌỎỐỒỔỖỘỚỜỞỠỢỤỦỨỪỬỮỰỲỴỶỸ]/u.test(match);
    const isViHeading = /^(CHUONG|PHAN|QUYEN|HOI|TAP|MUC|TRUYEN)$/u.test(match);
    if (useLegacyPhonetics || hasViDiacritic || isViHeading) {
      return match.charAt(0) + match.slice(1).toLowerCase();
    }
    return match;
  });

  // Tách biệt tiêu đề chương để AI ngắt nghỉ đúng chỗ
  clean = clean.replace(/(Chương\s+\d+[^:\n]*):(?!\s)/gi, '$1: ');

  // Chuẩn hóa khoảng trắng thừa
  clean = clean.replace(/[ \t]+/g, ' ');

  return clean.trim();
}

/**
 * Splits text into large safe chunks (up to 4,800 characters)
 * Cheap-TTS supports up to 5,000 characters per single call in ~6-7 seconds!
 * - Up to 1,000 words (~4,800 chars) = EXACTLY 1 call (ZERO sleep delay, 5-7s total!)
 * - 2,000 words = 2 calls
 */
function splitTextIntoSafeChunks(text, maxChars = 4800) {
  if (!text) return [];
  if (text.length <= maxChars) return [text.trim()];

  const paragraphs = text.split(/\n+/);
  const chunks = [];
  let currentChunk = '';

  for (const p of paragraphs) {
    const trimmedP = p.trim();
    if (!trimmedP) continue;

    const sentences = trimmedP.match(/[^.!?;\n]+[.!?;\n]+|[^.!?;\n]+$/g) || [trimmedP];

    for (const s of sentences) {
      const sentence = s.trim();
      if (!sentence) continue;

      if ((currentChunk + ' ' + sentence).trim().length <= maxChars) {
        currentChunk = (currentChunk + ' ' + sentence).trim();
      } else {
        if (currentChunk) chunks.push(currentChunk);

        if (sentence.length > maxChars) {
          const subSentences = sentence.match(/.{1,4500}(\s|$)/g) || [sentence];
          for (const sub of subSentences) {
            if (sub.trim()) chunks.push(sub.trim());
          }
          currentChunk = '';
        } else {
          currentChunk = sentence;
        }
      }
    }
  }

  if (currentChunk) chunks.push(currentChunk);
  return chunks.length > 0 ? chunks : [text];
}

/**
 * Merges multiple WAV buffers into one unified WAV buffer.
 */
function mergeWavBuffers(wavBuffers, silenceSec = 0.25, sampleRate = 22050) {
  if (wavBuffers.length === 0) return Buffer.alloc(0);
  if (wavBuffers.length === 1) return wavBuffers[0];

  const detectedSampleRate = wavBuffers[0].length >= 28 ? wavBuffers[0].readUInt32LE(24) : sampleRate;
  const silenceSamples = Math.round(silenceSec * detectedSampleRate);
  const silenceBytes = Buffer.alloc(silenceSamples * 2);

  const pcmList = [];
  let totalDataLength = 0;

  for (let i = 0; i < wavBuffers.length; i++) {
    const wav = wavBuffers[i];
    const pcm = wav.subarray(44);
    pcmList.push(pcm);
    totalDataLength += pcm.length;

    if (i < wavBuffers.length - 1 && silenceSec > 0) {
      pcmList.push(silenceBytes);
      totalDataLength += silenceBytes.length;
    }
  }

  const header = Buffer.from(wavBuffers[0].subarray(0, 44));
  header.writeUInt32LE(totalDataLength + 36, 4);
  header.writeUInt32LE(totalDataLength, 40);

  return Buffer.concat([header, ...pcmList]);
}

/**
 * Synthesizes a chunk with rate limit protection
 */
async function synthesizeWithRateLimit(tts, options) {
  const maxRetries = 3;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await tts.synthesize(options);
    } catch (err) {
      const errStr = (err.message || '').toLowerCase();
      const isRateLimit = err.code === 'rate_limited' || err.status === 429 || errStr.includes('too many requests') || errStr.includes('rate_limited');
      if (isRateLimit) {
        console.warn(`[Cheap-TTS] Rate limited (attempt ${attempt}/${maxRetries}). Waiting 20s for cooldown...`);
        if (attempt < maxRetries) {
          await sleep(20000);
          continue;
        }
      }
      throw err;
    }
  }
}

// MIME types dictionary for static files
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function readJsonBody(req, maxBytes = 48 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Dữ liệu tải lên vượt quá giới hạn cho phép (48MB).'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf-8');
        resolve(JSON.parse(raw || '{}'));
      } catch (e) {
        reject(new Error('Định dạng dữ liệu JSON không hợp lệ.'));
      }
    });
    req.on('error', reject);
  });
}

async function verifyOwnerAuthorized(ownerToken) {
  if (!ownerToken) return false;
  try {
    const r = await fetch(`http://127.0.0.1:${FREE_DAEMON_PORT}/private/status`, {
      headers: { 'X-Owner-Token': ownerToken }
    });
    if (!r.ok) return false;
    const d = await r.json().catch(() => ({}));
    return Boolean(d && d.unlocked);
  } catch {
    return false;
  }
}

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return req.socket?.remoteAddress || '127.0.0.1';
}

/**
 * Fast ffprobe duration probe (ms) so dubbing minute quota can be enforced BEFORE running Whisper!
 */
function probeMediaDurationSec(filePath) {
  return new Promise(resolve => {
    if (!filePath || !fs.existsSync(filePath)) return resolve(0);
    execFile(
      FFPROBE_BIN,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
      { timeout: 8000 },
      (err, stdout) => {
        if (err) return resolve(0);
        const val = parseFloat(String(stdout || '').trim());
        resolve(Number.isFinite(val) && val > 0 ? val : 0);
      }
    );
  });
}

/**
 * Enforces License Key + Hardware ID (HWID) + Server-Side Character & Dubbing Minute Quota + Voice Clone Gate!
 * - In Customer Client Mode (`client_config.json -> isCustomerClient: true`), verifies remotely against Owner's Master Server!
 * - On Master Server, verifies & deducts directly in `license_db/licenses.json`!
 */
async function verifyAndConsumeLicenseQuota(req, payload = {}, chars = 0, dryRun = false, opts = {}) {
  const clientCfg = licenseMgr.getClientConfig();
  const localHw = licenseMgr.getLocalMachineHardwareInfo();
  const licenseKey = (req.headers['x-license-key'] || payload.licenseKey || '').toString().trim();
  const dubSeconds = Math.max(0, Math.round(Number(opts.dubSeconds || 0) || 0));
  const requireVoiceClone = Boolean(opts.requireVoiceClone);

  if (clientCfg.isCustomerClient) {
    // Unforgeable: Customer Client ALWAYS sends its own OS physical HWID to Owner's Master Server!
    try {
      const r = await fetch(`${clientCfg.licenseServerUrl}/api/license/remote-verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          licenseKey,
          hwid: localHw.hwid,
          machineLabel: localHw.machineLabel,
          chars,
          dubSeconds,
          requireVoiceClone,
          dryRun
        })
      });
      const data = await r.json().catch(() => ({ ok: false, error: `Lỗi kết nối Máy chủ Bản quyền (${r.status})` }));
      return data;
    } catch {
      return {
        ok: false,
        code: 'LICENSE_SERVER_OFFLINE',
        status: 503,
        error: 'Không thể kết nối tới Máy Chủ Quản Lý Bản Quyền! Vui lòng kiểm tra kết nối mạng để xác thực Key.'
      };
    }
  }

  // Master Server Mode (allows simulated HWID header ONLY for Owner testing anti-2nd-PC protection!)
  const incomingHwid = (req.headers['x-simulated-hwid'] || req.headers['x-client-hwid'] || localHw.hwid).toString().trim();
  const incomingLabel = (req.headers['x-simulated-machine'] || req.headers['x-client-machine'] || localHw.machineLabel).toString().trim();
  return licenseMgr.authorizeAndConsume({
    licenseKey,
    hwid: incomingHwid,
    machineLabel: incomingLabel,
    clientIp: getClientIp(req),
    chars,
    dubSeconds,
    requireVoiceClone,
    dryRun
  });
}

function attachQuotaHeaders(headersObj, licState) {
  if (!licState || !licState.ok) return headersObj;
  headersObj['X-License-Mode'] = licState.mode || 'hwid_trial';
  headersObj['X-License-Plan-Id'] = licState.planId || 'free';
  headersObj['X-License-Used'] = String(licState.usedChars || 0);
  headersObj['X-License-Max'] = String(licState.maxChars || 100000);
  headersObj['X-License-Remaining'] = licState.unlimited ? 'UNLIMITED' : String(licState.remainingChars ?? 0);
  headersObj['X-License-Dub-Used'] = String(licState.usedDubSeconds || 0);
  headersObj['X-License-Dub-Max'] = licState.unlimited ? 'UNLIMITED' : String(licState.maxDubSeconds ?? 300);
  headersObj['X-License-Dub-Remaining'] = licState.unlimited ? 'UNLIMITED' : String(licState.remainingDubSeconds ?? 0);
  headersObj['X-License-Allow-Clone'] = licState.allowVoiceClone ? '1' : '0';
  headersObj['X-License-Plan'] = encodeURIComponent(licState.planName || '');
  headersObj['X-License-Hwid'] = licState.hwid || '';
  return headersObj;
}

// Async background job registry so multi-hour movies (1–5+ hours) NEVER hit browser fetch timeouts!
const dubAsyncJobs = new Map();
async function cancelRunningDubJobs(reason = 'Đã dừng tác vụ dịch cũ.') {
  for (const job of dubAsyncJobs.values()) {
    if (job.status === 'running') {
      job.status = 'error';
      job.cancelled = true;
      job.error = reason;
      job.updatedAt = Date.now();
    }
  }
  try {
    await callFreeDaemonJson('/dub/cancel', 'POST', {}, {}, 5000);
  } catch {}
}

function createDubAsyncJob(runnerFn) {
  const now = Date.now();
  for (const [k, v] of dubAsyncJobs.entries()) {
    if (now - (v.createdAt || 0) > 6 * 60 * 60 * 1000) dubAsyncJobs.delete(k);
  }
  const jobId = `djob_${now}_${Math.random().toString(36).slice(2, 8)}`;
  const job = { jobId, status: 'running', createdAt: now, updatedAt: now, data: null, error: null, statusCode: 200, quotaState: null };
  dubAsyncJobs.set(jobId, job);
  Promise.resolve()
    .then(() => runnerFn())
    .then(resObj => {
      if (job.cancelled) return;
      job.status = 'done';
      job.updatedAt = Date.now();
      job.data = resObj && resObj.body !== undefined ? resObj.body : resObj;
      job.quotaState = resObj && resObj.quotaState ? resObj.quotaState : null;
    })
    .catch(err => {
      if (job.cancelled) return;
      console.error(`[DubAsyncJob Error - ${jobId}]:`, err.message || err);
      job.status = 'error';
      job.updatedAt = Date.now();
      job.statusCode = err.status || 500;
      job.error = err.message || 'Lỗi xử lý nền!';
    });
  return jobId;
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Owner-Token, X-Audio-Bitrate, X-License-Key, X-Client-HWID, X-Client-Machine, X-Simulated-HWID, X-Simulated-Machine, X-File-Name, X-Source-Lang, X-Target-Lang, X-Ai-Provider, X-Ai-Api-Key, X-Ai-Model, X-Multi-Voice, X-Start-Sec, X-End-Sec, X-Range-Mode');
  res.setHeader('Access-Control-Expose-Headers', 'X-Audio-Seconds, X-Audio-Voice, X-Voice-Name, X-Total-Chunks, X-License-Mode, X-License-Plan-Id, X-License-Used, X-License-Max, X-License-Remaining, X-License-Dub-Used, X-License-Dub-Max, X-License-Dub-Remaining, X-License-Allow-Clone, X-License-Plan, X-License-Hwid');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url, `http://${req.headers.host}`);
  const pathname = parsedUrl.pathname;

  // =========================================================================
  // 0-A. LICENSE CLIENT & REMOTE VERIFICATION ENDPOINTS (OPTION 2 SYSTEM)
  // =========================================================================
  if (pathname === '/api/license/status' && (req.method === 'GET' || req.method === 'POST')) {
    try {
      const payload = req.method === 'POST' ? await readJsonBody(req) : {};
      const clientCfg = licenseMgr.getClientConfig();
      const localHw = licenseMgr.getLocalMachineHardwareInfo();
      const keyParam = parsedUrl.searchParams.get('key') || req.headers['x-license-key'] || payload.licenseKey || '';
      const hasLocalMlx = process.platform === 'darwin' && process.arch === 'arm64';
      const platformInfo = { os: process.platform, arch: process.arch, hasLocalMlx };

      if (clientCfg.isCustomerClient) {
        const remoteUrl = (clientCfg.licenseServerUrl || '').trim().replace(/\/+$/, '');
        if (!remoteUrl || remoteUrl.includes('YOUR_SERVER_IP') || remoteUrl.includes('PLACEHOLDER')) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            ok: false,
            code: 'LICENSE_SERVER_UNCONFIGURED',
            error: 'Bản cài đặt chưa được gắn địa chỉ Máy Chủ Bản Quyền (licenseServerUrl). Vui lòng liên hệ Quản trị viên.',
            isCustomerClient: true,
            localHwid: localHw.hwid,
            localMachineLabel: localHw.machineLabel,
            platformInfo
          }));
          return;
        }
        try {
          const r = await fetch(`${remoteUrl}/api/license/remote-verify`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              licenseKey: keyParam,
              hwid: localHw.hwid,
              machineLabel: localHw.machineLabel,
              chars: 0,
              dryRun: true
            })
          });
          const data = await r.json().catch(() => ({ ok: false, error: 'Không kết nối được Máy chủ Bản quyền' }));
          res.writeHead(r.status || 200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            ...data,
            isCustomerClient: true,
            localHwid: localHw.hwid,
            localMachineLabel: localHw.machineLabel,
            platformInfo
          }));
          return;
        } catch {
          res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            ok: false,
            code: 'LICENSE_SERVER_OFFLINE',
            error: 'Không kết nối được Máy Chủ Bản Quyền. Vui lòng kiểm tra Internet hoặc liên hệ Quản trị viên.',
            isCustomerClient: true,
            localHwid: localHw.hwid,
            localMachineLabel: localHw.machineLabel,
            platformInfo
          }));
          return;
        }
      }

      const incomingHwid = (req.headers['x-simulated-hwid'] || payload.simulatedHwid || localHw.hwid).toString().trim();
      const incomingLabel = (req.headers['x-simulated-machine'] || payload.simulatedMachine || localHw.machineLabel).toString().trim();
      const status = licenseMgr.inspectOrActivateStatus({
        licenseKey: keyParam,
        hwid: incomingHwid,
        machineLabel: incomingLabel,
        clientIp: getClientIp(req),
        bindOnFirstUse: Boolean(payload.activate && keyParam)
      });
      res.writeHead(status.ok ? 200 : (status.status || 403), { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ...status,
        isCustomerClient: false,
        localHwid: localHw.hwid,
        localMachineLabel: localHw.machineLabel,
        platformInfo
      }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  if (pathname === '/api/license/remote-verify' && req.method === 'POST') {
    const clientCfg = licenseMgr.getClientConfig();
    if (clientCfg.isCustomerClient) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Endpoint chỉ dành cho Máy Chủ Chủ Sở Hữu.' }));
      return;
    }
    try {
      const payload = await readJsonBody(req);
      const result = licenseMgr.authorizeAndConsume({
        licenseKey: payload.licenseKey || '',
        hwid: payload.hwid || '',
        machineLabel: payload.machineLabel || 'Máy khách từ xa',
        clientIp: getClientIp(req),
        chars: Number(payload.chars) || 0,
        dubSeconds: Number(payload.dubSeconds) || 0,
        requireVoiceClone: Boolean(payload.requireVoiceClone),
        dryRun: Boolean(payload.dryRun)
      });
      res.writeHead(result.ok ? 200 : (result.status || 403), { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  // =========================================================================
  // 0-A2. PAYMENT ORDER REGISTRATION & SEPAY AUTO-WEBHOOK ENDPOINTS
  // =========================================================================
  if (pathname === '/api/payment/create-order' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req);
      const clientCfg = licenseMgr.getClientConfig();
      const localHw = licenseMgr.getLocalMachineHardwareInfo();

      if (clientCfg.isCustomerClient) {
        const r = await fetch(`${clientCfg.licenseServerUrl}/api/payment/create-order`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...payload,
            clientHwid: localHw.hwid,
            clientMachineLabel: localHw.machineLabel
          })
        });
        const data = await r.json().catch(() => ({ success: false, error: 'Lỗi tạo đơn trên Máy chủ' }));
        res.writeHead(r.status || 200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(data));
        return;
      }

      const order = licenseMgr.createOrder({
        planId: payload.planId || '',
        amountVnd: Number(payload.amountVnd) || 35000,
        customerName: payload.customerName || '',
        customerContact: payload.customerContact || '',
        clientHwid: payload.clientHwid || localHw.hwid,
        clientMachineLabel: payload.clientMachineLabel || localHw.machineLabel
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, order }));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  if (pathname === '/api/payment/mark-transferred' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req);
      const clientCfg = licenseMgr.getClientConfig();
      if (clientCfg.isCustomerClient) {
        const r = await fetch(`${clientCfg.licenseServerUrl}/api/payment/mark-transferred`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await r.json().catch(() => ({ success: false }));
        res.writeHead(r.status || 200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(data));
        return;
      }

      const ord = licenseMgr.markOrderTransferred(payload);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, order: ord }));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  if (pathname === '/api/payment/order-status' && req.method === 'GET') {
    try {
      const code = parsedUrl.searchParams.get('code') || '';
      const clientCfg = licenseMgr.getClientConfig();
      if (clientCfg.isCustomerClient) {
        const r = await fetch(`${clientCfg.licenseServerUrl}/api/payment/order-status?code=${encodeURIComponent(code)}`);
        const data = await r.json().catch(() => ({ ok: false }));
        res.writeHead(r.status || 200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(data));
        return;
      }

      const status = licenseMgr.getOrderStatus(code);
      res.writeHead(status.ok ? 200 : 404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(status));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  // Official SePay Bank Auto-Webhook Receiver (24/7 Hands-Free Key Issuance!)
  if (pathname === '/api/payment/sepay-webhook' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req);
      const authHdr = req.headers.authorization || '';
      const result = licenseMgr.handleSepayWebhook(payload, authHdr);
      res.writeHead(result.ok ? 200 : (result.status || 400), { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  // =========================================================================
  // 0-B. OWNER-ONLY LICENSE ADMIN DASHBOARD API (REQUIRES OWNER PIN TOKEN!)
  // =========================================================================
  if (pathname.startsWith('/api/admin/licenses/')) {
    const clientCfg = licenseMgr.getClientConfig();
    if (clientCfg.isCustomerClient) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: false, error: 'Tính năng Quản trị Chủ phần mềm bị vô hiệu hóa trên bản cài đặt Máy Khách!' }));
      return;
    }

    const ownerToken = req.headers['x-owner-token'] || '';
    const isOwner = await verifyOwnerAuthorized(ownerToken);
    if (!isOwner) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        success: false,
        code: 'owner_pin_required',
        error: 'Cần mở khóa Mã PIN Chủ Sở Hữu để truy cập Trung Tâm Quản Lý Key & Khách Hàng!'
      }));
      return;
    }

    try {
      const sub = pathname.replace('/api/admin/licenses/', '');
      if (sub === 'overview' && req.method === 'GET') {
        const overview = licenseMgr.adminListOverview();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, ...overview }));
        return;
      }
      if (sub === 'create' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const created = licenseMgr.adminCreateLicense(body);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, license: created }));
        return;
      }
      if (sub === 'mutate' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const updated = licenseMgr.adminMutateLicense(body);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, result: updated }));
        return;
      }
      if (sub === 'settings' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const settings = licenseMgr.adminUpdateSettings(body);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, settings }));
        return;
      }
      if (sub === 'payment-config' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const paymentConfig = licenseMgr.adminUpdatePaymentConfig(body);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, paymentConfig }));
        return;
      }
      if (sub === 'approve-order' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const approved = licenseMgr.approveOrderAndIssueKey(body.orderCode, 'admin_manual');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, ...approved }));
        return;
      }
      if (sub === 'delete-order' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const deleted = licenseMgr.cancelOrDeleteOrder(body.orderCode);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, ...deleted }));
        return;
      }
      if (sub === 'export-package' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const pkg = licenseMgr.buildCustomerPackage({
          licenseServerUrl: body.licenseServerUrl || `http://127.0.0.1:${PORT}`
        });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, package: pkg }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: false, error: 'Admin endpoint không tồn tại.' }));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // 0. API: Private Voice Vault (Owner-Protected Encrypted Voice Cloning)
  if (pathname.startsWith('/api/private-voices/')) {
    const subRoute = pathname.replace('/api/private-voices/', '');
    const daemonMap = {
      'status': { method: 'GET', path: '/private/status' },
      'unlock': { method: 'POST', path: '/private/unlock' },
      'lock': { method: 'POST', path: '/private/lock' },
      'change-pin': { method: 'POST', path: '/private/change-pin' },
      'enroll': { method: 'POST', path: '/private/enroll', invalidateCache: true },
      'delete': { method: 'POST', path: '/private/delete', invalidateCache: true }
    };
    const target = daemonMap[subRoute];
    if (!target || req.method !== target.method) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: false, error: 'Endpoint không tồn tại.' }));
      return;
    }

    try {
      const ownerToken = req.headers['x-owner-token'] || '';
      const headers = { 'Content-Type': 'application/json' };
      if (ownerToken) headers['X-Owner-Token'] = ownerToken;

      let fetchOpts = { method: target.method, headers };
      let payload = {};
      if (target.method === 'POST') {
        payload = await readJsonBody(req);
        fetchOpts.body = JSON.stringify(payload);
      }

      // Enforce Plan Gate for Voice Cloning: Free plan (0đ) does NOT include Voice Cloning!
      // Owner on their own Master machine (not customer build & not 2nd-PC test) with valid Owner Token is allowed.
      if (subRoute === 'enroll') {
        const clientCfg = licenseMgr.getClientConfig();
        const isSimTest = Boolean(req.headers['x-simulated-hwid']);
        const isMasterOwner = !clientCfg.isCustomerClient && !isSimTest && (await verifyOwnerAuthorized(ownerToken));
        if (!isMasterOwner) {
          const cloneCheck = await verifyAndConsumeLicenseQuota(req, payload, 0, true, { requireVoiceClone: true });
          if (!cloneCheck.ok) {
            res.writeHead(cloneCheck.status || 403, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ success: false, code: cloneCheck.code || 'VOICE_CLONE_NOT_ALLOWED', error: cloneCheck.error }));
            return;
          }
        }
      }

      const dRes = await fetch(`http://127.0.0.1:${FREE_DAEMON_PORT}${target.path}`, fetchOpts);
      const data = await dRes.json().catch(() => ({ success: false, error: `Daemon HTTP ${dRes.status}` }));
      if (dRes.ok && target.invalidateCache) {
        cachedFreeVoices = null;
      }
      res.writeHead(dRes.status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    } catch (err) {
      console.error(`[Private Vault API Error - ${subRoute}]:`, err);
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        success: false,
        error: String(err.message || '').includes('fetch failed')
          ? 'Đang khởi động AI Engine 48kHz, vui lòng thử lại sau 2 giây!'
          : err.message
      }));
    }
    return;
  }

  // 1. API: Get Voices Catalog (Self-contained Voxly 48kHz Studio + Private Cloned + 110-Country Global Voices; zero 3rd-party paid engines)
  if (pathname === '/api/cheap-tts/voices' && req.method === 'GET') {
    try {
      const voices = await getVoicesFree();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, voices }));
    } catch (err) {
      console.error('Error fetching voices:', err);
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // 1.1 API: List Free Open Source + Private Voices
  if (pathname === '/api/free-tts/voices' && req.method === 'GET') {
    try {
      const voices = await getVoicesFree();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, voices }));
    } catch (err) {
      console.error('Error fetching free voices:', err);
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // 1.15 API: Ultra-Instant Voice Preview (<20ms cached, 0.4s-1.8s cold!)
  if (pathname === '/api/free-tts/preview' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req);
      const voice = payload.voice || 'free-vi-ngoc-huyen';
      const rawText = payload.text ? normalizeTextForVoice(payload.text.trim(), voice) : '';
      const rate = parseFloat(payload.rate) || 1.0;
      const ownerToken = req.headers['x-owner-token'] || payload.ownerToken || '';

      const headers = { 'Content-Type': 'application/json' };
      if (ownerToken) headers['X-Owner-Token'] = ownerToken;

      const dRes = await fetch(`http://127.0.0.1:${FREE_DAEMON_PORT}/preview`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ voice, text: rawText, rate, ownerToken: ownerToken || undefined })
      });

      if (!dRes.ok) {
        const errData = await dRes.json().catch(() => ({}));
        res.writeHead(dRes.status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          success: false,
          code: errData.code || (dRes.status === 403 ? 'private_locked' : 'preview_failed'),
          error: errData.error || `Lỗi nghe thử HTTP ${dRes.status}`
        }));
        return;
      }

      const arrayBuf = await dRes.arrayBuffer();
      const audioBuf = Buffer.from(arrayBuf);
      const contentType = dRes.headers.get('content-type') || 'audio/wav';
      const secondsHdr = dRes.headers.get('x-audio-seconds') || '3.0';
      const found = (cachedFreeVoices || []).find(v => v.id === voice);

      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': audioBuf.length,
        'X-Audio-Seconds': secondsHdr,
        'X-Audio-Voice': voice,
        'X-Voice-Name': encodeURIComponent(found?.name || voice)
      });
      res.end(audioBuf);
    } catch (err) {
      console.error('[Preview API Error]:', err.message);
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        success: false,
        error: String(err.message || '').includes('fetch failed')
          ? 'Đang khởi động AI Engine, vui lòng bấm lại sau 1 giây!'
          : err.message
      }));
    }
    return;
  }

  // 1.2 API: Synthesize Audio via Free Studio 48kHz / Private Clone / Global 142 Languages Engine
  if (pathname === '/api/free-tts/synthesize' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req);
      const voice = payload.voice || 'free-vi-ngoc-huyen';
      const rawText = payload.text?.trim();
      const text = normalizeTextForVoice(rawText, voice);
      const rate = parseFloat(payload.rate) || 1.0;
      const pause = payload.pauses?.sentence ? parseFloat(payload.pauses.sentence) : 0.40;
      const ownerToken = req.headers['x-owner-token'] || payload.ownerToken || '';

      if (!text) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, error: 'Vui lòng nhập văn bản cần đọc.' }));
        return;
      }

      // 1. Pre-check License Key + HWID + Server Quota BEFORE burning CPU!
      const charCost = rawText.length;
      const preCheck = await verifyAndConsumeLicenseQuota(req, payload, charCost, true);
      if (!preCheck.ok) {
        res.writeHead(preCheck.status || 403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, code: preCheck.code, error: preCheck.error }));
        return;
      }

      if (!cachedFreeVoices) {
        await getVoicesFree().catch(() => {});
      }

      console.log(`[Studio 48kHz Engine] Synthesizing ${text.length} chars with voice ${voice}...`);
      const result = await synthesizeFree(text, voice, rate, pause, ownerToken);

      // 2. Commit atomic character deduction on the Server!
      const committed = await verifyAndConsumeLicenseQuota(req, payload, charCost, false);
      const respHeaders = attachQuotaHeaders({
        'Content-Type': 'audio/wav',
        'Content-Length': result.audio.length,
        'X-Audio-Seconds': result.seconds.toFixed(1),
        'X-Audio-Voice': voice,
        'X-Voice-Name': encodeURIComponent(result.voice.name || voice),
        'X-Total-Chunks': '1'
      }, committed);
      res.writeHead(200, respHeaders);
      res.end(result.audio);
    } catch (err) {
      console.error('[Studio Engine Error]:', err.message);
      res.writeHead(err.status || 500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        success: false,
        code: err.code || 'synthesis_failed',
        error: err.message
      }));
    }
    return;
  }

  // 2. API: Synthesize Audio (Unified endpoint for Batch / Chapters / Cloud / Free / Private)
  if (pathname === '/api/cheap-tts/synthesize' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req);
      const voice = payload.voice || 'free-vi-ngoc-huyen';
      const rawText = payload.text?.trim();
      const text = normalizeTextForVoice(rawText, voice);
      const rate = parseFloat(payload.rate) || 1.0;
      const pauses = payload.pauses;
      const key = payload.key || req.headers.authorization?.replace(/^Bearer\s+/i, '') || DEFAULT_KEY;
      const ownerToken = req.headers['x-owner-token'] || payload.ownerToken || '';

      if (!text) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, error: 'Vui lòng nhập văn bản cần đọc.' }));
        return;
      }

      // 1. Pre-check License Key + HWID + Server Quota BEFORE synthesizing!
      const charCost = rawText.length;
      const preCheck = await verifyAndConsumeLicenseQuota(req, payload, charCost, true);
      if (!preCheck.ok) {
        res.writeHead(preCheck.status || 403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, code: preCheck.code, error: preCheck.error }));
        return;
      }

      // Map legacy voice IDs (e.g. vi-VN-HoaiMyNeural) cleanly onto built-in 48kHz Studio Engine so batch/Word tabs NEVER hit HTTP 500!
      const legacyVoiceMap = {
        'vi-vn-hoaimyneural': 'free-vi-hoaimy',
        'vi-vn-namminhneural': 'free-vi-namminh'
      };
      const mappedVoice = legacyVoiceMap[String(voice || '').toLowerCase()]
        || ((!voice.startsWith('vi-pro-') && !payload.key && !voice.startsWith('free-') && !voice.startsWith('private-')) ? 'free-vi-ngoc-huyen' : voice);

      // Support free open source & private cloned voices directly via same endpoint (returns WAV 48kHz)
      if (mappedVoice.startsWith('free-') || mappedVoice.startsWith('private-')) {
        if (!cachedFreeVoices) {
          await getVoicesFree().catch(() => {});
        }
        const pause = pauses?.sentence ? parseFloat(pauses.sentence) : 0.40;
        console.log(`[Studio Engine via Synthesize] Synthesizing ${text.length} chars (Voice: ${mappedVoice})...`);
        const result = await synthesizeFree(text, mappedVoice, rate, pause, ownerToken);
        const committed = await verifyAndConsumeLicenseQuota(req, payload, charCost, false);
        const respHeaders = attachQuotaHeaders({
          'Content-Type': 'audio/wav',
          'Content-Length': result.audio.length,
          'X-Audio-Seconds': result.seconds.toFixed(1),
          'X-Audio-Voice': mappedVoice,
          'X-Voice-Name': encodeURIComponent(result.voice.name || mappedVoice),
          'X-Total-Chunks': '1'
        }, committed);
        res.writeHead(200, respHeaders);
        res.end(result.audio);
        return;
      }

      // Allow up to 500,000 characters (~80,000 words)
      if (text.length > 500000) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          success: false,
          error: `Văn bản này quá lớn (${text.length.toLocaleString()} ký tự). Giới hạn tối đa là 500.000 ký tự (~80.000 từ). Vui lòng chia nhỏ thành các file hoặc chương để xử lý tốt nhất!`,
          code: 'payload_too_large'
        }));
        return;
      }

      const isProVoice = voice.startsWith('vi-pro-');
      const tts = isProVoice ? null : getTtsClient(key);

      // Pro voices accept up to 1,000 chars/call; Standard voices accept up to 4,800 chars
      const maxChunkChars = isProVoice ? 950 : 4800;
      const chunks = splitTextIntoSafeChunks(text, maxChunkChars);
      console.log(`[Cheap-TTS] Synthesizing ${text.length} chars in ${chunks.length} chunk(s) (Voice: ${voice}, Pro: ${isProVoice})...`);

      const wavBuffers = [];
      let totalSeconds = 0;
      let voiceInfo = null;

      for (let i = 0; i < chunks.length; i++) {
        const chunkText = chunks[i];
        let result;

        if (isProVoice) {
          console.log(`[Cheap-TTS Pro] Processing chunk ${i + 1}/${chunks.length} (${chunkText.length} chars) with Python engine...`);
          result = await synthesizeWithPython(chunkText, voice, rate, key);
        } else {
          console.log(`[Cheap-TTS Standard] Processing chunk ${i + 1}/${chunks.length} (${chunkText.length} chars)...`);
          const synthOptions = {
            text: chunkText,
            voice,
            rate
          };
          if (pauses) {
            synthOptions.pauses = pauses;
          }
          result = await synthesizeWithRateLimit(tts, synthOptions);
        }

        wavBuffers.push(result.audio);
        totalSeconds += result.seconds;
        voiceInfo = result.voice;

        if (i < chunks.length - 1) {
          const gap = isProVoice ? 2000 : 15000;
          console.log(`[Cheap-TTS] Waiting ${gap}ms between sub-chunks...`);
          await sleep(gap);
        }
      }

      const pauseDuration = pauses?.sentence ? parseFloat(pauses.sentence) : 0.25;
      const mergedAudio = mergeWavBuffers(wavBuffers, pauseDuration);
      console.log(`[Cheap-TTS] Finished! Generated ${totalSeconds.toFixed(1)}s audio (${mergedAudio.length} bytes).`);

      const committed = await verifyAndConsumeLicenseQuota(req, payload, charCost, false);
      const cloudHeaders = attachQuotaHeaders({
        'Content-Type': 'audio/wav',
        'Content-Length': mergedAudio.length,
        'X-Audio-Seconds': totalSeconds.toFixed(1),
        'X-Total-Chunks': chunks.length.toString(),
        'X-Voice-Name': encodeURIComponent(voiceInfo?.name || voice),
        'Content-Disposition': `attachment; filename="cheap-tts-${voice}-${Date.now()}.wav"`
      }, committed);
      res.writeHead(200, cloudHeaders);
      res.end(mergedAudio);
    } catch (err) {
      console.error('Synthesis error:', err);
      let errorMsg = err.message || 'Lỗi khi tạo giọng nói';
      if (err.code === 'rate_limited' || err.status === 429) {
        errorMsg = 'Tài khoản Cheap-TTS đang bị giới hạn tần suất gọi (3 lần/phút). Vui lòng đợi 30 giây rồi thử lại, hoặc dùng tab "AI Miễn Phí (Không giới hạn)"!';
      }
      res.writeHead(err.status || 500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        success: false,
        error: errorMsg,
        code: err.code || 'synthesis_failed'
      }));
    }
    return;
  }

  // =========================================================================
  // 2.5 API: MULTILINGUAL AUDIO & VIDEO AI DUBBING STUDIO (.MP3 / .MP4 / YOUTUBE URL)
  // =========================================================================
  if (pathname === '/api/dubbing/cancel' && req.method === 'POST') {
    await cancelRunningDubJobs('Người dùng đã dừng tác vụ dịch hiện tại.');
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true, cancelled: true }));
    return;
  }

  if (pathname === '/api/dubbing/progress' && req.method === 'GET') {
    try {
      const pRes = await callFreeDaemonJson('/dub/progress', 'GET', null, {}, 8000);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(pRes.data || { active: false }));
    } catch {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ active: false }));
    }
    return;
  }

  if (pathname.startsWith('/api/dubbing/job/') && req.method === 'GET') {
    const jobId = pathname.slice('/api/dubbing/job/'.length).replace(/[^a-zA-Z0-9_]/g, '');
    const job = dubAsyncJobs.get(jobId);
    if (!job) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: false, status: 'not_found', error: 'Không tìm thấy tác vụ xử lý hoặc máy chủ vừa khởi động lại!' }));
      return;
    }
    let liveProg = { active: false };
    if (job.status === 'running') {
      try {
        const pRes = await callFreeDaemonJson('/dub/progress', 'GET', null, {}, 6000);
        if (pRes && pRes.data) liveProg = pRes.data;
      } catch {}
    }
    const hdrs = { 'Content-Type': 'application/json; charset=utf-8' };
    if (job.status === 'done' && job.quotaState) {
      attachQuotaHeaders(hdrs, job.quotaState);
    }
    res.writeHead(200, hdrs);
    res.end(JSON.stringify({
      success: job.status !== 'error',
      jobId: job.jobId,
      status: job.status,
      progress: liveProg,
      data: job.data,
      error: job.error,
      elapsedMs: Date.now() - job.createdAt
    }));
    return;
  }

  if (pathname === '/api/dubbing/youtube' && req.method === 'POST') {
    const dubDir = DUB_SESSIONS_DIR;
    fs.mkdirSync(dubDir, { recursive: true });
    try {
      const payload = await readJsonBody(req);
      const ytUrl = String(payload.url || '').trim();
      const downloadMode = payload.downloadMode === 'audio' ? 'audio' : 'video';
      const sourceLang = String(payload.sourceLang || 'auto').trim() || 'auto';
      const targetLang = String(payload.targetLang || 'vi').trim() || 'vi';
      const aiProvider = String(payload.aiProvider || 'local').trim() || 'local';
      const aiApiKey = String(payload.aiApiKey || '').trim();
      const aiModel = String(payload.aiModel || '').trim();
      const startSec = Math.max(0, Number(payload.startSec || 0) || 0);
      const endSec = Math.max(0, Number(payload.endSec || 0) || 0);
      const rangeMode = String(payload.rangeMode || 'trim').trim() === 'keep_full' ? 'keep_full' : 'trim';
      const multiVoiceCast = false;
      const isAsync = parsedUrl.searchParams.get('async') === '1' || Boolean(payload.async);

      if (!ytUrl) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, error: 'Vui lòng dán đường link YouTube / Douyin cần dịch!' }));
        return;
      }

      // Pre-check remaining dubbing minutes before downloading/transcribing!
      const requestedRangeSec = (endSec > startSec) ? Math.ceil(endSec - startSec) : 1;
      const dubPreCheck = await verifyAndConsumeLicenseQuota(req, payload, 0, true, { dubSeconds: requestedRangeSec });
      if (!dubPreCheck.ok) {
        res.writeHead(dubPreCheck.status || 402, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, code: dubPreCheck.code, error: dubPreCheck.error }));
        return;
      }

      const runYoutubeJob = async () => {
        const dRes = await callFreeDaemonJson('/dub/youtube-transcribe-translate', 'POST', {
          url: ytUrl,
          downloadMode,
          outDir: dubDir,
          sourceLang,
          targetLang,
          aiProvider,
          aiApiKey,
          aiModel,
          startSec,
          endSec,
          rangeMode,
          multiVoiceCast
        });
        const data = dRes.data || {};
        if (!dRes.ok || !data.success) {
          throw new Error(data.error || `Lỗi tải & nhận diện link video (HTTP ${dRes.status})`);
        }

        // Verify actual downloaded/effective duration against remaining monthly dubbing minute cap!
        const actualDur = Array.isArray(data.narrationWindow) && data.narrationWindow.length === 2
          ? Math.max(1, Number(data.narrationWindow[1]) - Number(data.narrationWindow[0]))
          : Math.max(1, Number(data.durationSec || 0));
        const durCheck = await verifyAndConsumeLicenseQuota(req, payload, 0, true, { dubSeconds: Math.ceil(actualDur) });
        if (!durCheck.ok) {
          const e = new Error(durCheck.error || 'Vượt hạn mức phút dịch audio/video của gói!');
          e.status = durCheck.status || 402;
          throw e;
        }

        const sessionId = `ytdub_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const effMediaPath = data.effectiveMediaPath || data.mediaPath;
        const downloadedBasename = path.basename(effMediaPath || '');
        fs.writeFileSync(
          path.join(dubDir, `${sessionId}_meta.json`),
          JSON.stringify({
            sessionId,
            origPath: effMediaPath,
            origName: `${data.title || 'youtube_video'}${data.isVideo ? '.mp4' : '.m4a'}`,
            isVideo: Boolean(data.isVideo),
            hasOrigAudio: data.hasOrigAudio !== false,
            durationSec: data.durationSec || 0,
            narrationWindow: Array.isArray(data.narrationWindow) ? data.narrationWindow : null,
            rangeMode: data.rangeMode || 'full',
            rangeStartSec: Number(data.rangeStartSec || 0),
            rangeEndSec: Number(data.rangeEndSec || 0),
            segments: Array.isArray(data.segments) ? data.segments : [],
            createdAt: Date.now()
          }),
          'utf-8'
        );

        return {
          ...data,
          mediaSessionId: sessionId,
          origPreviewUrl: downloadedBasename ? `/api/dubbing/download/${downloadedBasename}` : null,
          fileName: data.title || 'Online Video'
        };
      };

      if (isAsync) {
        await cancelRunningDubJobs('Đã tự động dừng tác vụ cũ để xử lý link video mới.');
        const jobId = createDubAsyncJob(runYoutubeJob);
        res.writeHead(202, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, async: true, jobId }));
        return;
      }

      const outBody = await runYoutubeJob();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(outBody));
    } catch (err) {
      console.error('[Voxly YouTube Dubbing Error]:', err.message);
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  if (pathname === '/api/dubbing/transcribe-translate' && req.method === 'POST') {
    const dubDir = DUB_SESSIONS_DIR;
    fs.mkdirSync(dubDir, { recursive: true });
    // Prune old temp uploads & cap total /tmp/voxly_dub_sessions size so multi-GB videos NEVER fill disk!
    try {
      const nowMs = Date.now();
      const cutoffSmall = nowMs - 6 * 60 * 60 * 1000;
      const cutoffBig = nowMs - 90 * 60 * 1000;
      const bigFiles = [];
      let totalBigBytes = 0;
      for (const fn of fs.readdirSync(dubDir)) {
        const fp = path.join(dubDir, fn);
        let st;
        try { st = fs.statSync(fp); } catch { continue; }
        const isBigMedia = st.size > 80 * 1024 * 1024 && (fn.includes('_orig.') || fn.startsWith('clip_') || fn.endsWith('.16k.wav'));
        if (st.mtimeMs < cutoffSmall || (isBigMedia && st.mtimeMs < cutoffBig)) {
          try { fs.unlinkSync(fp); } catch {}
          continue;
        }
        if (isBigMedia) {
          bigFiles.push({ fp, mtimeMs: st.mtimeMs, size: st.size });
          totalBigBytes += st.size;
        }
      }
      const maxCacheBytes = 8 * 1024 * 1024 * 1024;
      if (totalBigBytes > maxCacheBytes) {
        bigFiles.sort((a, b) => a.mtimeMs - b.mtimeMs);
        for (const item of bigFiles) {
          if (totalBigBytes <= maxCacheBytes) break;
          if ((nowMs - item.mtimeMs) < 10 * 60 * 1000) continue;
          try {
            fs.unlinkSync(item.fp);
            totalBigBytes -= item.size;
          } catch {}
        }
      }
    } catch {}

    const rawName = decodeURIComponent(String(req.headers['x-file-name'] || 'input.mp3'));
    const rawExt = (path.extname(rawName) || '.mp3').toLowerCase().replace(/[^.a-z0-9]/g, '') || '.mp3';
    const sourceLang = String(req.headers['x-source-lang'] || 'auto').trim() || 'auto';
    const targetLang = String(req.headers['x-target-lang'] || 'vi').trim() || 'vi';
    const aiProvider = String(req.headers['x-ai-provider'] || 'local').trim() || 'local';
    const aiApiKey = String(req.headers['x-ai-api-key'] || '').trim();
    const aiModel = String(req.headers['x-ai-model'] || '').trim();
    const startSec = Math.max(0, Number(req.headers['x-start-sec'] || 0) || 0);
    const endSec = Math.max(0, Number(req.headers['x-end-sec'] || 0) || 0);
    const rangeMode = String(req.headers['x-range-mode'] || 'trim').trim() === 'keep_full' ? 'keep_full' : 'trim';
    const multiVoiceCast = false;
    const isAsync = parsedUrl.searchParams.get('async') === '1';
    const sessionId = `dub_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const mediaPath = path.join(dubDir, `${sessionId}_orig${rawExt}`);

    try {
      // Pre-check remaining monthly dubbing minutes before reading large upload!
      const requestedRangeSec = (endSec > startSec) ? Math.ceil(endSec - startSec) : 1;
      const dubPreCheck = await verifyAndConsumeLicenseQuota(req, {}, 0, true, { dubSeconds: requestedRangeSec });
      if (!dubPreCheck.ok) {
        req.resume();
        res.writeHead(dubPreCheck.status || 402, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, code: dubPreCheck.code, error: dubPreCheck.error }));
        return;
      }

      await new Promise((resolve, reject) => {
        let total = 0;
        const maxUploadBytes = 4000 * 1024 * 1024; // 4.0 GB for 3-5+ hour feature films
        const ws = fs.createWriteStream(mediaPath);
        req.on('data', chunk => {
          total += chunk.length;
          if (total > maxUploadBytes) {
            ws.destroy();
            req.destroy();
            reject(new Error('Dung lượng file vượt quá giới hạn 4GB!'));
          }
        });
        req.pipe(ws);
        ws.on('finish', resolve);
        ws.on('error', reject);
        req.on('error', reject);
      });

      // Instant ffprobe duration check (<80ms) so over-quota videos fail fast BEFORE running Whisper!
      const probedDurSec = await probeMediaDurationSec(mediaPath);
      const effectiveDurSec = (endSec > startSec)
        ? Math.min(probedDurSec || (endSec - startSec), endSec - startSec)
        : probedDurSec;
      if (effectiveDurSec > 0) {
        const durCheck = await verifyAndConsumeLicenseQuota(req, {}, 0, true, { dubSeconds: Math.ceil(effectiveDurSec) });
        if (!durCheck.ok) {
          try { fs.unlinkSync(mediaPath); } catch {}
          res.writeHead(durCheck.status || 402, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ success: false, code: durCheck.code, error: durCheck.error }));
          return;
        }
      }

      const runTranscribeJob = async () => {
        const dRes = await callFreeDaemonJson('/dub/transcribe-translate', 'POST', {
          mediaPath,
          sourceLang,
          targetLang,
          aiProvider,
          aiApiKey,
          aiModel,
          startSec,
          endSec,
          rangeMode,
          multiVoiceCast
        });
        const data = dRes.data || {};
        if (!dRes.ok || !data.success) {
          throw new Error(data.error || `Lỗi nhận diện giọng nói (HTTP ${dRes.status})`);
        }

        const effMediaPath = data.effectiveMediaPath || mediaPath;
        fs.writeFileSync(
          path.join(dubDir, `${sessionId}_meta.json`),
          JSON.stringify({
            sessionId,
            origPath: effMediaPath,
            origName: rawName,
            isVideo: Boolean(data.isVideo),
            hasOrigAudio: data.hasOrigAudio !== false,
            durationSec: data.durationSec || 0,
            narrationWindow: Array.isArray(data.narrationWindow) ? data.narrationWindow : null,
            rangeMode: data.rangeMode || 'full',
            rangeStartSec: Number(data.rangeStartSec || 0),
            rangeEndSec: Number(data.rangeEndSec || 0),
            segments: Array.isArray(data.segments) ? data.segments : [],
            createdAt: Date.now()
          }),
          'utf-8'
        );

        return {
          ...data,
          mediaSessionId: sessionId,
          origPreviewUrl: `/api/dubbing/download/${path.basename(mediaPath)}`,
          fileName: rawName
        };
      };

      if (isAsync) {
        await cancelRunningDubJobs('Đã tự động dừng tác vụ cũ để xử lý file mới.');
        const jobId = createDubAsyncJob(runTranscribeJob);
        res.writeHead(202, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, async: true, jobId }));
        return;
      }

      const outBody = await runTranscribeJob();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(outBody));
    } catch (err) {
      console.error('[Voxly Dubbing Transcribe Error]:', err.message);
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  if (pathname === '/api/dubbing/retranslate' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req);
      const dRes = await callFreeDaemonJson('/dub/translate-text', 'POST', {
        text: payload.text || '',
        sourceLang: payload.sourceLang || 'auto',
        targetLang: payload.targetLang || 'vi',
        aiProvider: String(payload.aiProvider || 'local').trim() || 'local',
        aiApiKey: String(payload.aiApiKey || '').trim(),
        aiModel: String(payload.aiModel || '').trim(),
        multiVoiceCast: false
      });
      const data = dRes.data || {};
      if (!dRes.ok || !data.success) {
        throw new Error(data.error || 'Lỗi dịch văn bản');
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  if (pathname === '/api/dubbing/render' && req.method === 'POST') {
    try {
      const tStart = Date.now();
      const payload = await readJsonBody(req);
      const rawText = String(payload.text || '').trim();
      const voice = String(payload.voice || 'free-vi-ngoc-huyen').trim();
      const rate = parseFloat(payload.rate) || 1.0;
      const pause = parseFloat(payload.pause) || 0.25;
      const syncTimeline = payload.syncTimeline !== false;
      const autoFitTiming = payload.autoFitTiming !== false;
      const narrationStyle = String(payload.narrationStyle || 'cinematic').trim() || 'cinematic';
      const multiVoiceCast = false;
      const origVolumePct = payload.origVolumePct !== undefined && payload.origVolumePct !== null
        ? Math.max(0, Math.min(100, Number(payload.origVolumePct)))
        : (payload.bgMixMode === 'mute' ? 0 : 40);
      const smartDucking = payload.smartDucking !== false;
      const mediaSessionId = String(payload.mediaSessionId || '').replace(/[^a-zA-Z0-9_]/g, '');
      const ownerToken = req.headers['x-owner-token'] || payload.ownerToken || '';

      if (!rawText) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, error: 'Vui lòng nhập nội dung bản dịch để lồng tiếng.' }));
        return;
      }

      // Parse `[mm:ss.d - mm:ss.d] [OPTIONAL_ROLE] Spoken text` cues and strip timestamps + role tags before counting quota!
      const tsRe = /^\s*\[(\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)\s*-\s*(\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)\]\s*(?:\[([^\]]{2,28})\]\s*)?(.*)$/;
      const parseTsSec = (s) => {
        const p = String(s || '').split(':').map(Number);
        if (p.length === 3) return p[0] * 3600 + p[1] * 60 + p[2];
        if (p.length === 2) return p[0] * 60 + p[1];
        return p[0] || 0;
      };

      const parsedSegs = [];
      let hasTimestamps = false;
      for (const line of rawText.split(/\r?\n/)) {
        const m = tsRe.exec(line);
        if (m) {
          hasTimestamps = true;
          const st = parseTsSec(m[1]);
          const en = Math.max(st + 0.25, parseTsSec(m[2]));
          const roleTag = (m[3] || '').trim();
          const txt = (m[4] || '').trim();
          if (txt) {
            parsedSegs.push({
              start: st,
              end: en,
              role: roleTag,
              text: normalizeTextForVoice(txt, voice)
            });
          }
        } else if (hasTimestamps && parsedSegs.length > 0 && line.trim()) {
          parsedSegs[parsedSegs.length - 1].text = normalizeTextForVoice(
            `${parsedSegs[parsedSegs.length - 1].text} ${line.trim()}`,
            voice
          );
        }
      }

      const spokenOnlyText = hasTimestamps && parsedSegs.length > 0
        ? parsedSegs.map(s => s.text).filter(t => !/^\(\s*giữ\s+tiếng\s*(?:hét\s*)?gốc\s*\)$/i.test(t.trim())).join(' ').trim()
        : normalizeTextForVoice(rawText, voice);

      const hasAnyRenderableCue = Boolean(spokenOnlyText) || (hasTimestamps && parsedSegs.length > 0);
      if (!hasAnyRenderableCue) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, error: 'Nội dung thoại sau mốc thời gian đang trống!' }));
        return;
      }

      const dubDir = DUB_SESSIONS_DIR;
      fs.mkdirSync(dubDir, { recursive: true });
      const activeSessionId = mediaSessionId || `dub_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const metaPath = path.join(dubDir, `${activeSessionId}_meta.json`);
      let meta = {};
      if (fs.existsSync(metaPath)) {
        try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')); } catch {}
      }

      const charCost = spokenOnlyText ? spokenOnlyText.length : 1;
      let estDubSec = 0;
      if (Array.isArray(meta.narrationWindow) && meta.narrationWindow.length === 2) {
        estDubSec = Math.max(1, Math.round(Number(meta.narrationWindow[1]) - Number(meta.narrationWindow[0])));
      } else if (Number(meta.durationSec || 0) > 0) {
        estDubSec = Math.max(1, Math.round(Number(meta.durationSec)));
      } else if (parsedSegs.length > 0) {
        const lastEnd = Math.max(...parsedSegs.map(s => Number(s.end || 0)));
        const firstStart = Math.min(...parsedSegs.map(s => Number(s.start || 0)));
        estDubSec = Math.max(1, Math.round(lastEnd - firstStart));
      } else {
        estDubSec = Math.max(1, Math.round(charCost / 14));
      }

      const preCheck = await verifyAndConsumeLicenseQuota(req, payload, charCost, true, { dubSeconds: estDubSec });
      if (!preCheck.ok) {
        res.writeHead(preCheck.status || 402, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, code: preCheck.code, error: preCheck.error }));
        return;
      }

      if (!cachedFreeVoices) {
        await getVoicesFree().catch(() => {});
      }

      // If user edited lines without `[mm:ss]` brackets but line count matches stored Whisper segments, align them!
      let finalSegments = syncTimeline ? parsedSegs : [];
      if (syncTimeline && finalSegments.length === 0 && Array.isArray(meta.segments) && meta.segments.length > 0) {
        const plainLines = rawText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        if (plainLines.length === meta.segments.length) {
          finalSegments = meta.segments.map((s, idx) => ({
            start: s.start,
            end: s.end,
            role: s.role || s.acousticRole || '',
            text: normalizeTextForVoice(plainLines[idx], voice)
          }));
        }
      }

      const isAsync = parsedUrl.searchParams.get('async') === '1' || Boolean(payload.async);
      const outId = `out_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const renderHeaders = {};
      if (ownerToken) renderHeaders['X-Owner-Token'] = ownerToken;

      const runRenderJob = async () => {
        const dRes = await callFreeDaemonJson('/dub/render-synced', 'POST', {
          text: spokenOnlyText,
          segments: finalSegments,
          voice,
          rate,
          pause,
          narrationStyle,
          multiVoiceCast,
          ownerToken: ownerToken || undefined,
          origMediaPath: meta.origPath || '',
          isVideo: Boolean(meta.isVideo),
          durationSec: Number(meta.durationSec || 0),
          syncTimeline,
          autoFitTiming,
          origVolume: origVolumePct / 100.0,
          smartDucking,
          narrationWindow: Array.isArray(meta.narrationWindow) ? meta.narrationWindow : null,
          outDir: dubDir,
          outId
        }, renderHeaders);
        const rData = dRes.data || {};
        if (!dRes.ok || !rData.success) {
          const errObj = new Error(rData.error || `Lỗi tổng hợp lồng tiếng (HTTP ${dRes.status})`);
          if (dRes.status === 403) errObj.status = 403;
          throw errObj;
        }

        // Persist pure voice track + speech intervals so adjusting Original Audio Volume slider later takes 0.4s & 0 chars!
        meta.sessionId = activeSessionId;
        meta.lastPureVoiceWavPath = rData.pureVoiceWavPath;
        meta.lastSpeechIntervals = rData.speechIntervals || [];
        meta.lastVoiceName = rData.voiceName || voice;
        fs.writeFileSync(metaPath, JSON.stringify(meta), 'utf-8');

        const actualDubSec = Array.isArray(meta.narrationWindow) && meta.narrationWindow.length === 2
          ? Math.max(1, Math.round(Number(meta.narrationWindow[1]) - Number(meta.narrationWindow[0])))
          : Math.max(1, Math.round(Number(rData.audioSeconds || meta.durationSec || estDubSec || 1)));
        const committed = await verifyAndConsumeLicenseQuota(req, payload, charCost, false, { dubSeconds: actualDubSec });
        return {
          quotaState: committed,
          body: {
            success: true,
            mediaSessionId: activeSessionId,
            audioWavUrl: `/api/dubbing/download/${rData.outWavFile}`,
            audioMp3Url: `/api/dubbing/download/${rData.outMp3File}`,
            dubbedVideoUrl: rData.outMp4File ? `/api/dubbing/download/${rData.outMp4File}` : null,
            audioSeconds: Number(Number(rData.audioSeconds || 0).toFixed(1)),
            voiceName: rData.voiceName || voice,
            syncedSegmentsCount: rData.syncedSegmentsCount || 0,
            origVolumePct,
            smartDucking,
            charsUsed: charCost,
            elapsedMs: Date.now() - tStart
          }
        };
      };

      if (isAsync) {
        const jobId = createDubAsyncJob(runRenderJob);
        res.writeHead(202, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, async: true, jobId }));
        return;
      }

      const { quotaState, body } = await runRenderJob();
      const headers = attachQuotaHeaders({ 'Content-Type': 'application/json; charset=utf-8' }, quotaState);
      res.writeHead(200, headers);
      res.end(JSON.stringify(body));
    } catch (err) {
      console.error('[Voxly Dubbing Render Error]:', err.message);
      res.writeHead(err.status || 500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: false, code: err.code || 'dub_failed', error: err.message }));
    }
    return;
  }

  if (pathname === '/api/dubbing/remix' && req.method === 'POST') {
    try {
      const tStart = Date.now();
      const payload = await readJsonBody(req);
      const mediaSessionId = String(payload.mediaSessionId || '').replace(/[^a-zA-Z0-9_]/g, '');
      const origVolumePct = Math.max(0, Math.min(100, Number(payload.origVolumePct ?? 40)));
      const smartDucking = payload.smartDucking !== false;

      const dubDir = DUB_SESSIONS_DIR;
      const metaPath = path.join(dubDir, `${mediaSessionId}_meta.json`);
      if (!mediaSessionId || !fs.existsSync(metaPath)) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, error: 'Vui lòng tạo bản lồng tiếng ít nhất 1 lần trước khi chỉnh nhanh âm lượng gốc!' }));
        return;
      }

      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
      if (!meta.lastPureVoiceWavPath || !fs.existsSync(meta.lastPureVoiceWavPath)) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, error: 'Không tìm thấy bản thu giọng để trộn lại, vui lòng bấm Tạo Lồng Tiếng lại!' }));
        return;
      }

      const outId = `remix_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const dRes = await callFreeDaemonJson('/dub/remix-volume', 'POST', {
        pureVoiceWavPath: meta.lastPureVoiceWavPath,
        speechIntervals: meta.lastSpeechIntervals || [],
        origMediaPath: meta.origPath || '',
        isVideo: Boolean(meta.isVideo),
        origVolume: origVolumePct / 100.0,
        smartDucking,
        narrationWindow: Array.isArray(meta.narrationWindow) ? meta.narrationWindow : null,
        outDir: dubDir,
        outId
      });
      const rData = dRes.data || {};
      if (!dRes.ok || !rData.success) {
        throw new Error(rData.error || `Lỗi trộn lại âm thanh gốc (HTTP ${dRes.status})`);
      }

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        success: true,
        audioWavUrl: `/api/dubbing/download/${rData.outWavFile}`,
        audioMp3Url: `/api/dubbing/download/${rData.outMp3File}`,
        dubbedVideoUrl: rData.outMp4File ? `/api/dubbing/download/${rData.outMp4File}` : null,
        audioSeconds: Number(Number(rData.audioSeconds || 0).toFixed(1)),
        voiceName: meta.lastVoiceName || 'AI 48kHz',
        origVolumePct,
        smartDucking,
        elapsedMs: Date.now() - tStart
      }));
    } catch (err) {
      console.error('[Voxly Dubbing Remix Error]:', err.message);
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  if (pathname.startsWith('/api/dubbing/download/') && (req.method === 'GET' || req.method === 'HEAD')) {
    const safeFile = path.basename(pathname.slice('/api/dubbing/download/'.length)).replace(/[^a-zA-Z0-9._-]/g, '');
    const fullTarget = path.join(DUB_SESSIONS_DIR, safeFile);
    if (!safeFile || !fs.existsSync(fullTarget)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    const ext = path.extname(safeFile).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    const stats = fs.statSync(fullTarget);
    const total = stats.size;
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (m) {
        const start = m[1] ? parseInt(m[1], 10) : 0;
        const end = m[2] ? Math.min(parseInt(m[2], 10), total - 1) : total - 1;
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': (end - start) + 1,
          'Content-Type': mime
        });
        if (req.method === 'HEAD') { res.end(); return; }
        fs.createReadStream(fullTarget, { start, end }).pipe(res);
        return;
      }
    }
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': total,
      'Accept-Ranges': 'bytes'
    });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(fullTarget).pipe(res);
    return;
  }

  // 3. API: Convert WAV to lightweight Studio MP3 using FFmpeg (libmp3lame)
  if (pathname === '/api/audio/convert-to-mp3' && req.method === 'POST') {
    const tempId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const tempWav = path.join(os.tmpdir(), `vietvoice_in_${tempId}.wav`);
    const tempMp3 = path.join(os.tmpdir(), `vietvoice_out_${tempId}.mp3`);

    const validBitrates = ['32k', '48k', '64k', '96k', '128k', '192k'];
    const paramBitrate = parsedUrl.searchParams ? parsedUrl.searchParams.get('bitrate') : null;
    const requestedBitrate = paramBitrate || req.headers['x-audio-bitrate'] || '48k';
    const bitrate = validBitrates.includes(requestedBitrate) ? requestedBitrate : '48k';
    const mp3SampleRate = bitrate === '32k' ? '24000' : (bitrate === '48k' ? '32000' : '48000');

    console.log(`[FFmpeg] Receiving WAV audio for MP3 conversion at ${bitrate} mono (${mp3SampleRate}Hz)...`);
    const fileStream = fs.createWriteStream(tempWav);
    req.pipe(fileStream);

    fileStream.on('finish', () => {
      const ffmpegPath = FFMPEG_BIN;

      const ffmpegArgs = [
        '-y',
        '-i', tempWav,
        '-codec:a', 'libmp3lame',
        '-b:a', bitrate,
        '-ac', '1',
        '-ar', mp3SampleRate,
        tempMp3
      ];

      execFile(ffmpegPath, ffmpegArgs, (err) => {
        if (err) {
          console.error('[FFmpeg] Conversion error:', err);
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ success: false, error: 'Lỗi nén sang định dạng MP3' }));
          fs.unlink(tempWav, () => {});
          return;
        }

        fs.stat(tempMp3, (statErr, stats) => {
          if (statErr) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ success: false, error: 'Không tìm thấy file MP3' }));
            fs.unlink(tempWav, () => {});
            return;
          }

          console.log(`[FFmpeg] MP3 conversion (${bitrate}) successful! Output size: ${(stats.size / 1024 / 1024).toFixed(2)} MB`);

          res.writeHead(200, {
            'Content-Type': 'audio/mpeg',
            'Content-Length': stats.size,
            'X-Audio-Bitrate': bitrate,
            'Content-Disposition': 'attachment; filename="voxly-audiobook.mp3"'
          });

          const readStream = fs.createReadStream(tempMp3);
          readStream.pipe(res);

          readStream.on('close', () => {
            fs.unlink(tempWav, () => {});
            fs.unlink(tempMp3, () => {});
          });
        });
      });
    });

    fileStream.on('error', (err) => {
      console.error('[FFmpeg] Stream error:', err);
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    });
    return;
  }

  // 4. Static Files Delivery (with strict Vault & Source Firewall!)
  let safePath = path.normalize(pathname).replace(/^(\.\.[\/\\])+/, '');
  if (safePath === '/' || safePath === '\\' || safePath === '') safePath = '/index.html';

  const lowerSafe = safePath.replace(/\\/g, '/').toLowerCase();
  if (
    lowerSafe.startsWith('/private_voices') ||
    lowerSafe.startsWith('/license_db') ||
    lowerSafe.startsWith('/dist_customer_package') ||
    lowerSafe.startsWith('/dist-desktop') ||
    lowerSafe.startsWith('/runtime') ||
    lowerSafe.startsWith('/open_models') ||
    lowerSafe.startsWith('/venv') ||
    lowerSafe.startsWith('/.git') ||
    lowerSafe.startsWith('/.env') ||
    lowerSafe.endsWith('.py') ||
    lowerSafe.endsWith('.cjs') ||
    lowerSafe.endsWith('vault.json') ||
    lowerSafe === '/server.js' ||
    lowerSafe === '/license_manager.js' ||
    lowerSafe === '/client_config.json' ||
    lowerSafe === '/package.json'
  ) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('403 Forbidden - Protected Private Resource');
    return;
  }

  const filePath = path.join(APP_DIR, safePath);
  const ext = path.extname(filePath).toLowerCase();

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }

    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const total = stats.size;
    const range = req.headers.range;

    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (match) {
        const start = match[1] ? parseInt(match[1], 10) : 0;
        const end = match[2] ? Math.min(parseInt(match[2], 10), total - 1) : total - 1;
        if (start >= total || start > end) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` });
          res.end();
          return;
        }
        const chunkSize = (end - start) + 1;
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': chunkSize,
          'Content-Type': contentType
        });
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        fs.createReadStream(filePath, { start, end }).pipe(res);
        return;
      }
    }

    const cacheHeader = (ext === '.html' || ext === '.js' || ext === '.css')
      ? 'no-cache, no-store, must-revalidate'
      : 'public, max-age=3600';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': total,
      'Accept-Ranges': 'bytes',
      'Cache-Control': cacheHeader
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    stream.pipe(res);
  });
});

function callFreeDaemonJson(pathStr, method = 'POST', bodyObj = null, extraHeaders = {}, timeoutMs = 6 * 60 * 60 * 1000) {
  const sendOnce = () => new Promise((resolve, reject) => {
    const payloadBuf = bodyObj !== null ? Buffer.from(JSON.stringify(bodyObj), 'utf-8') : null;
    const headers = { ...extraHeaders };
    if (payloadBuf) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = payloadBuf.length;
    }
    const r = http.request({
      hostname: '127.0.0.1',
      port: FREE_DAEMON_PORT,
      path: pathStr,
      method,
      headers,
      timeout: timeoutMs
    }, (resp) => {
      const chunks = [];
      resp.on('data', ch => chunks.push(ch));
      resp.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf-8');
        let parsed = {};
        try { parsed = JSON.parse(raw || '{}'); } catch {}
        resolve({
          ok: resp.statusCode >= 200 && resp.statusCode < 300,
          status: resp.statusCode || 500,
          data: parsed
        });
      });
    });
    r.on('timeout', () => {
      r.destroy(new Error('Quá thời gian xử lý video dài (45 phút)!'));
    });
    r.on('error', err => reject(err));
    if (payloadBuf) r.write(payloadBuf);
    r.end();
  });

  return (async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        return await sendOnce();
      } catch (err) {
        if (err && (err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET') && attempt < 9) {
          await sleep(600);
          continue;
        }
        throw err;
      }
    }
  })();
}

// Disable Node HTTP 5-minute default requestTimeout so 10-30 minute movie dubbing never disconnects!
server.timeout = 0;
server.requestTimeout = 0;
server.headersTimeout = 0;
server.keepAliveTimeout = 600000;

server.listen(PORT, '0.0.0.0', () => {
  console.log(`=======================================================`);
  console.log(`🎙️  Voxly Studio đang chạy tại: http://0.0.0.0:${PORT}`);
  console.log(`🔒 Bảo vệ Giọng Nhân Bản Độc Quyền + 142 Ngôn Ngữ + Dịch Audio/Video AI`);
  console.log(`=======================================================`);
});
