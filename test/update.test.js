import { createHash } from 'node:crypto';
import { Version } from '../src/message.js';
import { DEFAULT_FIRMWARE_API_URL, FirmwareApiError, NOT_FOUND_PROBLEM, UpdateTarget } from '../src/update.js';

let passed = 0;
let failed = 0;

function assert(condition, message) {
  if (condition) {
    passed += 1;
    console.log(`PASS: ${message}`);
    return;
  }

  failed += 1;
  console.error(`FAIL: ${message}`);
}

async function assertRejects(promise, predicate, message) {
  try {
    await promise;
    assert(false, message);
  } catch (error) {
    assert(predicate(error), `${message} (${error.message})`);
  }
}

const HOST = '01234567-89ab-4cde-8f01-23456789abcd';

function fakePort() {
  return {
    readable: true,
    writable: true,
    getInfo: () => ({ usbVendorId: 0x303a, usbProductId: 0x1001 }),
  };
}

function fakeSerial(port) {
  return { getPorts: async () => [port] };
}

function fakeHost(version, identifier = HOST) {
  return {
    identifier: () => identifier,
    version: () => Version.parse(version),
  };
}

function fakeRuntime(answer) {
  const runtime = {
    closed: false,
    host: answer,
    async disconnect() {
      runtime.closed = true;
    },
    isConnected: () => !runtime.closed,
  };
  return runtime;
}

// --- A verify attempt that fails closes the connection it opened ---
{
  const port = fakePort();
  const opened = [];
  const target = new UpdateTarget({
    port,
    serial: fakeSerial(port),
    hostIdentifier: HOST,
    runtimeFactory: async () => {
      const first = opened.length === 0;
      const runtime = fakeRuntime(async () => {
        if (first) {
          throw new Error('Request timed out');
        }
        return fakeHost('0.3.0');
      });
      opened.push(runtime);
      return runtime;
    },
  });

  await target.verifyUpdatedHost({ expectedVersion: '0.3.0', intervalMs: 0, refreshIntervalMs: 0 });

  assert(opened.length === 2, 'Verify connects again after a host that did not answer');
  assert(opened[0].closed, 'Verify closes the connection of an attempt that failed');
  assert(!opened[1].closed && target.runtime === opened[1], 'Verify keeps the verified connection open');
}

function verifyTarget(answer) {
  const port = fakePort();
  return new UpdateTarget({
    port,
    serial: fakeSerial(port),
    hostIdentifier: HOST,
    runtimeFactory: async () => fakeRuntime(answer),
  });
}

function verifyOnce(target, expectedVersion, logs = []) {
  return target.verifyUpdatedHost({
    expectedVersion,
    timeoutMs: 0,
    refreshIntervalMs: 0,
    onLog: (line) => logs.push(line),
  });
}

// --- Verify accepts only the version written ---
{
  const logs = [];
  await verifyOnce(verifyTarget(async () => fakeHost('0.3.0')), '0.3.0', logs);
  assert(
    logs.includes(`Verified hostInfo for ${HOST} (version 0.3.0).`),
    'Verify reports the host and the version it came back running',
  );

  await assertRejects(
    verifyOnce(verifyTarget(async () => fakeHost('0.2.3')), '0.3.0'),
    (error) => error.message === 'The host came back running 0.2.3, not 0.3.0.',
    'Verify refuses a host that came back running another version',
  );
  await assertRejects(
    verifyOnce(verifyTarget(async () => fakeHost('0.3.0', '89abcdef-0123-4567-89ab-cdef01234567')), '0.3.0'),
    (error) => error.message === 'Timed out waiting for update verification.',
    'Verify ignores another host on the port',
  );
  await assertRejects(
    verifyOnce(verifyTarget(async () => {
      throw new Error('Request timed out');
    }), '0.3.0'),
    (error) => error.message === 'Timed out waiting for update verification.',
    'Verify times out when the host never answers',
  );
}

const API = 'http://stand-in.test';
const OFFER_PATH = `/hosts/${HOST}/firmware`;
const text = (value) => new TextEncoder().encode(value);
const sha256 = (value) => createHash('sha256').update(text(value)).digest('hex');

