/**
 * Checks the codec against bytes that enody-rs 0.3.0 serialized: every command and event, with
 * the values below, as listed in `fixtures/protocol-0.3.0.tsv` (kind, name, subject, hex).
 *
 * Run with: node test/reference.test.js
 */

import { readFileSync } from 'node:fs';
import { PostcardEncoder } from '../src/postcard.js';
import { frameBytes } from '../src/framing.js';
import {
  Commands,
  Configuration,
  Flux,
  Network,
  NetworkCredentials,
  NetworkInterface,
  Subjects,
  Transition,
  Version,
  decodeMessage,
  describeCommand,
  eventSubject,
} from '../src/message.js';

let passed = 0;
let failed = 0;

function check(condition, label, detail = '') {
  if (condition) {
    passed++;
  } else {
    failed++;
    console.error(`FAIL: ${label}${detail ? `\n  ${detail}` : ''}`);
  }
}

const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex) => Uint8Array.from(hex.match(/../g), (pair) => Number.parseInt(pair, 16));

function plain(value) {
  if (value instanceof Uint8Array) return toHex(value);
  if (value instanceof Version) return value.toString();
  if (Array.isArray(value)) return value.map(plain);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, plain(entry)]));
  }
  return value;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]));
}

const reference = readFileSync(new URL('./fixtures/protocol-0.3.0.tsv', import.meta.url), 'utf8')
  .trim()
  .split('\n')
  .map((line) => {
    const [kind, name, subject, hex] = line.split('\t');
    return { kind, name, subject, hex };
  });

// Host Info is the one command every firmware version answers, so its framed bytes never change.
{
  const ones = new Uint8Array(16).fill(0x01);
  const enc = new PostcardEncoder();
  enc.enumVariant(0);
  enc.uuid(ones);
  enc.option(null);
  enc.option(null);
  for (const byte of Commands.hostInfo()) enc.buf.push(byte);
  check(
    toHex(frameBytes(enc.result())) === '02001010010101010101010101010101010101010000010003',
    'framed Host Info',
  );
}

const SETTING_KEY = 'dev.enody.configuration-presets';
const fixtureState = { configuration: Configuration.blackbody(2700), flux: Flux.relative(0.5) };
const sourceState = { configuration: Configuration.spectral(), flux: Flux.relative(0.75) };

