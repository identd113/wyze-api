/**
 * The SDP files ffmpeg reads go in their own folder in the OS temp folder, never in the persist folder the host shares. A leftover
 * from a killed run is removed after an hour; a folder that cannot be made falls back to the OS temp folder.
 */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const capture = require("../src/devices/cameraStreamCapture");

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "wyze-tmpdir-test-"));

test("the video and audio SDP files are written inside the folder the host gave", () => {
  const dir = path.join(scratch(), "tmp");
  capture.setTempDirectory(dir);
  try {
    const video = capture.writeSdpFile(5004, "AAAA,BBBB", 96);
    const audio = capture.writeAudioSdpFile(5006, "PCMU");
    for (const file of [video, audio]) {
      assert.strictEqual(path.dirname(file), dir);
      assert.ok(fs.existsSync(file));
      assert.match(fs.readFileSync(file, "utf8"), /^v=0/);
      fs.unlinkSync(file);
    }
  } finally {
    capture.setTempDirectory(null);
  }
});

test("a stale file from a killed run is removed, a fresh one and other files are kept", () => {
  const dir = scratch();
  const stale = path.join(dir, "wyze-capture-111-aaaaaaaa.sdp");
  const fresh = path.join(dir, "wyze-audio-222-bbbbbbbb.sdp");
  const other = path.join(dir, "keep-me.txt");
  for (const f of [stale, fresh, other]) fs.writeFileSync(f, "x");
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(stale, old, old);
  fs.utimesSync(other, old, old);
  capture.setTempDirectory(dir);
  try {
    assert.ok(!fs.existsSync(stale));
    assert.ok(fs.existsSync(fresh));
    assert.ok(fs.existsSync(other), "only wyze SDP files are touched");
  } finally {
    capture.setTempDirectory(null);
  }
});

test("without a folder, or when it cannot be made, the OS temp folder is used", () => {
  capture.setTempDirectory(null);
  const a = capture.writeSdpFile(5004);
  assert.strictEqual(path.dirname(a), os.tmpdir());
  fs.unlinkSync(a);

  const blocker = path.join(scratch(), "a-file");
  fs.writeFileSync(blocker, "x");
  capture.setTempDirectory(path.join(blocker, "tmp")); // a folder under a file cannot be made
  try {
    const b = capture.writeSdpFile(5004);
    assert.strictEqual(path.dirname(b), os.tmpdir());
    fs.unlinkSync(b);
  } finally {
    capture.setTempDirectory(null);
  }
});

test("a client built with a persistPath keeps its temp files out of it, in the OS temp folder", () => {
  const WyzeAPI = require("../src/index");
  const persist = scratch();
  new WyzeAPI({ username: "u@example.com", password: "p", keyId: "k", apiKey: "a", persistPath: persist });
  try {
    const file = capture.writeSdpFile(5004);
    assert.strictEqual(path.dirname(file), capture.chooseTempDirectory(persist));
    fs.unlinkSync(file);
  } finally {
    capture.setTempDirectory(null);
  }
});

test("clients with different persistPath share one temp folder, outside both", () => {
  const WyzeAPI = require("../src/index");
  const opts = { username: "u@example.com", password: "p", keyId: "k", apiKey: "a" };
  const one = scratch();
  const two = scratch();
  const a = new WyzeAPI({ ...opts, persistPath: one });
  const b = new WyzeAPI({ ...opts, persistPath: two });
  try {
    const expected = capture.chooseTempDirectory(one);
    assert.strictEqual(a.tempDirectory, expected);
    assert.strictEqual(b.tempDirectory, expected);
    assert.deepStrictEqual([fs.readdirSync(one), fs.readdirSync(two)], [[], []], "nothing is made in either persist folder");
    const file = capture.writeSdpFile(5004, null, 96, a.tempDirectory);
    assert.strictEqual(path.dirname(file), expected);
    fs.unlinkSync(file);
  } finally {
    capture.setTempDirectory(null);
  }
});

test("in a Homebridge storage folder (persist next to config.json) the files go in <storage>/wyze-api", () => {
  const storage = scratch();
  fs.mkdirSync(path.join(storage, "persist"));
  fs.writeFileSync(path.join(storage, "config.json"), "{}");
  assert.strictEqual(capture.chooseTempDirectory(path.join(storage, "persist")), path.join(storage, "wyze-api"));
  const WyzeAPI = require("../src/index");
  try {
    const client = new WyzeAPI({ username: "u@example.com", password: "p", keyId: "k", apiKey: "a", persistPath: path.join(storage, "persist") });
    assert.strictEqual(client.tempDirectory, path.join(storage, "wyze-api"));
    assert.deepStrictEqual(fs.readdirSync(path.join(storage, "persist")), [], "nothing is made in persist");
  } finally {
    capture.setTempDirectory(null);
  }
});

test("anywhere else the files go in a per-user folder in the OS temp folder", () => {
  const dir = scratch(); // no config.json beside a folder called persist
  fs.mkdirSync(path.join(dir, "persist"));
  for (const persist of [path.join(dir, "persist"), dir, null]) {
    const chosen = capture.chooseTempDirectory(persist);
    assert.strictEqual(path.dirname(chosen), os.tmpdir());
    assert.match(path.basename(chosen), /^wyze-api-/);
  }
});

test("a temp folder that is a link, or not a folder, is not used", { skip: process.platform === "win32" }, () => {
  const base = scratch();
  const target = path.join(base, "real");
  fs.mkdirSync(target);
  const link = path.join(base, "link");
  fs.symlinkSync(target, link);
  assert.strictEqual(capture.prepareTempDirectory(link), null);
  const file = path.join(base, "file");
  fs.writeFileSync(file, "x");
  assert.strictEqual(capture.prepareTempDirectory(file), null);
});

test("an SDP file is never written over one that is already there", () => {
  const dir = path.join(scratch(), "t");
  capture.setTempDirectory(dir);
  try {
    const file = capture.writeSdpFile(5004);
    assert.strictEqual(fs.statSync(file).mode & 0o077, 0, "only the owner can read it");
    assert.throws(() => fs.writeFileSync(file, "x", { flag: "wx" }), /EEXIST/);
  } finally {
    capture.setTempDirectory(null);
  }
});