// An offer as the API writes one, with members and a method this client does
// not know, and the bytes served for its regions: 0.3.0's app is not the one
// the offer names.
function standInOffer() {
  return {
    versions: [
      {
        version: '0.3.1',
        secure_version: 0,
        href: `${OFFER_PATH}/0.3.1`,
        installs: [
          { method: 'update', slots: [{ offset: 3276800, length: 4 }] },
          {
            method: 'recover',
            regions: [
              { name: 'bootloader', offset: 0, length: 4, sha256: sha256('boot'), href: `${OFFER_PATH}/0.3.1/regions/0x0`, treatment: 'signed' },
              { name: 'app', offset: 0x20000, length: 4, sha256: sha256('app!'), href: `${OFFER_PATH}/0.3.1/regions/0x20000` },
            ],
          },
        ],
      },
      {
        version: '0.3.0',
        secure_version: 0,
        href: `${OFFER_PATH}/0.3.0`,
        installs: [
          {
            method: 'recover',
            regions: [
              { name: 'app', offset: 0x20000, length: 4, sha256: sha256('app!'), href: `${OFFER_PATH}/0.3.0/regions/0x20000` },
            ],
          },
        ],
      },
    ],
    links: { host: `/hosts/${HOST}` },
  };
}

function standInRegions() {
  return {
    [`${OFFER_PATH}/0.3.1/regions/0x0`]: 'boot',
    [`${OFFER_PATH}/0.3.1/regions/0x20000`]: 'app!',
    [`${OFFER_PATH}/0.3.0/regions/0x20000`]: 'app?',
  };
}

// Answers a GET of each path in `routes` with its body, and of any other with
// 404, as `base` would, and records every request.
function standIn(routes, base = API) {
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url, accept: init.headers?.Accept ?? null });
    const path = url.startsWith(base) ? url.slice(base.length) : null;
    const body = path === null ? undefined : routes[path];
    if (body === undefined) {
      return new Response('{"type":"https://api.enody.lighting/problems/not-found","title":"Not found","status":404}', {
        status: 404,
        headers: { 'Content-Type': 'application/problem+json' },
      });
    }
    if (body instanceof Response) {
      return body;
    }
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200 });
  };
  return { fetchImpl, requests, paths: () => requests.map(({ url }) => url.slice(base.length)) };
}

class RecordingFlasher {
  constructor(sessions) {
    this.calls = [];
    sessions.push(this);
  }

  async connect() {
    this.calls.push('connect');
  }

  async flash(payloads, onProgress) {
    this.calls.push(['flash', payloads.map(({ address, data }) => [address, new TextDecoder().decode(data)])]);
    payloads.forEach(({ data }, index) => onProgress?.(index, data.length, data.length));
  }

  async reboot() {
    this.calls.push('reboot');
  }

  async disconnect() {
    this.calls.push('disconnect');
  }
}

// A host on `current` behind a stand-in API, whose port comes back running the
// last version written.
function updateTarget(current, routes, options = {}) {
  const port = fakePort();
  const api = standIn(routes);
  const sessions = [];
  const written = [];
  const target = new UpdateTarget({
    port,
    serial: fakeSerial(port),
    hostIdentifier: HOST,
    hostVersion: current,
    apiUrl: API,
    fetchImpl: api.fetchImpl,
    flasherFactory: () => new RecordingFlasher(sessions),
    runtimeFactory: async () => fakeRuntime(async () => fakeHost(written.at(-1) ?? current)),
    ...options,
  });
  const update = (version, logs = [], progress = []) => target.updateDevice(version, {
    refreshIntervalMs: 0,
    timeoutMs: 0,
    onLog: (line) => {
      logs.push(line);
      const flashing = /^Flashing \d+ payload\(s\) of (.+)\.\.\.$/.exec(line);
      if (flashing) {
        written.push(flashing[1]);
      }
    },
    onProgress: (...event) => progress.push(event),
  });
  return { target, api, sessions, update };
}

function flashed(sessions) {
  return sessions.flatMap((session) => session.calls.filter((call) => call[0] === 'flash').map((call) => call[1]));
}

// --- An offer is read as the contract says ---
{
  const { target, api } = updateTarget('0.2.3', { [OFFER_PATH]: standInOffer() });
  const versions = await target.firmwareVersions();

  assert(versions.map(({ version }) => version).join(',') === '0.3.1,0.3.0', 'The offer lists its versions in its own order');
  assert(versions[0].regions.map(({ offset }) => offset).join(',') === '0,131072', 'A version keeps its recover regions in the listed order');
  assert(versions[1].regions.map(({ offset }) => offset).join(',') === '131072', 'Each version has its own regions');
  assert(Object.keys(versions[0].regions[0]).join(',') === 'name,offset,length,sha256,href', 'A region keeps only the members the contract names');
  assert(api.requests.length === 1 && api.requests[0].url === `${API}${OFFER_PATH}`, 'The offer is fetched from /hosts/{host}/firmware');
  assert(api.requests[0].accept === 'application/json', 'The offer is fetched with Accept: application/json');

  await target.availableFirmware();
  assert(api.requests.length === 1, 'One target reads the offer once');
}