const commands = {
  hostInfo: Commands.hostInfo(),
  hostFixtureCount: Commands.hostFixtureCount(),
  hostFixtureInfo: Commands.hostFixtureInfo(2),
  hostNetworkInterfaceCount: Commands.hostNetworkInterfaceCount(),
  hostNetworkInterfaceInfo: Commands.hostNetworkInterfaceInfo(1),
  hostNetworkScan: Commands.hostNetworkScan(NetworkInterface.Wifi, [Network.wifi()]),
  hostNetworkJoin: Commands.hostNetworkJoin(
    NetworkInterface.Wifi,
    Network.wifi({ ssid: 'lab' }),
    NetworkCredentials.wifiPassword('not-a-real-password'),
  ),
  runtimeInfo: Commands.runtimeInfo(),
  runtimeHost: Commands.runtimeHost(),
  runtimeEnvironmentCount: Commands.runtimeEnvironmentCount(),
  runtimeEnvironmentInfo: Commands.runtimeEnvironmentInfo(3),
  runtimeSettingGet: Commands.runtimeSettingGet(SETTING_KEY),
  runtimeSettingSet: Commands.runtimeSettingSet(SETTING_KEY, new Uint8Array([1, 2, 3])),
  runtimeSettingDelete: Commands.runtimeSettingDelete(SETTING_KEY),
  runtimeSettingReset: Commands.runtimeSettingReset(),
  runtimeTokenGenerate: Commands.runtimeTokenGenerate(),
  runtimeTokenRevoke: Commands.runtimeTokenRevoke('key-1'),
  runtimeTokenRevokeAll: Commands.runtimeTokenRevokeAll(),
  runtimeSubscriptionCount: Commands.runtimeSubscriptionCount(),
  runtimeSubscriptionInfo: Commands.runtimeSubscriptionInfo(0),
  runtimeSubscriptionAdd: Commands.runtimeSubscriptionAdd(Subjects.internal),
  runtimeSubscriptionRemove: Commands.runtimeSubscriptionRemove(Subjects.gestures),
  runtimeSubscriptionClear: Commands.runtimeSubscriptionClear(),
  environmentInfo: Commands.environmentInfo(),
  environmentDisplay: Commands.environmentDisplay(Configuration.blackbody(2700), Flux.relative(0.5)),
  environmentRuntimeCount: Commands.environmentRuntimeCount(),
  environmentRuntimeInfo: Commands.environmentRuntimeInfo(1),
  environmentFixtureCount: Commands.environmentFixtureCount(),
  environmentFixtureInfo: Commands.environmentFixtureInfo(1),
  fixtureInfo: Commands.fixtureInfo(),
  fixtureDisplay: Commands.fixtureDisplay(Configuration.chromatic(0.3127, 0.329), Flux.relative(1)),
  fixtureSourceCount: Commands.fixtureSourceCount(),
  fixtureSourceInfo: Commands.fixtureSourceInfo(0),
  fixtureState: Commands.fixtureState(),
  fixtureTransition: Commands.fixtureTransition(Transition.linear(fixtureState, 1500)),
  sourceInfo: Commands.sourceInfo(),
  sourceDisplay: Commands.sourceDisplay(Configuration.manual(), Flux.relative(0.25)),
  sourceEmitterCount: Commands.sourceEmitterCount(),
  sourceEmitterInfo: Commands.sourceEmitterInfo(4),
  sourceState: Commands.sourceState(),
  sourceTransition: Commands.sourceTransition(Transition.linear(sourceState, 250)),
  emitterInfo: Commands.emitterInfo(),
  emitterFluxSet: Commands.emitterFluxSet(Flux.relative(0.125)),
  emitterSpectralDataInfo: Commands.emitterSpectralDataInfo(),
  emitterSpectralDataSample: Commands.emitterSpectralDataSample(7),
  emitterSpectralDataSampleBatch: Commands.emitterSpectralDataSampleBatch(32, 64),
  emitterState: Commands.emitterState(),
};

const id = (value) => value.toString(16).padStart(32, '0');
const relative = (value) => ({ type: 0, value });
const host = (event) => ({ type: 'host', event });
const network = (event) => host({ type: 'network', event });
const runtime = (event) => ({ type: 'runtime', event });
const setting = (event) => runtime({ type: 'setting', event });
const token = (event) => runtime({ type: 'token', event });
const subscription = (event) => runtime({ type: 'subscription', event });
const gesture = (event) => runtime({ type: 'gesture', event });
const environment = (event) => ({ type: 'environment', event });
const fixture = (event) => ({ type: 'fixture', event });
const source = (event) => ({ type: 'source', event });
const emitter = (event) => ({ type: 'emitter', event });
const spectralData = (event) => emitter({ type: 'spectralData', event });

const wifi = (fields) => ({
  type: 0,
  network: { ssid: null, bssid: null, channel: null, rssi: null, auth: null, ...fields },
});
const fixtureStateValue = { configuration: { type: 1, kelvin: 2700 }, flux: relative(0.5) };
const fixtureTransitionValue = { target: fixtureStateValue, method: { type: 0, durationMs: 1500 } };
const sourceStateValue = { configuration: { type: 3 }, flux: relative(0.75) };
const sourceTransitionValue = { target: sourceStateValue, method: { type: 0, durationMs: 250 } };
const emitterInfoValue = { identifier: id(0x44), fluxRange: { start: relative(0), end: relative(1) } };

