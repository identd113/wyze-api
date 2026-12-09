/**
 * Headless WebRTC frame capture.
 *
 * Negotiates a WebRTC session against a Wyze camera using its Kinesis Video
 * signaling URL, receives the H.264 RTP stream via werift, forwards the
 * packets to a local UDP socket, and pipes that into FFmpeg to extract a
 * single JPEG frame.
 *
 * The ffmpeg binary is provided by the `ffmpeg-static` npm package — no
 * system install needed. Falls back to `ffmpeg` on PATH if ffmpeg-static
 * fails to resolve (e.g., unsupported platform).
 */

const dgram = require("dgram");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { VideoHold } = require("./videoHold");
const { KeyframeTracker } = require("./keyframeTracker");
const nodeCrypto = require("crypto");
const { spawn } = require("child_process");
const WebSocket = require("ws");
const { RTCPeerConnection, RTCRtpCodecParameters, RtpHeader, RtpPacket } = require("werift");
const { RtpReorderBuffer } = require("./rtpReorderBuffer");

// Pin H.264 baseline 3.1 — Wyze rejects VP8/VP9 and werift's defaults include those.
// Built fresh for every session: werift assigns payload types by mutating these
// objects, so sharing one instance made later sessions get different numbers (a
// video payload type of 98 instead of 96 after a stream with audio), and ffmpeg
// ignores packets whose payload type its SDP doesn't name.
const h264Codecs = () => [
  new RTCRtpCodecParameters({
    mimeType: "video/H264",
    clockRate: 90000,
    rtcpFeedback: [
      { type: "nack" },
      { type: "nack", parameter: "pli" },
      { type: "goog-remb" },
    ],
    parameters:
      "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f",
  }),
];

// Accept PCMU (G.711 µ-law, PT 0) and Opus — let the camera pick whichever it supports.
const audioCodecs = () => [
  new RTCRtpCodecParameters({ mimeType: "audio/PCMU", clockRate: 8000, channels: 1 }),
  new RTCRtpCodecParameters({
    mimeType: "audio/opus",
    clockRate: 48000,
    channels: 2,
    parameters: "minptime=10;useinbandfec=1",
  }),
];

let _ffmpegBinaryPath = null;
/**
 * Kills a child process, but only one that really started. A child whose spawn failed (ENOENT) has no pid, and on
 * Node 22 `kill()` on it can still reach the process's own group (pid 0) and SIGKILL the host and everything in it.
 */
function killChild(child, signal = "SIGKILL") {
  if (!child || typeof child.pid !== "number") return false;
  try { return child.kill(signal); } catch (_) { return false; }
}

function resolveFfmpegPath() {
  if (_ffmpegBinaryPath) return _ffmpegBinaryPath;
  try {
    const ffmpegStatic = require("ffmpeg-static");
    if (ffmpegStatic && fs.existsSync(ffmpegStatic)) {
      _ffmpegBinaryPath = ffmpegStatic;
      return _ffmpegBinaryPath;
    }
  } catch (_) { /* fall through */ }
  _ffmpegBinaryPath = "ffmpeg";
  return _ffmpegBinaryPath;
}

// Ports handed out recently. A port is only held by us for the instant we probe
// it; ffmpeg binds it later (a capture waits for the camera's SPS/PPS first, a
// live stream is set up by HomeKit seconds before it starts), so remember what
// we gave out or two requests can be handed the same number.
const _reservedUdpPorts = new Set();
const UDP_PORT_RESERVE_MS = 120_000;

const _bindUdp = (port) => new Promise((resolve) => {
  const sock = dgram.createSocket("udp4");
  sock.once("error", () => { try { sock.close(); } catch (_) {} resolve(null); });
  sock.bind(port, "127.0.0.1", () => resolve(sock));
});
const _closeUdp = (sock) => new Promise((resolve) => sock.close(() => resolve()));

/**
 * Pick a local UDP port for ffmpeg's RTP input. ffmpeg also binds the next port
 * up for RTCP, so both must be free, and neither may belong to another stream.
 */
async function pickFreeUdpPort() {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const rtp = await _bindUdp(0);
    if (!rtp) continue;
    const port = rtp.address().port;
    if (port >= 65535) { await _closeUdp(rtp); continue; } // no room for the RTCP port
    const rtcp = _reservedUdpPorts.has(port) || _reservedUdpPorts.has(port + 1) || _reservedUdpPorts.has(port - 1)
      ? null
      : await _bindUdp(port + 1);
    await _closeUdp(rtp);
    if (!rtcp) continue;
    await _closeUdp(rtcp);
    for (const reserved of [port - 1, port, port + 1]) {
      _reservedUdpPorts.add(reserved);
      setTimeout(() => _reservedUdpPorts.delete(reserved), UDP_PORT_RESERVE_MS).unref();
    }
    return port;
  }
  throw new Error("could not find a free local UDP port pair for ffmpeg");
}

// ---- One WebRTC session per camera, closed cleanly ----------------------------
//
// Wyze cameras (the Doorbell v2 at least) serve a single viewer. A session that
// is closed abruptly, or a new one opened while the old is still closing, leaves
// the camera answering nothing. So: at most one session per camera, a new one
// waits until the previous is fully closed, and a live stream is never
// preempted by a snapshot capture.
const _sessions = new Map(); // key → { kind, close(), done, closing }
const SESSION_SETTLE_MS = 750; // let the camera notice the old viewer is gone
const PEER_CLOSE_TIMEOUT_MS = 3000;
const _sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const _peerCloses = new WeakMap(); // peer connection → its close promise

/**
 * Close the peer connection first (DTLS goodbye), wait for it, then signaling.
 * Safe to call more than once: a peer connection is only closed once.
 */
async function _closePeer(pc, ws) {
  try {
    if (pc) {
      if (!_peerCloses.has(pc)) {
        _peerCloses.set(pc, Promise.race([Promise.resolve(pc.close()), _sleep(PEER_CLOSE_TIMEOUT_MS)]));
      }
      await _peerCloses.get(pc);
    }
  } catch (_) { /* already closed */ }
  try { ws?.close(); } catch (_) {}
}

/**
 * A timeout that can be aborted (so a session that is being closed stops waiting
 * at once instead of running out its clock) and cleared. Its promise already has a
 * handler, so a rejection nobody is awaiting is never an unhandled rejection.
 */
function _makeTimeout(ms, message) {
  let timer;
  let reject;
  const promise = new Promise((_, rej) => {
    reject = rej;
    timer = setTimeout(() => rej(new Error(message)), ms);
  });
  promise.catch(() => {});
  return {
    promise,
    abort: (error) => { clearTimeout(timer); reject(error); },
    clear: () => clearTimeout(timer),
  };
}

/**
 * Claim the camera's single session slot. Resolves to `release()`, which the
 * caller must call once its session is completely closed. `close` is how this
 * session is torn down when something else needs the slot.
 */
/** The kind ("stream" or "capture") of the session open on this camera, or null when the slot is free or closing. */
function _sessionKind(key) {
  const cur = key ? _sessions.get(key) : null;
  return cur && !cur.closing ? cur.kind : null;
}