// --- An install downloads only as offered, and writes only what it checked ---
{
  const routes = { [OFFER_PATH]: standInOffer(), ...standInRegions() };
  const logs = [];
  const progress = [];
  const { api, sessions, update } = updateTarget('0.3.0', routes);
  await update('0.3.1', logs, progress);

  assert(
    JSON.stringify(flashed(sessions)) === JSON.stringify([[[0, 'boot'], [0x20000, 'app!']]]),
    'The recover regions are written at their offsets, in the listed order, in one session',
  );
  assert(sessions[0].calls.join(' ').startsWith('connect flash'), 'The write goes through the ROM bootloader session');
  assert(
    api.paths().join(' ') === [OFFER_PATH, `${OFFER_PATH}/0.3.1/regions/0x0`, `${OFFER_PATH}/0.3.1/regions/0x20000`].join(' '),
    'Only the offer and the hrefs it gives are fetched',
  );
  assert(api.requests.slice(1).every(({ accept }) => accept === 'application/octet-stream'), 'Regions are fetched as application/octet-stream');
  for (const line of [
    'Downloading firmware version 0.3.1...',
    '  Downloading bootloader (4 bytes at offset 0x0)...',
    '  Downloading app (4 bytes at offset 0x20000)...',
    'Flashing 2 payload(s) of 0.3.1...',
    'Flash complete. Verifying 0.3.1...',
    `Verified hostInfo for ${HOST} (version 0.3.1).`,
  ]) {
    assert(logs.includes(line), `The update says "${line.trim()}"`);
  }
  assert(JSON.stringify(progress) === '[[0,4,4],[1,4,4]]', 'Progress counts the regions written');
}

// --- A region that is not the bytes the offer names is never written ---
{
  const routes = { [OFFER_PATH]: standInOffer(), ...standInRegions() };
  const changed = updateTarget('0.2.3', routes);
  await assertRejects(
    changed.update('0.3.0'),
    (error) => error.message === `Region app SHA-256 mismatch: expected ${sha256('app!')}, got ${sha256('app?')}`,
    'A region whose SHA-256 differs from the offer is refused',
  );
  assert(changed.sessions.length === 0, 'Nothing is written when a region fails its check');

  const short = updateTarget('0.3.0', { ...routes, [`${OFFER_PATH}/0.3.1/regions/0x20000`]: 'app' });
  await assertRejects(
    short.update('0.3.1'),
    (error) => error.message === 'Region app size mismatch: expected 4 bytes, got 3',
    'A region whose length differs from the offer is refused',
  );
  assert(short.sessions.length === 0, 'Nothing is written when a later region fails its check');
}

// --- The gate entry of a Space manifest is never installable ---
{
  // The first entry of a gated Space manifest, as older clients read it.
  const gatedManifest = [
    {
      version: '0.3.0',
      payload: [{
        offset: 0,
        length: 0,
        sha256: '0'.repeat(64),
        data: '\n\n====\nSTOP: firmware 0.3.0 and later need a newer enody CLI.\n====\nNothing was written to the lamp',
      }],
    },
    { version: '0.2.3', payload: [{ data: 'firmware-0.2.3.bin', length: 4, offset: 0x20000, sha256: sha256('app!') }] },
  ];

  const space = updateTarget('0.2.3', { [OFFER_PATH]: gatedManifest });
  await assertRejects(
    space.update('0.3.0'),
    (error) => error.message === `Failed to read the firmware offered at ${OFFER_PATH}`,
    'A Space manifest is not read as an offer',
  );
  assert(space.sessions.length === 0, 'Nothing is written from a Space manifest');

  const gateShaped = updateTarget('0.2.3', { [OFFER_PATH]: { versions: gatedManifest } });
  await assertRejects(
    gateShaped.target.firmwareVersions(),
    (error) => error.message === `Failed to read the firmware offered at ${OFFER_PATH}`,
    'A gate entry inside an offer makes the offer unreadable',
  );

  const port = fakePort();
  const api = standIn({ [OFFER_PATH]: standInOffer() }, DEFAULT_FIRMWARE_API_URL);
  const target = new UpdateTarget({ port, hostIdentifier: HOST, hostVersion: '0.2.3', fetchImpl: api.fetchImpl });
  await target.availableFirmware();
  assert(DEFAULT_FIRMWARE_API_URL === 'https://api.enody.lighting', 'Firmware comes from api.enody.lighting by default');
  assert(api.requests.every(({ url }) => url.startsWith('https://api.enody.lighting/')), 'The default target never asks the Space manifests');
}