const events = {
  errorDebug: { type: 'error', error: { type: 1, name: 'Debug', message: 'bad' } },
  errorUsb: { type: 'error', error: { type: 3, name: 'USB' } },
  errorCanceled: { type: 'error', error: { type: 11, name: 'Canceled' } },
  errorOutdated: { type: 'error', error: { type: 12, name: 'Outdated', version: '0.2.3' } },
  errorTokenLimit: { type: 'error', error: { type: 13, name: 'TokenLimit' } },
  internal: { type: 'internal' },
  hostInfo: host({ type: 'info', info: { version: '0.3.0', identifier: id(0x55) } }),
  hostFixtureCount: host({ type: 'fixture', event: { type: 'count', count: 1 } }),
  hostFixtureInfo: host({ type: 'fixture', event: { type: 'info', info: { identifier: id(0x77) } } }),
  hostNetworkInterfaceCount: network({ type: 'interface', event: { type: 'count', count: 3 } }),
  hostNetworkInterfaceInfo: network({ type: 'interface', event: { type: 'info', info: { interface: 2 } } }),
  hostNetworkScanStart: network({ type: 'scanStart', filters: [wifi({})] }),
  hostNetworkScanComplete: network({
    type: 'scanComplete',
    networks: [wifi({ ssid: 'lab', bssid: '010203040506', channel: 6, rssi: -40, auth: 2 })],
  }),
  hostNetworkJoinStart: network({ type: 'joinStart', network: wifi({ ssid: 'lab' }) }),
  hostNetworkJoinComplete: network({ type: 'joinComplete', network: wifi({ ssid: 'lab' }) }),
  runtimeInfo: runtime({ type: 'info', info: { version: '0.3.1', identifier: id(0x66) } }),
  runtimeLog: runtime({ type: 'log', log: { level: 1, levelName: 'Warn', output: 'hot' } }),
  runtimeHost: runtime({ type: 'host', info: { version: '0.3.0', identifier: id(0x55) } }),
  runtimeEnvironmentCount: runtime({ type: 'environment', event: { type: 'count', count: 0 } }),
  runtimeEnvironmentInfo: runtime({
    type: 'environment',
    event: { type: 'info', info: { identifier: id(0x88) } },
  }),
  runtimeSettingGetPublic: setting({ type: 'get', key: SETTING_KEY, setting: { type: 'public', bytes: '010203' } }),
  runtimeSettingGetMissing: setting({ type: 'get', key: SETTING_KEY, setting: { type: 'missing' } }),
  runtimeSettingGetPrivate: setting({ type: 'get', key: SETTING_KEY, setting: { type: 'private' } }),
  runtimeSettingSet: setting({ type: 'set', key: SETTING_KEY }),
  runtimeSettingDelete: setting({ type: 'delete', key: SETTING_KEY }),
  runtimeSettingReset: setting({ type: 'reset' }),
  runtimeTokenGenerateStart: token({ type: 'generateStart' }),
  runtimeTokenGenerateApproval: token({ type: 'generateApproval', method: 'touch' }),
  runtimeTokenGenerated: token({
    type: 'generated',
    token: { hostId: id(0x55), keyId: 'key-1', data: '09090909' },
  }),
  runtimeTokenRevoked: token({ type: 'revoked', keyId: 'key-1' }),
  runtimeTokenRevokedAll: token({ type: 'revokedAll' }),
  runtimeSubscriptionCount: subscription({ type: 'count', count: 2 }),
  runtimeSubscriptionInfo: subscription({ type: 'info', filter: Subjects.fixtureState }),
  runtimeSubscriptionAdd: subscription({ type: 'add', filter: Subjects.internal }),
  runtimeSubscriptionRemove: subscription({ type: 'remove', filter: Subjects.gestures }),
  runtimeSubscriptionClear: subscription({ type: 'clear' }),
  runtimeGestureTap: gesture({ type: 'tap', taps: 2 }),
  runtimeGestureHold: gesture({ type: 'hold', taps: 1 }),
  runtimeGestureHoldEnd: gesture({ type: 'holdEnd' }),
  environmentInfo: environment({ type: 'info', info: { identifier: id(0x88) } }),
  environmentDisplay: environment({ type: 'display', configuration: { type: 0 }, flux: relative(1) }),
  environmentRuntimeCount: environment({ type: 'runtime', event: { type: 'count', count: 1 } }),
  environmentRuntimeInfo: environment({
    type: 'runtime',
    event: { type: 'info', info: { version: '0.3.1', identifier: id(0x66) } },
  }),
  environmentFixtureCount: environment({ type: 'fixture', event: { type: 'count', count: 1 } }),
  environmentFixtureInfo: environment({
    type: 'fixture',
    event: { type: 'info', info: { identifier: id(0x77) }, index: 7 },
  }),
  fixtureInfo: fixture({ type: 'info', info: { identifier: id(0x77) } }),
  fixtureDisplay: fixture({ type: 'display', configuration: { type: 1, kelvin: 3000 }, flux: relative(0.5) }),
  fixtureSourceCount: fixture({ type: 'source', event: { type: 'count', count: 2 } }),
  fixtureSourceInfo: fixture({ type: 'source', event: { type: 'info', info: { identifier: id(0x99) } } }),
  fixtureState: fixture({ type: 'state', state: fixtureStateValue }),
  fixtureTransitionStart: fixture({
    type: 'transitionStart',
    state: fixtureStateValue,
    transition: fixtureTransitionValue,
  }),
  fixtureTransitionEnd: fixture({
    type: 'transitionEnd',
    transition: fixtureTransitionValue,
    state: fixtureStateValue,
  }),
  sourceInfo: source({ type: 'info', info: { identifier: id(0x99) } }),
  sourceDisplay: source({ type: 'display', configuration: { type: 4 }, flux: relative(0.25) }),
  sourceEmitterCount: source({ type: 'emitter', event: { type: 'count', count: 9 } }),
  sourceEmitterInfo: source({ type: 'emitter', event: { type: 'info', info: emitterInfoValue } }),
  sourceState: source({ type: 'state', state: sourceStateValue }),
  sourceTransitionStart: source({
    type: 'transitionStart',
    state: sourceStateValue,
    transition: sourceTransitionValue,
  }),
  sourceTransitionEnd: source({
    type: 'transitionEnd',
    transition: sourceTransitionValue,
    state: sourceStateValue,
  }),
  emitterInfo: emitter({ type: 'info', info: emitterInfoValue }),
  emitterFluxSet: emitter({ type: 'fluxSet', flux: relative(0.5) }),
  emitterSpectralDataInfo: spectralData({
    type: 'info',
    info: { identifier: id(0x44), domain: { start: 380, end: 780 }, sampleCount: 401 },
  }),
  emitterSpectralDataSample: spectralData({ type: 'sample', sample: { wavelength: 380, measurement: 0.25 } }),
  emitterSpectralDataSampleBatch: spectralData({
    type: 'sampleBatch',
    samples: [{ wavelength: 381, measurement: 0.5 }, { wavelength: 382, measurement: 0.75 }],
  }),
  emitterState: emitter({ type: 'state', state: { flux: 0.75 } }),
};