async function _claimSession(key, kind, close) {
  if (!key) return () => {};
  let waited = false;
  for (;;) {
    const cur = _sessions.get(key);
    if (!cur) break;
    waited = true;
    if (kind === "capture" && cur.kind === "stream" && !cur.closing) {
      throw new Error("camera has a live stream open");
    }
    // A stream replaces whatever is open; a capture waits for another capture.
    if (kind === "stream" && !cur.closing) {
      cur.closing = true;
      Promise.resolve(cur.close()).catch(() => {});
    }
    await cur.done;
  }
  // Record the claim in the same step as finding the slot empty, so waiters woken
  // by the same release can't both take it; the settle delay comes after.
  let release;
  const done = new Promise((r) => { release = r; });
  const entry = { kind, close, done, closing: false };
  _sessions.set(key, entry);
  if (waited) await _sleep(SESSION_SETTLE_MS);
  return () => {
    if (_sessions.get(key) === entry) _sessions.delete(key);
    release();
  };
}

/** Close every open session (used on shutdown). */
async function closeAllSessions() {
  const open = [..._sessions.values()];
  await Promise.all(open.map(async (entry) => {
    entry.closing = true;
    try { await entry.close(); } catch (_) {}
    await Promise.race([entry.done, _sleep(PEER_CLOSE_TIMEOUT_MS + 1000)]);
  }));
}

/** The payload of a serialized RTP packet (past the header, any extension, and padding). */
function rtpPayload(packet) {
  if (!packet || packet.length < 12) return null;
  let offset = 12 + (packet[0] & 0x0f) * 4; // fixed header + CSRC list
  if (packet[0] & 0x10) { // header extension
    if (packet.length < offset + 4) return null;
    offset += 4 + packet.readUInt16BE(offset + 2) * 4;
  }
  let end = packet.length;
  if (packet[0] & 0x20) end -= packet[packet.length - 1]; // padding
  return offset < end ? packet.subarray(offset, end) : null;
}

/**
 * True when an H.264 RTP payload starts a keyframe: an SPS or IDR slice, on its own, inside
 * an aggregate (STAP-A), or as the first fragment (FU-A) of one. Keyframes are big, so the
 * IDR slice is usually fragmented; looking only at whole NAL units would miss them.
 */
function rtpStartsKeyframe(payload) {
  if (!payload || payload.length < 1) return false;
  const type = payload[0] & 0x1f;
  if (type === 5 || type === 7) return true;
  if (type === 24) {
    let i = 1;
    while (i + 3 <= payload.length) {
      const size = payload.readUInt16BE(i);
      const nal = payload[i + 2] & 0x1f;
      if (nal === 5 || nal === 7) return true;
      i += 2 + size;
    }
    return false;
  }
  if (type === 28) {
    if (payload.length < 2) return false;
    const nal = payload[1] & 0x1f;
    return !!(payload[1] & 0x80) && (nal === 5 || nal === 7);
  }
  return false;
}

/** True when an H.264 RTP payload carries (a fragment of) an IDR slice. */
function rtpContainsIdr(payload) {
  if (!payload || payload.length < 1) return false;
  const type = payload[0] & 0x1f;
  if (type === 5) return true;
  if (type === 24) {
    let i = 1;
    while (i + 3 <= payload.length) {
      if ((payload[i + 2] & 0x1f) === 5) return true;
      i += 2 + payload.readUInt16BE(i);
    }
    return false;
  }
  return type === 28 && payload.length >= 2 && (payload[1] & 0x1f) === 5;
}

/** True when an H.264 RTP payload carries an SPS (alone, or inside an aggregate). */
function rtpHasParameterSets(payload) {
  if (!payload || payload.length < 1) return false;
  const type = payload[0] & 0x1f;
  if (type === 7) return true;
  if (type !== 24) return false;
  let i = 1;
  while (i + 3 <= payload.length) {
    if ((payload[i + 2] & 0x1f) === 7) return true;
    i += 2 + payload.readUInt16BE(i);
  }
  return false;
}

/**
 * An RTP packet carrying the camera's SPS and PPS, sequenced just before `firstPacket` and
 * stamped with its timestamp, so a decoder that joins at that keyframe has the parameter sets.
 */
function buildParameterSetPacket(firstPacket, sprop) {
  const [sps, pps] = String(sprop).split(",").map((b64) => Buffer.from(b64, "base64"));
  if (!sps?.length || !pps?.length) return null;
  const header = Buffer.alloc(12);
  header[0] = 0x80;
  header[1] = firstPacket[1] & 0x7f; // payload type, marker clear
  header.writeUInt16BE((firstPacket.readUInt16BE(2) - 1) & 0xffff, 2);
  firstPacket.copy(header, 4, 4, 12); // same timestamp and ssrc
  const sizes = Buffer.alloc(2);
  const body = [Buffer.from([0x78])]; // STAP-A, reference idc 3
  for (const nal of [sps, pps]) {
    sizes.writeUInt16BE(nal.length, 0);
    body.push(Buffer.from(sizes), nal);
  }
  return Buffer.concat([header, ...body]);
}

/** H.264 RTP packets (single NALs, STAP-A, FU-A) as one Annex B byte stream, parameter sets first. */
function annexBFromRtpPackets(packets, sprop = null) {
  const startCode = Buffer.from([0, 0, 0, 1]);
  const parts = [];
  if (sprop) for (const b64 of String(sprop).split(",")) parts.push(startCode, Buffer.from(b64, "base64"));
  let fragments = null;
  for (const packet of packets) {
    const p = rtpPayload(packet);
    if (!p || p.length < 1) continue;
    const type = p[0] & 0x1f;
    if (type >= 1 && type <= 23) {
      parts.push(startCode, p);
    } else if (type === 24) {
      let i = 1;
      while (i + 2 <= p.length) {
        const size = p.readUInt16BE(i);
        i += 2;
        if (i + size > p.length) break;
        parts.push(startCode, p.subarray(i, i + size));
        i += size;
      }
    } else if (type === 28 && p.length >= 2) {
      const header = p[1];
      if (header & 0x80) fragments = [Buffer.from([(p[0] & 0xe0) | (header & 0x1f)])];
      if (fragments) fragments.push(p.subarray(2));
      if ((header & 0x40) && fragments) {
        parts.push(startCode, Buffer.concat(fragments));
        fragments = null;
      }
    }
  }
  return Buffer.concat(parts);
}

/**
 * Turn the packets of one H.264 keyframe into a JPEG with ffmpeg, without a camera. The packets
 * are unpacked into a plain H.264 stream and piped in, so there are no ports or timing to
 * get right. `sprop` is the camera's `<sps>,<pps>` (a later keyframe carries no parameter sets).
 */