// --- A recovery reboot closes the runtime and reboots through the target's flasher ---
{
  const runtime = fakeRuntime(async () => fakeHost('0.3.0'));
  const { target, sessions } = updateTarget('0.3.0', {}, { runtime });
  await target.rebootDevice({ refreshIntervalMs: 0 });
  assert(runtime.closed, 'A recovery reboot closes the runtime connection first');
  const calls = sessions.map((session) => session.calls.join(','));
  assert(calls.join(' | ') === 'connect,reboot,disconnect', `A recovery reboot connects, reboots and disconnects the target's flasher (${calls.join(' | ')})`);

  const aborted = new AbortController();
  aborted.abort();
  await assertRejects(
    target.rebootDevice({ signal: aborted.signal }),
    (error) => error.name === 'AbortError',
    'An aborted recovery reboot fails as aborted',
  );
  assert(sessions.length === 1, 'An aborted recovery reboot opens no flasher');
}

// --- Refusals leave the host as it is ---
{
  const offer = standInOffer();
  const cases = [
    ['an unknown host', {}, '0.3.1', `Failed to fetch ${API}${OFFER_PATH}: 404`],
    ['a rate limit', { [OFFER_PATH]: new Response('', { status: 429, headers: { 'Retry-After': '60' } }) }, '0.3.1', `Failed to fetch ${API}${OFFER_PATH}: 429, retry in 60 s`],
    ['an origin that could not answer', { [OFFER_PATH]: new Response('', { status: 503, headers: { 'Retry-After': '5' } }) }, '0.3.1', `Failed to fetch ${API}${OFFER_PATH}: 503, retry in 5 s`],
    ['an answer that is not JSON', { [OFFER_PATH]: '<html>' }, '0.3.1', `Failed to read the firmware offered at ${OFFER_PATH}`],
    ['an empty offer', { [OFFER_PATH]: { versions: [] } }, '0.3.1', 'Version 0.3.1 not found'],
    ['a version not offered', { [OFFER_PATH]: offer }, '0.3.2', 'Version 0.3.2 not found'],
    ['a version that is not major.minor.patch', { [OFFER_PATH]: { versions: [{ version: 'latest', installs: [] }] } }, 'latest', 'Version latest is not major.minor.patch'],
    ['a version without a recover install', { [OFFER_PATH]: { versions: [{ version: '0.3.1', installs: [{ method: 'update' }] }] } }, '0.3.1', '0.3.1 has no recover install.'],
    ['a version without installs', { [OFFER_PATH]: { versions: [{ version: '0.3.1' }] } }, '0.3.1', `Failed to read the firmware offered at ${OFFER_PATH}`],
    ['an install without a method', { [OFFER_PATH]: { versions: [{ version: '0.3.1', installs: [{ regions: [] }] }] } }, '0.3.1', `Failed to read the firmware offered at ${OFFER_PATH}`],
    ['a region with an offset that is not a u32', { [OFFER_PATH]: { versions: [{ version: '0.3.1', installs: [{ method: 'recover', regions: [{ name: 'app', offset: '0x20000', length: 4, sha256: sha256('app!'), href: '/x' }] }] }] } }, '0.3.1', `Failed to read the firmware offered at ${OFFER_PATH}`],
    ['a region that does not answer', { [OFFER_PATH]: offer }, '0.3.1', `Failed to fetch ${API}${OFFER_PATH}/0.3.1/regions/0x0: 404`],
  ];

  for (const [name, routes, version, message] of cases) {
    const { sessions, update } = updateTarget('0.3.0', routes);
    await assertRejects(update(version), (error) => error.message === message, `The update refuses ${name}`);
    assert(sessions.length === 0, `Nothing is written for ${name}`);
  }

  const unreachable = updateTarget('0.3.0', {}, {
    fetchImpl: async () => {
      throw new TypeError('Failed to fetch');
    },
  });
  await assertRejects(
    unreachable.update('0.3.1'),
    (error) => error.message === `Failed to fetch ${API}${OFFER_PATH}`,
    'The update refuses an API it cannot reach',
  );
  assert(unreachable.sessions.length === 0, 'Nothing is written when the API cannot be reached');
}

