/**
 * Fixes from the beta.5 review: the 48-hour refresh timer cannot end the process, a failed request's error does not
 * carry the tokens, redaction covers header names and JSON inside strings, the SDP writer survives a folder that
 * vanished or a name that is taken, the scan cache stays out of the shared persist folder, and the npm package ships
 * the folder the scripts load from.
 */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const util = require("util");

const WyzeAPI = require("../src/index");
const capture = require("../src/devices/cameraStreamCapture");
const { sanitizeLogMessage, hideRequestSecrets } = require("../src/util/security");

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "wyze-beta5-"));
const opts = { username: "u@example.com", password: "p", keyId: "k", apiKey: "a" };

test("a scheduled refresh that fails is logged, not an unhandled rejection", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const client = new WyzeAPI({ ...opts, persistPath: scratch(), refreshTokenTimerEnabled: true });
  const errors = [];
  client.log = { ...client.log, error: (m) => errors.push(m) };
  client.refreshToken = async () => { throw new Error("no network"); };
  let unhandled = null;
  const onUnhandled = (reason) => { unhandled = reason; };
  process.once("unhandledRejection", onUnhandled);
  t.mock.timers.tick(172800 * 1000);
  await new Promise((resolve) => setImmediate(resolve));
  process.removeListener("unhandledRejection", onUnhandled);
  clearInterval(client._refreshTokenInterval);
  assert.strictEqual(unhandled, null);
  assert.ok(errors.some((m) => /Scheduled token refresh failed: no network/.test(m)), errors.join("|"));
});

test("the request is hidden from a failed request's error but stays readable", () => {
  const error = Object.assign(new Error("Request failed with status code 400"), {
    config: { url: "app/x", data: { access_token: "SECRET-TOKEN" }, headers: { apikey: "SECRET-KEY" } },
    request: { _header: "apikey: SECRET-KEY" },
  });
  error.response = { status: 500, request: error.request, config: error.config };
  hideRequestSecrets(error);
  const shown = util.inspect(error, { depth: 5 }) + JSON.stringify(error, Object.getOwnPropertyNames(error)) + JSON.stringify(error.config);
  assert.ok(!shown.includes("SECRET-TOKEN") && !shown.includes("SECRET-KEY"), shown);
  assert.strictEqual(error.config.data.access_token, "SECRET-TOKEN", "code can still read it");
  assert.strictEqual(error.config.url, "app/x");
});

test("redaction covers x-api-key headers and a key inside a JSON string", () => {
  for (const line of [
    `headers: {"x-api-key":"SECRET-ONE"}`,
    `x-api-key: SECRET-ONE`,
    `body \\"access_token\\":\\"SECRET-ONE\\" end`,
    `{"keyId":"SECRET-ONE"}`,
  ]) assert.ok(!sanitizeLogMessage(line).includes("SECRET-ONE"), sanitizeLogMessage(line));
  assert.match(sanitizeLogMessage(`{"nickname":"Garage"}`), /Garage/, "ordinary values stay");
});

test("an SDP file is written again after its folder vanished, and a name that is taken is not overwritten", () => {
  const dir = path.join(scratch(), "gone");
  capture.setTempDirectory(dir);
  try {
    fs.rmSync(dir, { recursive: true });
    const file = capture.writeSdpFile(5004, null, 96, dir);
    assert.strictEqual(path.dirname(file), dir);
    assert.ok(fs.existsSync(file));
    const other = capture.writeAudioSdpFile(5006, null, dir);
    assert.notStrictEqual(file, other);
    assert.match(fs.readFileSync(file, "utf8"), /^v=0/, "the first file is untouched by the second write");
  } finally {
    capture.setTempDirectory(null);
  }
});

test("a folder that cannot be used falls back to the OS temp folder instead of throwing", () => {
  const blocker = path.join(scratch(), "file");
  fs.writeFileSync(blocker, "x");
  const file = capture.writeSdpFile(5004, null, 96, path.join(blocker, "sub")); // a folder under a file cannot be made
  try {
    assert.strictEqual(path.dirname(file), os.tmpdir());
  } finally {
    fs.unlinkSync(file);
  }
});

test("the camera test page keeps its scan cache in the client's own folder, not in persistPath", () => {
  const source = fs.readFileSync(path.join(__dirname, "../src/web/cameraTestServer.js"), "utf8");
  assert.ok(!/client\.persistPath/.test(source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")), "persistPath is not used in the code");
  assert.match(source, /client\.tempDirectory/);
});

test("the npm package ships scripts/lib, which the shipped scripts load from", () => {
  const pkg = require("../package.json");
  assert.ok(pkg.files.includes("scripts/lib"));
  const lib = path.join(__dirname, "../scripts/lib");
  for (const script of fs.readdirSync(path.join(__dirname, "../scripts")).filter((f) => f.endsWith(".js"))) {
    const code = fs.readFileSync(path.join(__dirname, "../scripts", script), "utf8");
    for (const [, rel] of code.matchAll(/require\("\.\/lib\/([^"]+)"\)/g)) {
      assert.ok(fs.existsSync(path.join(lib, rel.endsWith(".js") ? rel : `${rel}.js`)), `${script} needs lib/${rel}`);
    }
  }
});

test("a temp folder that others can write to is closed to them", { skip: process.platform === "win32" }, () => {
  const dir = path.join(scratch(), "open");
  fs.mkdirSync(dir, { mode: 0o777 });
  fs.chmodSync(dir, 0o777);
  assert.strictEqual(capture.prepareTempDirectory(dir), dir);
  assert.strictEqual(fs.statSync(dir).mode & 0o022, 0);
});