async function decodeKeyframe({ packets, sprop = null, timeoutMs = 6000 }) {
  if (!packets?.length) throw new Error("no keyframe to decode");
  const stream = annexBFromRtpPackets(packets, sprop);
  if (stream.length === 0) throw new Error("no keyframe to decode");
  const ffmpeg = spawn(resolveFfmpegPath(), [
    "-loglevel", "error",
    "-f", "h264",
    "-i", "pipe:0",
    "-frames:v", "1",
    "-f", "image2",
    "-c:v", "mjpeg",
    "-q:v", "2",
    "pipe:1",
  ], { stdio: ["pipe", "pipe", "pipe"] });
  const chunks = [];
  const errors = [];
  ffmpeg.stdout.on("data", (c) => chunks.push(c));
  ffmpeg.stderr.on("data", (c) => errors.push(c));
  ffmpeg.stdin.on("error", () => {}); // ffmpeg may stop reading once it has its one picture
  const done = new Promise((resolve, reject) => {
    ffmpeg.once("error", reject);
    ffmpeg.once("close", () => resolve());
  });
  const timer = setTimeout(() => killChild(ffmpeg), timeoutMs);
  try {
    ffmpeg.stdin.end(stream);
    await done;
  } finally {
    clearTimeout(timer);
    killChild(ffmpeg);
  }
  const buffer = Buffer.concat(chunks);
  if (buffer.length === 0) throw new Error(`ffmpeg produced no picture: ${Buffer.concat(errors).toString().trim().slice(0, 200)}`);
  return buffer;
}

// Where the short-lived SDP files for ffmpeg go. The host gives a folder inside its own storage (the Homebridge
// storage folder, through `persistPath`) so nothing is written outside it; without one the OS temp folder is used.
let tempDirectory = null;
const STALE_SDP_MS = 60 * 60 * 1000;

// Make `dir` ready to hold SDP files: create it and remove files a killed run left behind. Returns the folder, or
// null when it cannot be used (the caller then falls back to the OS temp folder).
function prepareTempDirectory(dir) {
  if (!dir) return null;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // In a shared folder such as /tmp someone else may have made it first, or planted a link: use it only when it is a
    // real folder that belongs to this user.
    const info = fs.lstatSync(dir);
    if (!info.isDirectory() || (typeof process.getuid === "function" && info.uid !== process.getuid())) return null;
    if (process.platform !== "win32" && (info.mode & 0o022) !== 0) fs.chmodSync(dir, 0o700); // a folder others can write to is closed
    // A run that was killed leaves its files behind, and unlike /tmp nothing clears this folder.
    for (const name of fs.readdirSync(dir)) {
      if (!/^wyze-(capture|audio)-.*\.sdp$/.test(name)) continue;
      const file = path.join(dir, name);
      try { if (Date.now() - fs.statSync(file).mtimeMs > STALE_SDP_MS) fs.unlinkSync(file); } catch (_) { /* gone already */ }
    }
    return dir;
  } catch (_) {
    return null;
  }
}

// Where a client's SDP files go. A Homebridge host gives `persistPath` as `<storage>/persist`; the files then go in
// `<storage>/wyze-api`, inside the host's own storage and not in `persist`, which other plugins read in full. Any other
// host gets a folder of its own, per user, in the OS temp folder.
function chooseTempDirectory(persistPath) {
  try {
    if (persistPath && path.basename(persistPath) === "persist") {
      const storage = path.dirname(path.resolve(persistPath));
      if (fs.existsSync(path.join(storage, "config.json"))) return path.join(storage, "wyze-api");
    }
  } catch (_) { /* fall through to the OS temp folder */ }
  const user = typeof process.getuid === "function" ? process.getuid() : "user";
  return path.join(os.tmpdir(), `wyze-api-${user}`);
}

// The module-wide default. Each client also passes its own folder to the SDP writers, so two clients with
// different `persistPath` no longer share whichever was created last.
function setTempDirectory(dir) {
  tempDirectory = prepareTempDirectory(dir);
}

// Write an SDP file and return its path. The folder is made again if it has gone (a /tmp cleaner may remove it while a
// long-running host is up), a name that is taken is replaced by a new one, and a folder that still cannot be used falls
// back to the OS temp folder. Each file is created with `wx` and mode 0600, so it never overwrites another file.
function writeTempSdp(prefix, sdp, dir) {
  const folders = [dir || tempDirectory, os.tmpdir()].filter(Boolean);
  let lastError;
  for (const folder of folders) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const file = path.join(folder, `${prefix}-${process.pid}-${nodeCrypto.randomBytes(4).toString("hex")}.sdp`);
      try {
        fs.writeFileSync(file, sdp, { flag: "wx", mode: 0o600 });
        return file;
      } catch (error) {
        lastError = error;
        if (error.code === "ENOENT") {
          try { fs.mkdirSync(folder, { recursive: true, mode: 0o700 }); } catch (_) { break; }
        } else if (error.code !== "EEXIST") {
          break; // not a clash and not a missing folder: try the next folder
        }
      }
    }
  }
  throw lastError;
}

function writeSdpFile(rtpPort, spropParameterSets = null, payloadType = 96, dir = null) {
  // sprop-parameter-sets gives FFmpeg the H.264 SPS/PPS up front. Without it,
  // FFmpeg has to wait for in-band parameter sets — and Wyze cameras often
  // only put them in the WebRTC answer SDP, never in RTP. Result: continuous
  // "non-existing PPS 0 referenced / no frame!" decoding errors.
  const fmtp = spropParameterSets
    ? `a=fmtp:${payloadType} packetization-mode=1;sprop-parameter-sets=${spropParameterSets}\n`
    : `a=fmtp:${payloadType} packetization-mode=1\n`;
  const sdp = `v=0
o=- 0 0 IN IP4 127.0.0.1
s=WyzeCapture
c=IN IP4 127.0.0.1
t=0 0
m=video ${rtpPort} RTP/AVP ${payloadType}
a=rtpmap:${payloadType} H264/90000
${fmtp}`;
  return writeTempSdp("wyze-capture", sdp, dir);
}

/**
 * Pull `sprop-parameter-sets=<base64>,<base64>` out of the H.264 fmtp line
 * in a remote SDP. Returns null if the camera didn't advertise them.
 */
function extractSpropParameterSets(sdp) {
  if (typeof sdp !== "string") return null;
  // Find the H.264 payload type from rtpmap, then look for its fmtp.
  const rtpmapMatch = sdp.match(/a=rtpmap:(\d+)\s+H264\/90000/i);
  if (!rtpmapMatch) return null;
  const pt = rtpmapMatch[1];
  const fmtpRegex = new RegExp(`a=fmtp:${pt}\\s+([^\\r\\n]+)`, "i");
  const fmtpMatch = sdp.match(fmtpRegex);
  if (!fmtpMatch) return null;
  const spropMatch = fmtpMatch[1].match(/sprop-parameter-sets=([^;\s]+)/i);
  return spropMatch ? spropMatch[1] : null;
}

function localIpAddress() {
  for (const iface of Object.values(os.networkInterfaces())) {
    for (const entry of iface) {
      if (!entry.internal && entry.family === "IPv4") return entry.address;
    }
  }
  return "0.0.0.0";
}