const seen = new Set();
for (const { kind, name, subject, hex } of reference) {
  seen.add(`${kind}:${name}`);
  if (kind === 'command') {
    const bytes = commands[name];
    check(bytes !== undefined, `command ${name} has a builder`);
    if (bytes === undefined) continue;
    check(toHex(bytes) === hex, `command ${name} bytes`, `expected ${hex}, got ${toHex(bytes)}`);
    const description = describeCommand(bytes);
    check(description.subject === subject, `command ${name} subject`, `got ${description.subject}`);
    check(description.error === undefined && description.remainingBytes === undefined, `command ${name} describes fully`);
    continue;
  }

  const expected = events[name];
  check(expected !== undefined, `event ${name} has an expected value`);
  if (expected === undefined) continue;
  let message;
  try {
    message = decodeMessage(frameBytes(fromHex(hex)));
  } catch (error) {
    check(false, `event ${name} decodes`, error.message);
    continue;
  }
  check(
    deepEqual(plain([message.identifier, message.context, message.resource]), [id(0x11), id(0x22), id(0x33)]),
    `event ${name} identifiers`,
  );
  const decoded = plain(message.event);
  check(deepEqual(decoded, expected), `event ${name} value`, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(decoded)}`);
  check(eventSubject(message.event) === subject, `event ${name} subject`, `got ${eventSubject(message.event)}`);
}

for (const name of Object.keys(commands)) check(seen.has(`command:${name}`), `command ${name} is in the reference`);
for (const name of Object.keys(events)) check(seen.has(`event:${name}`), `event ${name} is in the reference`);

console.log(`\nResults: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