// --- A refusal names its problem type and how long to wait ---
{
  const answers = [
    ['an unknown host', undefined, 404, NOT_FOUND_PROBLEM, null],
    ['a rate limit', new Response('', { status: 429, headers: { 'Retry-After': '60' } }), 429, null, 60],
    ['an origin that could not answer', new Response('', { status: 503, headers: { 'Retry-After': '5' } }), 503, null, 5],
    ['a problem with a charset', new Response('{"type":"https://api.enody.lighting/problems/other"}', {
      status: 404,
      headers: { 'Content-Type': 'Application/Problem+JSON; charset=utf-8' },
    }), 404, 'https://api.enody.lighting/problems/other', null],
    ['a page from the edge', new Response('{"type":"page"}', { status: 404, headers: { 'Content-Type': 'text/html' } }), 404, null, null],
    ['a problem without a type', new Response('{"title":"Not found"}', {
      status: 404,
      headers: { 'Content-Type': 'application/problem+json' },
    }), 404, null, null],
    ['a wait given as a date', new Response('', { status: 503, headers: { 'Retry-After': 'Wed, 21 Oct 2026 07:28:00 GMT' } }), 503, null, null],
  ];

  for (const [name, answer, status, problemType, retryAfter] of answers) {
    const { target } = updateTarget('0.3.0', answer === undefined ? {} : { [OFFER_PATH]: answer });
    await assertRejects(
      target.firmwareVersions(),
      (error) => error instanceof FirmwareApiError
        && error.status === status
        && error.problemType === problemType
        && error.retryAfter === retryAfter,
      `The answer to ${name} reads as ${status}, problem ${problemType}, retry after ${retryAfter}`,
    );
  }
}

// --- Versions a host cannot report are not listed ---
{
  const { target } = updateTarget('0.2.3', {
    [OFFER_PATH]: { versions: ['0.3.0', 'latest', '0.3.1', '0.2.5', '1.0', '+0.3.2'].map((version) => ({ version, installs: [] })) },
  });

  assert((await target.availableFirmware()).join(',') === '+0.3.2,0.3.1,0.3.0,0.2.5', 'Offered versions are listed newest first, without names a host cannot report');
  assert(await target.updateAvailable(), 'An update is available from a host below the newest offered version');

  const current = updateTarget('0.3.97', { [OFFER_PATH]: { versions: [{ version: '0.3.1', installs: [] }] } });
  assert(!(await current.target.updateAvailable()), 'No update is available to a host past every offered version');

  const empty = updateTarget('0.2.3', { [OFFER_PATH]: { versions: [] } });
  assert((await empty.target.availableFirmware()).length === 0, 'An empty offer lists nothing');
  assert(!(await empty.target.updateAvailable()), 'An empty offer has no update');
}

// An offer of `versions`, each with one app region, and the region bytes.
function offerOf(versions) {
  const href = (version) => `${OFFER_PATH}/${version}/regions/0x20000`;
  const app = (version) => `app-${version}`;
  return {
    [OFFER_PATH]: {
      versions: versions.map((version) => ({
        version,
        installs: [{
          method: 'recover',
          regions: [{ name: 'app', offset: 0x20000, length: app(version).length, sha256: sha256(app(version)), href: href(version) }],
        }],
      })),
    },
    ...Object.fromEntries(versions.map((version) => [href(version), app(version)])),
  };
}

// --- The recommended version never takes a host back ---
{
  const routes = offerOf(['0.3.0', '0.3.1', '0.2.5']);
  const recommended = (current) => updateTarget(current, routes).target.recommendedFirmware();

  assert(await recommended('0.3.0') === '0.3.1', 'The newest offered version is recommended to a host below it');
  assert(await recommended('0.2.3') === '0.3.1', 'The newest offered version is recommended to a host on older firmware');
  assert(await recommended('0.3.1') === null, 'Nothing is recommended to a host on the newest offered version');
  assert(await recommended('0.3.97') === null, 'Nothing is recommended to a host past every offered version');
  assert(await updateTarget(null, routes).target.recommendedFirmware() === '0.3.1', 'A host of unknown version is recommended the newest offered version');
  assert(await updateTarget('0.2.3', offerOf([])).target.recommendedFirmware() === null, 'Nothing is recommended from an empty offer');
}

// --- Any offered version can be asked for ---
{
  const { sessions, update } = updateTarget('0.3.97', offerOf(['0.3.0', '0.3.1', '0.2.5']));
  await update('0.3.0');

  assert(
    JSON.stringify(flashed(sessions)) === JSON.stringify([[[0x20000, 'app-0.3.0']]]),
    'An offered version older than the host runs is written when asked for',
  );
}