// The H.264 parameter sets (SPS/PPS) of each camera, remembered from the last stream or
// picture. Wyze sends them only once, at the start, so a new live stream used to wait for
// them before ffmpeg could start; with them remembered ffmpeg starts at once. They are
// refreshed on every stream, and only change if the camera's video settings change.
// A keyframe older than this is old for a picture: another one is asked for.
const STALE_KEYFRAME_MS = 4000;
// A warm session that keeps receiving P-frames but no new keyframe would hand back one arbitrarily old picture. Past this age
// there is no picture from the warm session at all, and the caller takes a fresh one.
const MAX_WARM_KEYFRAME_AGE_MS = 60_000;
const SPROP_CACHE_TTL_MS = 30 * 60_000;
const spropCache = new Map();
function rememberSprop(key, sprop) {
  if (key && sprop) spropCache.set(key, { sprop, at: Date.now() });
}
function recallSprop(key) {
  const entry = key ? spropCache.get(key) : null;
  if (!entry) return null;
  if (Date.now() - entry.at > SPROP_CACHE_TTL_MS) { spropCache.delete(key); return null; }
  return entry.sprop;
}
function forgetSprop(key) {
  spropCache.delete(key);
}

/**
 * One line saying where the time went before the first picture of a live stream.
 * All times are milliseconds after `marks.startedAt`; a step that never happened shows "-".
 */
function formatStartTiming(marks, extra = {}) {
  const at = (t) => (t ? `${t - marks.startedAt} ms` : "-");
  const parts = [
    `connection info ${at(marks.connectionInfoAt)}${marks.connectionInfoFrom ? ` (${marks.connectionInfoFrom})` : ""}`,
    `signaling open ${at(marks.signalingOpenAt)}`,
    `negotiated ${at(marks.negotiatedAt)}`,
    `parameters ${at(marks.parametersAt)}${marks.parametersFrom ? ` (${marks.parametersFrom})` : ""}`,
    `first keyframe ${at(marks.firstKeyframeAt)}`,
  ];
  if (extra.ffmpegStartedAt) parts.push(`ffmpeg started ${at(extra.ffmpegStartedAt)}`);
  if (extra.releasedAt) parts.push(`first frame handed over ${at(extra.releasedAt)}${extra.hadKeyframe ? "" : " (keyframe not there yet)"}`);
  return `timing: ${parts.join(", ")}`;
}

/**
 * A one-line, credential-free description of the audio section of an SDP answer:
 * the m= port (0 means the camera rejected audio), the direction attribute, and the
 * names of the other attributes. Used to tell "camera refused audio" from "camera
 * accepted it but sent nothing".
 */
function summarizeAudioSection(sdp) {
  if (!sdp) return null;
  let inAudio = false;
  let found = false;
  let port = null;
  let direction = "none";
  const attrs = new Set();
  for (const raw of String(sdp).split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("m=")) {
      inAudio = line.startsWith("m=audio");
      if (inAudio) { found = true; port = line.split(/\s+/)[1]; }
      continue;
    }
    if (!inAudio) continue;
    if (/^a=(sendrecv|sendonly|recvonly|inactive)$/.test(line)) direction = line.slice(2);
    else if (line.startsWith("a=")) attrs.add(line.slice(2).split(/[:\s]/)[0]);
  }
  if (!found) return null;
  return `port=${port} direction=${direction} attributes=${[...attrs].join(",")}`;
}

// Audio SDP accepts both PCMU (PT 0) and Opus (PT 111) so FFmpeg handles either codec.
/**
 * The audio codec the camera negotiated, from its SDP answer:
 * `{ payloadType, name, clockRate, channels, fmtp }`, or null. Wyze cameras
 * answer PCMU/8000 under a dynamic payload type (96), not the static 0, so the
 * SDP given to ffmpeg must name the payload type the camera really uses.
 */
function extractAudioCodec(sdp) {
  if (!sdp) return null;
  let inAudio = false;
  let payloadTypes = [];
  const maps = {};
  const fmtps = {};
  for (const raw of String(sdp).split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("m=")) {
      inAudio = line.startsWith("m=audio");
      if (inAudio) payloadTypes = line.split(/\s+/).slice(3);
      continue;
    }
    if (!inAudio) continue;
    const map = line.match(/^a=rtpmap:(\d+)\s+([^/\s]+)\/(\d+)(?:\/(\d+))?/);
    if (map) maps[map[1]] = { payloadType: Number(map[1]), name: map[2], clockRate: Number(map[3]), channels: map[4] ? Number(map[4]) : 1 };
    const fmtp = line.match(/^a=fmtp:(\d+)\s+(.+)/);
    if (fmtp) fmtps[fmtp[1]] = fmtp[2];
  }
  for (const pt of payloadTypes) {
    if (maps[pt]) return { ...maps[pt], fmtp: fmtps[pt] ?? null };
    if (pt === "0") return { payloadType: 0, name: "PCMU", clockRate: 8000, channels: 1, fmtp: null };
    if (pt === "8") return { payloadType: 8, name: "PCMA", clockRate: 8000, channels: 1, fmtp: null };
  }
  return null;
}

// With `codec` (from extractAudioCodec) the SDP declares exactly what the camera
// sends; without it, both PCMU (PT 0) and Opus (PT 111) are accepted.
function writeAudioSdpFile(rtpPort, codec = null, dir = null) {
  const media = codec
    ? `m=audio ${rtpPort} RTP/AVP ${codec.payloadType}
a=rtpmap:${codec.payloadType} ${codec.name}/${codec.clockRate}${codec.channels > 1 ? `/${codec.channels}` : ""}
${codec.fmtp ? `a=fmtp:${codec.payloadType} ${codec.fmtp}\n` : ""}`
    : `m=audio ${rtpPort} RTP/AVP 0 111
a=rtpmap:0 PCMU/8000
a=rtpmap:111 opus/48000/2
a=fmtp:111 minptime=10;useinbandfec=1
`;
  const sdp = `v=0
o=- 0 0 IN IP4 127.0.0.1
s=WyzeAudio
c=IN IP4 127.0.0.1
t=0 0
${media}`;
  return writeTempSdp("wyze-audio", sdp, dir);
}

/**
 * Extract H.264 NAL units from an RTP payload. Returns an array of Buffer
 * (each Buffer is a complete NAL unit, including its 1-byte NAL header).
 * Handles single-NAL and STAP-A (type 24) packetization. SPS/PPS are tiny
 * and never fragmented in practice, so FU-A reassembly isn't needed here.
 */
function _extractH264Nals(payload) {
  if (!payload || payload.length < 1) return [];
  const nalType = payload[0] & 0x1f;
  if (nalType >= 1 && nalType <= 23) {
    return [payload];
  }
  if (nalType === 24) {
    const out = [];
    let i = 1;
    while (i + 2 <= payload.length) {
      const size = (payload[i] << 8) | payload[i + 1];
      i += 2;
      if (i + size > payload.length) break;
      out.push(payload.slice(i, i + size));
      i += size;
    }
    return out;
  }
  return [];
}

// How long a late audio packet is waited for before silence is played in its place.
const AUDIO_REORDER_WAIT_MS = 80;

/**
 * Send a signaling message in the format the Wyze/Kinesis WebRTC service
 * expects: a JSON envelope with base64-encoded inner payload.
 */
function _sendSignal(ws, action, payload, recipientClientId = "MASTER") {
  if (ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({
    action,
    messagePayload: Buffer.from(JSON.stringify(payload)).toString("base64"),
    recipientClientId,
  }));
}

function _parseSignalMessage(raw) {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    const env = JSON.parse(raw);
    const type = env.messageType || env.action;
    if (!type) return null;
    let payload = null;
    if (env.messagePayload) {
      try {
        payload = JSON.parse(Buffer.from(env.messagePayload, "base64").toString("utf8"));
      } catch (_) { /* keep null */ }
    }
    return { type, payload };
  } catch (_) {
    return null;
  }
}

/**
 * Capture a single JPEG frame from a Wyze camera's WebRTC stream.
 *
 * @param {Object} params
 * @param {string} params.signalingUrl — Kinesis Video signaling URL (signed)
 * @param {Array<{urls:string, username?:string, credential?:string}>} params.iceServers
 * @param {Object} [params.logger] — optional logger with .debug/.warning/.error
 * @param {number} [params.timeoutMs=20000] — overall timeout
 * @returns {Promise<Buffer>} JPEG image bytes
 */
async function captureStreamFrame({
  signalingUrl,
  iceServers,
  logger = null,
  timeoutMs = 20_000,
  sessionKey = null,
}) {
  const log = (level, msg) => {
    if (!logger) return;
    if (typeof logger[level] === "function") logger[level](`[capture] ${msg}`);
  };

  let pc = null;
  let ws = null;
  let pliTimer = null;
  let aborted = false;
  let timeoutCtl = null;
  // Safe to run more than once (a preempting stream runs it, then the finally
  // below does): anything created after the first run is still torn down.
  const cleanup = () => {
    aborted = true;
    timeoutCtl?.abort(new Error("capture ended early: the camera was needed for a live stream"));
    clearInterval(pliTimer);
    return _closePeer(pc, ws);
  };

  const release = await _claimSession(sessionKey, "capture", cleanup);

  try {
    timeoutCtl = _makeTimeout(timeoutMs, `capture timed out after ${timeoutMs}ms`);

    // The picture is made from the first complete keyframe: every packet from its first to its
    // last, none missing. It is collected here and piped to ffmpeg whole, so there is no port or
    // timing to get right. (Handing the packets to ffmpeg over UDP lost the start of the keyframe
    // when ffmpeg was not listening yet, and ffmpeg then hid the hole with grey or green blocks.)
    const keyframes = new KeyframeTracker();
    let settleOutcome;
    const frameOutcome = new Promise((resolve, reject) => { settleOutcome = { resolve, reject }; });
    frameOutcome.catch(() => {}); // may reject before anything is awaiting it
    let capturedSps = null;
    let capturedPps = null;
    let answerSprop = null;
    let videoReceiver = null;
    let videoSsrc = null;
    let decoding = false;
    let done = false;
    const requestKeyframe = () => {
      if (videoReceiver && videoSsrc) videoReceiver.sendRtcpPLI(videoSsrc).catch(() => {});
    };
    // The SPS and PPS the camera actually sent in the stream are what its keyframes need, so they come before the ones in the
    // answer SDP (which can be stale or mismatched, for example after a resolution change) and before what was remembered.
    const currentSprop = () => (capturedSps && capturedPps ? `${capturedSps.toString("base64")},${capturedPps.toString("base64")}` : null)
      || answerSprop
      || recallSprop(sessionKey);
    const decodeLatest = () => {
      if (decoding || done || aborted || !keyframes.latest) return;
      const { packets } = keyframes.latest;
      keyframes.latest = null;
      decoding = true;
      decodeKeyframe({ packets, sprop: currentSprop() }).then((jpeg) => {
        done = true;
        settleOutcome.resolve(jpeg);
      }, (err) => {
        // ffmpeg that cannot start (not found, not executable) will not start for the next keyframe either: fail now with
        // the reason, instead of letting every picture run into "capture timed out".
        if (err && (err.code === "ENOENT" || err.code === "EACCES")) {
          done = true;
          log("error", `ffmpeg cannot run (${err.code}): ${err.message}`);
          settleOutcome.reject(new Error(`ffmpeg cannot run (${err.code}): install ffmpeg or reinstall ffmpeg-static`));
          return;
        }
        // Not fatal: the next complete keyframe is tried (the clock still runs).
        log("debug", `keyframe could not be decoded: ${err.message}`);
      }).finally(() => { decoding = false; });
    };

    pc = new RTCPeerConnection({
      iceServers,
      codecs: { video: h264Codecs() },
    });
    pc.addTransceiver("video", { direction: "recvonly" });

    pc.onTrack.subscribe((track) => {
      log("debug", `track received kind=${track.kind} codec=${track.codec?.name}`);
      videoReceiver = pc.getReceivers().find((r) => r.kind === "video") ?? null;
      videoSsrc = track.ssrc;
      // Some firmwares send P-frames first and ignore the first PLI or two, so
      // keep asking until a whole keyframe has come in.
      requestKeyframe();
      pliTimer = setInterval(() => {
        if (done || aborted) clearInterval(pliTimer);
        else requestKeyframe();
      }, 500);
      track.onReceiveRtp.subscribe((rtp) => {
        if (done || aborted) return;
        const buf = rtp.serialize();
        if (!capturedSps || !capturedPps) {
          for (const nal of _extractH264Nals(rtp.payload)) {
            const t = nal[0] & 0x1f;
            if (t === 7 && !capturedSps) capturedSps = nal;
            else if (t === 8 && !capturedPps) capturedPps = nal;
          }
          if (capturedSps && capturedPps) {
            log("debug", "captured SPS/PPS from RTP");
            rememberSprop(sessionKey, currentSprop());
          }
        }
        keyframes.push(buf, rtp.header.timestamp, rtpStartsKeyframe(rtp.payload), rtpContainsIdr(rtp.payload), Date.now(), rtp.header.sequenceNumber);
        decodeLatest();
      });
    });

    ws = new WebSocket(signalingUrl);
    const remoteAnswered = new Promise((resolve, reject) => {
      const onMsg = async (raw) => {
        const msg = _parseSignalMessage(raw.toString());
        if (!msg) return;
        try {
          if (msg.type === "SDP_ANSWER") {
            await pc.setRemoteDescription(msg.payload);
            log("debug", "applied SDP_ANSWER");
            resolve();
          } else if (msg.type === "ICE_CANDIDATE") {
            await pc.addIceCandidate(msg.payload);
          }
        } catch (err) {
          reject(err);
        }
      };
      ws.on("message", onMsg);
      ws.once("error", reject);
      ws.once("close", (code) => {
        if (code !== 1000) reject(new Error(`signaling WS closed (${code})`));
      });
    });

    remoteAnswered.catch(() => {}); // it can reject before anything awaits it (a closed ws)
    const timeout = timeoutCtl.promise;

    await Promise.race([
      new Promise((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      }),
      timeout,
    ]);
    log("debug", "signaling open, sending offer");
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    _sendSignal(ws, "SDP_OFFER", { type: "offer", sdp: pc.localDescription.sdp });

    pc.onIceCandidate.subscribe((c) => {
      if (c?.candidate) _sendSignal(ws, "ICE_CANDIDATE", c);
    });

    await Promise.race([remoteAnswered, timeout]);
    log("debug", "WebRTC negotiation complete, waiting for a whole keyframe");
    answerSprop = extractSpropParameterSets(pc.remoteDescription?.sdp ?? null);
    if (answerSprop) log("debug", "extracted sprop-parameter-sets from answer SDP");
    const buffer = await Promise.race([frameOutcome, timeout]);
    log("debug", `captured ${buffer.length} bytes`);
    return buffer;
  } finally {
    timeoutCtl?.clear();
    try { await cleanup(); } finally { release(); }
  }
}