// --- A host below 0.3.0 goes through 0.3.0 first ---
{
  const planned = async (current, versions, selected) => {
    try {
      const plan = await updateTarget(current, offerOf(versions)).target.updatePlan(selected);
      return plan.map(({ version }) => version).join(',');
    } catch (error) {
      return null;
    }
  };

  const versions = ['0.3.1', '0.3.0', '0.2.5'];
  assert(await planned('0.2.5', versions, '0.3.1') === '0.3.0,0.3.1', 'A host below 0.3.0 asked for a later version takes 0.3.0 first');
  assert(await planned('0.2.5', versions, '0.3.0') === '0.3.0', 'A host below 0.3.0 asked for 0.3.0 takes it once');
  assert(await planned('0.3.0', versions, '0.3.1') === '0.3.1', 'A host on 0.3.0 takes a later version directly');
  assert(await planned('0.2.4', versions, '0.2.5') === '0.2.5', 'A host that stays below 0.3.0 takes the version directly');

  const withoutMinimum = ['0.3.1', '0.2.5', 'latest'];
  assert(await planned('0.2.5', withoutMinimum, '0.3.1') === null, 'A host below 0.3.0 takes nothing when 0.3.0 is not offered');
  assert(await planned('0.3.0', withoutMinimum, '0.3.1') === '0.3.1', 'A host on 0.3.0 does not need 0.3.0 offered');
  assert(await planned('0.3.0', withoutMinimum, 'latest') === null, 'A version a host cannot report is never planned');

  const { api, sessions, update } = updateTarget('0.2.5', offerOf(withoutMinimum));
  await assertRejects(
    update('0.3.1'),
    (error) => error.message === 'Firmware 0.2.5 needs 0.3.0 first, which is not offered.',
    'The update says 0.3.0 is needed and not offered',
  );
  assert(sessions.length === 0 && api.requests.length === 1, 'Nothing is downloaded or written without 0.3.0');
}

// --- Both versions are downloaded and checked before either is written ---
{
  const logs = [];
  const progress = [];
  const { sessions, update } = updateTarget('0.2.3', offerOf(['0.3.1', '0.3.0']));
  await update('0.3.1', logs, progress);

  assert(
    JSON.stringify(flashed(sessions)) === JSON.stringify([[[0x20000, 'app-0.3.0']], [[0x20000, 'app-0.3.1']]]),
    '0.3.0 is written before the version asked for, each in its own session',
  );
  assert(
    logs.filter((line) => /^(Firmware|Downloading firmware|Flashing|Verified)/.test(line)).join('|') === [
      'Firmware 0.2.3 goes through 0.3.0 first, which moves its settings.',
      'Downloading firmware version 0.3.0...',
      'Downloading firmware version 0.3.1...',
      'Flashing 1 payload(s) of 0.3.0...',
      `Verified hostInfo for ${HOST} (version 0.3.0).`,
      'Flashing 1 payload(s) of 0.3.1...',
      `Verified hostInfo for ${HOST} (version 0.3.1).`,
    ].join('|'),
    'Both versions are downloaded first, and the second is written once the host runs 0.3.0',
  );
  assert(JSON.stringify(progress) === '[[0,9,9],[1,9,9]]', 'Progress counts the regions of both versions in turn');

  const routes = offerOf(['0.3.1', '0.3.0']);
  routes[`${OFFER_PATH}/0.3.1/regions/0x20000`] = 'app-0.3.?';
  const changed = updateTarget('0.2.3', routes);
  await assertRejects(changed.update('0.3.1'), (error) => error.message.startsWith('Region app SHA-256 mismatch'), 'A bad region of the version asked for is refused');
  assert(changed.sessions.length === 0, 'Not even 0.3.0 is written when the version after it fails its check');
}

// --- A host that does not come back on 0.3.0 never gets the second write ---
{
  const { sessions, update } = updateTarget('0.2.3', offerOf(['0.3.1', '0.3.0']), {
    runtimeFactory: async () => fakeRuntime(async () => fakeHost('0.2.3')),
  });
  await assertRejects(
    update('0.3.1'),
    (error) => error.message === 'The host came back running 0.2.3, not 0.3.0.',
    'The update fails when the host does not come back on 0.3.0',
  );
  assert(flashed(sessions).length === 1, 'The version asked for is not written over a host that missed 0.3.0');
}

console.log(`\nResults: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