/**
 * Establish a long-lived WebRTC connection to a Wyze camera and forward every
 * incoming H.264 RTP packet to `localRtpPort` on 127.0.0.1 via UDP.
 *
 * Returns a `{ stop() }` handle. Call `stop()` to close the WebRTC peer and
 * the forwarding socket.
 *
 * @param {Object} params
 * @param {string} params.signalingUrl
 * @param {Array}  params.iceServers
 * @param {number} params.localRtpPort — UDP port FFmpeg is listening on
 * @param {Object} [params.logger]
 * @param {number} [params.timeoutMs=15000] — signaling negotiation timeout
 * @returns {Promise<{stop:Function}>}
 */
async function _startRtpForwarding({
  signalingUrl,
  iceServers,
  localRtpPort,
  localAudioRtpPort = null,
  logger = null,
  timeoutMs = 15_000,
  onVideoIdle = null,
  videoIdleMs = 10_000,
  sessionKey = null,
  holdVideo = false,
  startedAt = Date.now(),
  connectionInfoAt = null,
  connectionInfoFrom = null,
  onFirstKeyframe = null,
  warm = false,
}, session) {
  const log = (level, msg) => {
    if (!logger) return;
    if (typeof logger[level] === "function") logger[level](`[stream] ${msg}`);
  };
  // When each step of the start happened, for the "timing:" line.
  const marks = { startedAt, connectionInfoAt, connectionInfoFrom, signalingOpenAt: null, negotiatedAt: null, parametersAt: null, parametersFrom: null, firstKeyframeAt: null };

  const videoSock = dgram.createSocket("udp4");
  videoSock.bind(0, "127.0.0.1");

  const audioSock = localAudioRtpPort ? dgram.createSocket("udp4") : null;
  if (audioSock) audioSock.bind(0, "127.0.0.1");

  // With `holdVideo`, video is kept from the first keyframe until the caller has ffmpeg
  // running and calls releaseVideo(); without it, packets go straight to the port.
  const sendVideo = (packet) => { try { videoSock.send(packet, localRtpPort, "127.0.0.1"); } catch (_) {} };
  // A held keyframe may carry no parameter sets of its own (they are sent once, at the start
  // of a stream), so when it does not, the camera's SPS/PPS are put in front of it.
  const parameterSetPrefix = (first) => {
    if (!spropParameterSets || rtpHasParameterSets(rtpPayload(first))) return null;
    return buildParameterSetPacket(first, spropParameterSets);
  };
  let videoHold = holdVideo ? new VideoHold({ send: sendVideo, prefix: parameterSetPrefix }) : null;
  // A warm session is connected before any stream wants it: it drops video and audio, but keeps
  // the latest keyframe (for pictures), until attach() points it at a stream's ports.
  let spropParameterSets = null; // set once negotiated; read when a held keyframe is released
  let attached = !warm;
  const keyframes = warm ? new KeyframeTracker() : null;

  // Until the full closer exists below, closing must still release the sockets
  // (the peer connection constructor can throw).
  session.close = async () => {
    try { videoSock.close(); } catch (_) {}
    try { audioSock?.close(); } catch (_) {}
  };

  // Aborted when the session is closed mid-setup (a stream replacing it, shutdown),
  // so setup stops at once instead of running out its clock.
  const timeoutCtl = _makeTimeout(timeoutMs, `stream negotiation timed out after ${timeoutMs}ms`);

  const codecs = { video: h264Codecs() };
  if (localAudioRtpPort) codecs.audio = audioCodecs();

  const pc = new RTCPeerConnection({ iceServers, codecs });
  pc.addTransceiver("video", { direction: "recvonly" });
  if (localAudioRtpPort) pc.addTransceiver("audio", { direction: "recvonly" });

  let pliTimer = null;
  let videoTrackInfo = null; // { receiver, ssrc } — set on first video track
  let lastVideoRtpAt = 0;
  let idleWatchdog = null;
  let idleFired = false;
  let audioPackets = 0;
  let videoPayloadType = 96; // replaced by what the camera negotiates

  // Audio arrives with no jitter buffer, so late or lost packets reach ffmpeg as holes
  // in the sequence (crackle). This puts them back in order and plays silence for any
  // that never arrive. In-order audio passes straight through with no added delay.
  const audioReorder = audioSock
    ? new RtpReorderBuffer({
        send: (p) => {
          if (!attached || !localAudioRtpPort) return;
          try { audioSock.send(p.serialize(), localAudioRtpPort, "127.0.0.1"); } catch (_) {}
        },
        makePacket: (template, seq, ts, payload) =>
          new RtpPacket(
            new RtpHeader({
              payloadType: template.header.payloadType,
              sequenceNumber: seq,
              timestamp: ts,
              ssrc: template.header.ssrc,
            }),
            payload
          ),
        maxWaitMs: AUDIO_REORDER_WAIT_MS,
      })
    : null;
  let audioTick = null;

  // Everything this forwarder holds is closed through here, whether it stops
  // normally, fails to negotiate, or is preempted: peer connection first
  // (awaited), then signaling, then the local sockets.
  let ws = null;
  let closing = null;
  const closeEverything = () => {
    if (closing) return closing;
    log("debug", "stopping RTP forwarding");
    timeoutCtl.abort(new Error("stream closed while starting"));
    if (pliTimer) { clearInterval(pliTimer); pliTimer = null; }
    if (idleWatchdog) { clearInterval(idleWatchdog); idleWatchdog = null; }
    if (audioTick) { clearInterval(audioTick); audioTick = null; }
    if (audioReorder && audioReorder.stats.received > 0) {
      const a = audioReorder.stats;
      log("debug", `audio: ${a.received} packets, ${a.reordered} arrived out of order, ${a.concealed} filled with silence, ${a.late} too late, ${a.duplicate} duplicate`);
    }
    closing = _closePeer(pc, ws).finally(() => {
      try { videoSock.close(); } catch (_) {}
      try { audioSock?.close(); } catch (_) {}
    });
    return closing;
  };
  session.close = closeEverything;

  // Resolves with `<base64Sps>,<base64Pps>` once both NALs are seen in RTP.
  let capturedSps = null;
  let capturedPps = null;
  let resolveSpropFromRtp;
  const spropFromRtpPromise = new Promise((r) => { resolveSpropFromRtp = r; });

  pc.onTrack.subscribe((track) => {
    log("debug", `forwarding track kind=${track.kind}`);
    if (track.kind === "video") {
      videoTrackInfo = { receiver: pc.getReceivers().find((r) => r.kind === "video"), ssrc: track.ssrc };
      if (track.codec?.payloadType != null) videoPayloadType = track.codec.payloadType;
      // Ask the camera to emit a keyframe immediately so HomeKit doesn't have
      // to wait for the next natural IDR. Keep prodding until we've actually
      // captured SPS+PPS — some firmwares send P-frames first and ignore the
      // first PLI or two.
      const requestPli = () => {
        if (videoTrackInfo?.receiver && videoTrackInfo?.ssrc) {
          videoTrackInfo.receiver.sendRtcpPLI(videoTrackInfo.ssrc).catch(() => {});
        }
      };
      requestPli();
      pliTimer = setInterval(() => {
        if (capturedSps && capturedPps) {
          clearInterval(pliTimer);
          pliTimer = null;
        } else {
          requestPli();
        }
      }, 500);
      track.onReceiveRtp.subscribe((rtp) => {
        lastVideoRtpAt = Date.now();
        // Note keyframes (an SPS or an IDR slice, including a fragmented one): for the timing
        // line, the hold buffer and the warm session's latest-keyframe memory.
        const startsKeyframe = videoHold || keyframes || !marks.firstKeyframeAt ? rtpStartsKeyframe(rtp.payload) : false;
        // Watch for SPS/PPS NAL units so we can build sprop-parameter-sets
        // ourselves when the camera doesn't advertise them in the SDP.
        if (!capturedSps || !capturedPps) {
          for (const nal of _extractH264Nals(rtp.payload)) {
            const t = nal[0] & 0x1f;
            if (t === 7 && !capturedSps) capturedSps = nal;
            else if (t === 8 && !capturedPps) capturedPps = nal;
          }
          if (capturedSps && capturedPps) {
            const sprop = `${capturedSps.toString("base64")},${capturedPps.toString("base64")}`;
            resolveSpropFromRtp(sprop);
          }
        }
        if (startsKeyframe && !marks.firstKeyframeAt) {
          marks.firstKeyframeAt = Date.now();
          marks.keyframeHadParameterSets = rtpHasParameterSets(rtp.payload);
          try { onFirstKeyframe?.(marks.firstKeyframeAt, marks.keyframeHadParameterSets); } catch (_) {}
        }
        const packet = rtp.serialize();
        if (keyframes) keyframes.push(packet, rtp.header.timestamp, startsKeyframe, rtpContainsIdr(rtp.payload), Date.now(), rtp.header.sequenceNumber);
        if (!attached) return;
        if (videoHold) videoHold.push(packet, startsKeyframe);
        else sendVideo(packet);
      });
    } else if (track.kind === "audio" && audioSock) {
      track.onReceiveRtp.subscribe((rtp) => {
        if (!attached) return;
        audioPackets += 1;
        audioReorder.push(rtp, Date.now());
        if (audioReorder.waiting && !audioTick) {
          audioTick = setInterval(() => {
            audioReorder.tick(Date.now());
            if (!audioReorder.waiting) { clearInterval(audioTick); audioTick = null; }
          }, 10);
        }
      });
    }
  });

  ws = new WebSocket(signalingUrl);

  const negotiated = new Promise((resolve, reject) => {
    const onMsg = async (raw) => {
      const msg = _parseSignalMessage(raw.toString());
      if (!msg) return;
      try {
        if (msg.type === "SDP_ANSWER") {
          await pc.setRemoteDescription(msg.payload);
          log("debug", "applied SDP_ANSWER");
          resolve();
        } else if (msg.type === "ICE_CANDIDATE") {
          await pc.addIceCandidate(msg.payload);
        }
      } catch (err) {
        reject(err);
      }
    };
    ws.on("message", onMsg);
    ws.once("error", reject);
    ws.once("close", (code) => {
      if (code !== 1000) reject(new Error(`signaling WS closed unexpectedly (${code})`));
    });
  });

  negotiated.catch(() => {}); // it can reject before anything awaits it (a closed ws)
  const timeout = timeoutCtl.promise;

  await Promise.race([
    new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    }),
    timeout,
  ]);

  log("debug", "signaling open, sending offer");
  marks.signalingOpenAt = Date.now();
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  _sendSignal(ws, "SDP_OFFER", { type: "offer", sdp: pc.localDescription.sdp });

  pc.onIceCandidate.subscribe((c) => {
    if (c?.candidate) _sendSignal(ws, "ICE_CANDIDATE", c);
  });

  await Promise.race([negotiated, timeout]);
  timeoutCtl.clear();
  marks.negotiatedAt = Date.now();
  log("debug", "WebRTC negotiation complete — forwarding RTP");

  // Get SPS/PPS for FFmpeg's H.264 decoder.
  // 1) Prefer the camera's SDP answer.
  // 2) Fall back to capturing them from the live RTP stream — Wyze cameras
  //    in particular often omit them from SDP, so this is the path that
  //    actually works for their hardware.
  spropParameterSets = extractSpropParameterSets(pc.remoteDescription?.sdp ?? null);
  if (spropParameterSets) {
    log("debug", "extracted sprop-parameter-sets from answer SDP");
    marks.parametersFrom = "answer";
  } else {
    const remembered = recallSprop(sessionKey);
    if (remembered) {
      // Start ffmpeg now, without waiting for the camera's first keyframe. The ones
      // that arrive replace the remembered ones, and are carried in the video anyway.
      spropParameterSets = remembered;
      marks.parametersFrom = "remembered";
      log("debug", "using the SPS/PPS remembered for this camera");
      spropFromRtpPromise.then((fresh) => {
        if (!fresh) return;
        if (fresh !== remembered) log("debug", "the camera's SPS/PPS changed since last time (updated)");
        spropParameterSets = fresh; // this session's pictures and a stream that takes it over use the new ones
        rememberSprop(sessionKey, fresh);
      });
    } else {
      log("debug", "no sprop in SDP — capturing SPS/PPS from RTP stream");
      const rtpTimeout = new Promise((res) => setTimeout(() => res(null), 8000));
      spropParameterSets = await Promise.race([spropFromRtpPromise, rtpTimeout]);
      marks.parametersFrom = "from the stream";
      if (spropParameterSets) {
        log("debug", "captured SPS/PPS from RTP");
        rememberSprop(sessionKey, spropParameterSets);
      } else log("warning", "timed out waiting for SPS/PPS — H.264 may not decode");
    }
  }
  marks.parametersAt = Date.now();
  if (closing) throw new Error("stream closed while starting");

  // After ffmpeg comes up, the caller can call requestKeyframe() to force
  // a fresh IDR so decoding starts immediately rather than at the next
  // natural keyframe interval.
  const requestKeyframe = () => {
    if (videoTrackInfo?.receiver && videoTrackInfo?.ssrc) {
      videoTrackInfo.receiver.sendRtcpPLI(videoTrackInfo.ssrc).catch(() => {});
    }
  };

  // Silent-stall watchdog: WebRTC sometimes stops delivering RTP without
  // closing the peer connection. If we go too long with no video packets,
  // notify the caller so it can rebuild the stream.
  const armIdleWatchdog = (callback, idleMs) => {
    if (idleWatchdog) clearInterval(idleWatchdog);
    idleFired = false;
    lastVideoRtpAt = Date.now();
    idleWatchdog = setInterval(() => {
      if (idleFired) return;
      const gap = Date.now() - lastVideoRtpAt;
      if (gap >= idleMs) {
        idleFired = true;
        log("warning", `no video RTP for ${gap}ms — signaling stall`);
        try { callback(); } catch (_) {}
      }
    }, Math.min(2000, idleMs)).unref();
  };
  if (onVideoIdle) armIdleWatchdog(onVideoIdle, videoIdleMs);

  const stop = () => closeEverything();

  const audioCodec = localAudioRtpPort ? extractAudioCodec(pc.remoteDescription?.sdp ?? null) : null;
  // The answer names the codec (PCMU on payload type 96 for Wyze), which is what tells the buffer what silence is.
  if (audioReorder && audioCodec) audioReorder.setCodec(audioCodec);
  if (localAudioRtpPort) {
    log("debug", audioCodec
      ? `audio: ${audioCodec.name}/${audioCodec.clockRate} on payload type ${audioCodec.payloadType}`
      : "audio: no codec found in the SDP answer");
    const audioSection = summarizeAudioSection(pc.remoteDescription?.sdp ?? null);
    if (audioSection) log("debug", `audio section of the camera's answer: ${audioSection}`);
  }

  // audioSeen() is false for a camera that negotiates audio but sends none (microphone off).
  // releaseVideo() hands over the video held while ffmpeg started (see `holdVideo`).
  const releaseVideo = () => (videoHold ? videoHold.release() : { hadKeyframe: true });

  // A warm session is handed to a stream here: video and audio now go to that stream's ports,
  // starting with a keyframe, which the camera is asked for until one arrives.
  const attach = ({ localRtpPort: videoPort, localAudioRtpPort: audioPort = null, onVideoIdle: idleCallback = null, videoIdleMs: idleMs = 10_000, onFirstKeyframe: keyframeCallback = null } = {}) => {
    if (closing) throw new Error("the open connection has already been closed");
    localRtpPort = videoPort;
    localAudioRtpPort = audioPort;
    onFirstKeyframe = keyframeCallback;
    audioPackets = 0;
    const now = Date.now();
    Object.assign(marks, {
      startedAt: now, connectionInfoAt: now, connectionInfoFrom: "already open", signalingOpenAt: now,
      negotiatedAt: now, parametersAt: now, parametersFrom: "already open", firstKeyframeAt: null, keyframeHadParameterSets: null,
    });
    videoHold = new VideoHold({ send: sendVideo, prefix: parameterSetPrefix });
    attached = true;
    if (idleWatchdog) { clearInterval(idleWatchdog); idleWatchdog = null; } // the warm one belonged to the warm pool
    if (idleCallback) armIdleWatchdog(idleCallback, idleMs);
    requestKeyframe();
    let tries = 0;
    const asking = setInterval(() => {
      if (marks.firstKeyframeAt || closing || ++tries > 8) clearInterval(asking);
      else requestKeyframe();
    }, 500);
    asking.unref?.();
  };

  // A picture from the latest keyframe of a warm session, without asking the camera for anything.
  const snapshot = async () => {
    const keyframe = keyframes?.latest;
    if (!keyframe) return null;
    const ageMs = Date.now() - keyframe.at;
    // The camera sends a keyframe every couple of seconds; if the latest is much older, ask for one.
    if (ageMs > STALE_KEYFRAME_MS) requestKeyframe();
    if (ageMs > MAX_WARM_KEYFRAME_AGE_MS) return null;
    return { buffer: await decodeKeyframe({ packets: keyframe.packets, sprop: spropParameterSets }), ageMs };
  };

  return {
    stop, requestKeyframe, releaseVideo, marks, audioCodec, videoPayloadType,
    get spropParameterSets() { return spropParameterSets; },
    audioSeen: () => audioPackets > 0,
    attach, snapshot, isAlive: () => !closing,
  };
}

/**
 * Public entry: claims the camera's single session slot (waiting for any
 * previous session to finish closing), runs the forwarder, and guarantees the
 * session is closed and the slot released on every exit path. `sessionKey` is
 * normally the camera's MAC.
 */
async function startRtpForwarding(params) {
  const session = { close: null };
  let release = () => {};
  const closeAndRelease = async () => {
    try { if (session.close) await session.close(); } finally { release(); }
  };
  release = await _claimSession(params.sessionKey, "stream", closeAndRelease);
  try {
    const handle = await _startRtpForwarding(params, session);
    // The copy must keep following the session's SPS/PPS, which can be replaced after it starts.
    return Object.defineProperty({ ...handle, stop: closeAndRelease }, "spropParameterSets", {
      get: () => handle.spropParameterSets,
      enumerable: true,
      configurable: true,
    });
  } catch (err) {
    await closeAndRelease().catch(() => {});
    throw err;
  }
}

/**
 * Wrap a logger so every line starts with the camera's name, e.g.
 * `Garage: [stream] Reconnecting in 1000ms`. Returns the logger unchanged when there
 * is no logger or no label.
 */
function labelLogger(logger, label) {
  if (!logger || !label) return logger;
  const wrap = (level) =>
    typeof logger[level] === "function"
      ? (msg, ...rest) => logger[level](`${label}: ${msg}`, ...rest)
      : undefined;
  return {
    debug: wrap("debug"),
    info: wrap("info"),
    warn: wrap("warn"),
    warning: wrap("warning"),
    error: wrap("error"),
  };
}

module.exports = {
  labelLogger,
  captureStreamFrame,
  startRtpForwarding,
  closeAllSessions,
  extractAudioCodec,
  summarizeAudioSection,
  decodeKeyframe,
  annexBFromRtpPackets,
  rtpStartsKeyframe,
  rtpContainsIdr,
  rtpHasParameterSets,
  buildParameterSetPacket,
  rtpPayload,
  rememberSprop,
  recallSprop,
  forgetSprop,
  formatStartTiming,
  _claimSession, // exported for tests
  _sessionKind,
  _closePeer, // exported for tests
  _makeTimeout, // exported for tests
  h264Codecs, // exported for tests
  audioCodecs, // exported for tests
  pickFreeUdpPort,
  writeSdpFile,
  setTempDirectory,
  prepareTempDirectory,
  chooseTempDirectory,
  writeAudioSdpFile,
  resolveFfmpegPath,
  killChild,
  localIpAddress,
  extractSpropParameterSets,
};
