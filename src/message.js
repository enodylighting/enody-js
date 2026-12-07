/**
 * Enody protocol message types and serialization.
 *
 * Mirrors the enums and structs of enody-rs 0.3.0 (`src/message.rs`, `src/subject.rs` and the
 * `Error` enum in `src/lib.rs`) with postcard encoding and matching variant indices.
 */

import { PostcardEncoder, PostcardDecoder, uuidV4 } from './postcard.js';
import { frameBytes, unframeBytes } from './framing.js';

// --- Configuration types ---

export const ConfigurationType = {
  Flux: 0,
  Blackbody: 1,
  Chromatic: 2,
  Spectral: 3,
  Manual: 4,
};

export class Configuration {
  static flux() {
    return { type: ConfigurationType.Flux };
  }

  static blackbody(kelvin) {
    return { type: ConfigurationType.Blackbody, kelvin };
  }

  static chromatic(x, y = null) {
    if (typeof x === 'object' && x !== null) {
      return {
        type: ConfigurationType.Chromatic,
        x: x.x,
        y: x.y,
      };
    }

    return { type: ConfigurationType.Chromatic, x, y };
  }

  static spectral() {
    return { type: ConfigurationType.Spectral };
  }

  static manual() {
    return { type: ConfigurationType.Manual };
  }
}

export function encodeConfiguration(enc, config) {
  enc.enumVariant(config.type);
  switch (config.type) {
    case ConfigurationType.Blackbody:
      enc.f32(config.kelvin);
      break;
    case ConfigurationType.Chromatic:
      enc.f32(config.x);
      enc.f32(config.y);
      break;
    // Flux, Spectral, Manual have no payload
  }
}

export function decodeConfiguration(dec) {
  const type = dec.enumVariant();
  switch (type) {
    case ConfigurationType.Blackbody:
      return { type, kelvin: dec.f32() };
    case ConfigurationType.Chromatic:
      return { type, x: dec.f32(), y: dec.f32() };
    default:
      return { type };
  }
}

export function encodeConfigurationList(enc, configurations) {
  enc.varint(configurations.length);
  for (const configuration of configurations) {
    encodeConfiguration(enc, configuration);
  }
}

export function decodeConfigurationList(dec) {
  const count = dec.varint();
  const configurations = [];
  for (let index = 0; index < count; index += 1) {
    configurations.push(decodeConfiguration(dec));
  }
  return configurations;
}

// --- Flux ---

export const FluxType = { Relative: 0 };

export class Flux {
  static relative(value) {
    return { type: FluxType.Relative, value };
  }
}

export function encodeFlux(enc, flux) {
  enc.enumVariant(FluxType.Relative);
  enc.f32(flux.value);
}

export function decodeFlux(dec) {
  const variant = dec.enumVariant();
  if (variant === FluxType.Relative) {
    return { type: FluxType.Relative, value: dec.f32() };
  }
  throw new Error(`Unknown Flux variant: ${variant}`);
}

// --- Version ---

export class Version {
  constructor(major = 0, minor = 0, patch = 0) {
    this.major = major;
    this.minor = minor;
    this.patch = patch;
  }

  static parse(value) {
    if (value instanceof Version) {
      return value;
    }

    if (typeof value === 'object' && value !== null) {
      return new Version(value.major ?? 0, value.minor ?? 0, value.patch ?? 0);
    }

    const parts = String(value).split('.');
    if (parts.length !== 3) {
      throw new Error(`Invalid version string: ${value}`);
    }

    return new Version(
      Number.parseInt(parts[0], 10),
      Number.parseInt(parts[1], 10),
      Number.parseInt(parts[2], 10),
    );
  }

  compare(other) {
    const candidate = Version.parse(other);

    if (this.major !== candidate.major) {
      return this.major - candidate.major;
    }
    if (this.minor !== candidate.minor) {
      return this.minor - candidate.minor;
    }
    return this.patch - candidate.patch;
  }

  toString() {
    return `${this.major}.${this.minor}.${this.patch}`;
  }
}

export function compareVersions(a, b) {
  return Version.parse(a).compare(b);
}

export function decodeVersion(dec) {
  return new Version(dec.u8(), dec.u8(), dec.u16());
}


export const FIRMWARE_VERSION_MIN = Object.freeze(new Version(0, 3, 0));

// --- Info structs ---

function decodeVersionedInfo(dec) {
  return {
    version: decodeVersion(dec),
    identifier: dec.uuid(),
  };
}

function decodeIdentifierInfo(dec) {
  return { identifier: dec.uuid() };
}

function decodeRange(dec, decodeBound) {
  return { start: decodeBound(dec), end: decodeBound(dec) };
}

function decodeEmitterInfo(dec) {
  return {
    identifier: dec.uuid(),
    fluxRange: decodeRange(dec, decodeFlux),
  };
}

function decodeSpectralDataInfo(dec) {
  return {
    identifier: dec.uuid(),
    domain: decodeRange(dec, (decoder) => decoder.f32()),
    sampleCount: dec.u32(),
  };
}

function decodeSpectralSample(dec) {
  return {
    wavelength: dec.f32(),
    measurement: dec.f32(),
  };
}

function decodeSpectralSampleList(dec) {
  const count = dec.varint();
  const samples = [];
  for (let index = 0; index < count; index += 1) {
    samples.push(decodeSpectralSample(dec));
  }
  return samples;
}

// --- LogEvent ---

// serde writes a unit variant's index, not its discriminant, so `LogLevel::Error = 1` is 0 on the
// wire.
export const LogLevelNames = ['Error', 'Warn', 'Info', 'Debug', 'Trace'];

function decodeLogEvent(dec) {
  const level = dec.enumVariant();
  const output = dec.string();
  return { level, levelName: LogLevelNames[level] ?? `LogLevel(${level})`, output };
}

// --- Sensor data streams ---

export const SENSOR_DATA_STREAMS_KEY = 'dev.enody.sensor-data-streams';

export const SensorStream = {
  FDC1004: 0,
};

// Sensor data is an enody-internal event that enody-rs leaves as a bare `Event::Internal`:
// `InternalEvent::SensorData` and `SensorDataEvent::FDC1004` in enody-internal's message.rs.
const INTERNAL_EVENT_SENSOR_DATA_VARIANT = 10;
const SENSOR_DATA_EVENT_FDC1004_VARIANT = 0;

export function encodeSensorStreams(enc, streams) {
  enc.varint(streams.length);
  for (const stream of streams) {
    enc.enumVariant(stream);
  }
}

export function decodeSensorStreams(dec) {
  const count = dec.varint();
  const streams = [];
  for (let index = 0; index < count; index += 1) {
    streams.push(dec.enumVariant());
  }
  return streams;
}

function decodeSensorSampleBatch(dec) {
  const count = dec.varint();
  const samples = [];
  for (let index = 0; index < count; index += 1) {
    samples.push(dec.f32());
  }
  return samples;
}

function decodeSensorDataEvent(dec) {
  const stream = dec.enumVariant();
  if (stream === SENSOR_DATA_EVENT_FDC1004_VARIANT) {
    return { stream: SensorStream.FDC1004, samples: decodeSensorSampleBatch(dec) };
  }
  return { stream };
}

// --- Network setup ---

export const NETWORK_SCAN_FILTER_MAX_LEN = 4;
export const NETWORK_SCAN_RESULT_MAX_LEN = 16;
export const WIFI_SSID_MAX_LEN = 32;
export const WIFI_PASSWORD_MAX_LEN = 64;

export const NetworkType = {
  Wifi: 0,
};

export const NetworkCredentialsType = {
  None: 0,
  Wifi: 1,
};

export const WifiAuth = {
  Unknown: 0,
  Open: 1,
  Secured: 2,
};

export const WifiAuthNames = ['Unknown', 'Open', 'Secured'];

export const WifiCredentialsType = {
  Password: 0,
};

const utf8 = new TextEncoder();

function assertMaxLength(value, maxLength, label) {
  if (utf8.encode(String(value)).length > maxLength) {
    throw new RangeError(`${label} must be ${maxLength} bytes or fewer`);
  }
}

function encodeByteArrayOption(enc, value, length) {
  enc.option(value, (encoder, bytes) => {
    if (bytes.length !== length) {
      throw new Error(`Expected ${length} bytes`);
    }
    for (const byte of bytes) {
      encoder.u8(byte);
    }
  });
}

function decodeByteArrayOption(dec, length) {
  return dec.option((decoder) => {
    const bytes = new Uint8Array(length);
    for (let index = 0; index < length; index += 1) {
      bytes[index] = decoder.u8();
    }
    return bytes;
  });
}

export class Network {
  static wifi(options = {}) {
    return {
      type: NetworkType.Wifi,
      network: WifiNetwork.from(options),
    };
  }
}

export class NetworkCredentials {
  static none() {
    return { type: NetworkCredentialsType.None };
  }

  static wifiPassword(password) {
    assertMaxLength(password, WIFI_PASSWORD_MAX_LEN, 'WiFi password');
    return {
      type: NetworkCredentialsType.Wifi,
      credentials: {
        type: WifiCredentialsType.Password,
        password,
      },
    };
  }
}

export class WifiNetwork {
  static from(options = {}) {
    const ssid = options.ssid ?? null;
    if (ssid !== null) {
      assertMaxLength(ssid, WIFI_SSID_MAX_LEN, 'WiFi SSID');
    }

    return {
      ssid,
      bssid: options.bssid ?? null,
      channel: options.channel ?? null,
      rssi: options.rssi ?? null,
      auth: options.auth ?? null,
    };
  }
}

export function wifiAuthName(auth) {
  return WifiAuthNames[auth] ?? `WifiAuth(${auth})`;
}

export function encodeWifiNetwork(enc, network) {
  const value = WifiNetwork.from(network);
  enc.option(value.ssid, (encoder, ssid) => encoder.string(ssid));
  encodeByteArrayOption(enc, value.bssid, 6);
  enc.option(value.channel, (encoder, channel) => encoder.u8(channel));
  enc.option(value.rssi, (encoder, rssi) => encoder.i8(rssi));
  enc.option(value.auth, (encoder, auth) => encoder.enumVariant(auth));
}

export function decodeWifiNetwork(dec) {
  return {
    ssid: dec.option((decoder) => decoder.string()),
    bssid: decodeByteArrayOption(dec, 6),
    channel: dec.option((decoder) => decoder.u8()),
    rssi: dec.option((decoder) => decoder.i8()),
    auth: dec.option((decoder) => decoder.enumVariant()),
  };
}

export function encodeNetwork(enc, network) {
  enc.enumVariant(network.type);
  switch (network.type) {
    case NetworkType.Wifi:
      encodeWifiNetwork(enc, network.network ?? network.wifi ?? network);
      break;
    default:
      throw new Error(`Unknown Network variant: ${network.type}`);
  }
}

export function decodeNetwork(dec) {
  const type = dec.enumVariant();
  switch (type) {
    case NetworkType.Wifi:
      return { type, network: decodeWifiNetwork(dec) };
    default:
      throw new Error(`Unknown Network variant: ${type}`);
  }
}

export function encodeNetworkList(enc, networks) {
  enc.varint(networks.length);
  for (const network of networks) {
    encodeNetwork(enc, network);
  }
}

export function decodeNetworkList(dec) {
  const count = dec.varint();
  const networks = [];
  for (let index = 0; index < count; index += 1) {
    networks.push(decodeNetwork(dec));
  }
  return networks;
}

export function encodeNetworkCredentials(enc, credentials) {
  enc.enumVariant(credentials.type);
  switch (credentials.type) {
    case NetworkCredentialsType.None:
      break;
    case NetworkCredentialsType.Wifi:
      enc.enumVariant(credentials.credentials.type);
      if (credentials.credentials.type === WifiCredentialsType.Password) {
        assertMaxLength(credentials.credentials.password, WIFI_PASSWORD_MAX_LEN, 'WiFi password');
        enc.string(credentials.credentials.password);
      } else {
        throw new Error(`Unknown WifiCredentials variant: ${credentials.credentials.type}`);
      }
      break;
    default:
      throw new Error(`Unknown NetworkCredentials variant: ${credentials.type}`);
  }
}

export function decodeNetworkCredentials(dec) {
  const type = dec.enumVariant();
  switch (type) {
    case NetworkCredentialsType.None:
      return { type };
    case NetworkCredentialsType.Wifi: {
      const credentialType = dec.enumVariant();
      if (credentialType === WifiCredentialsType.Password) {
        return {
          type,
          credentials: {
            type: credentialType,
            password: dec.string(),
          },
        };
      }
      throw new Error(`Unknown WifiCredentials variant: ${credentialType}`);
    }
    default:
      throw new Error(`Unknown NetworkCredentials variant: ${type}`);
  }
}

export function encodeToken(enc, token) {
  enc.uuid(token.hostId ?? token.host_id);
  enc.string(token.keyId ?? token.key_id);
  enc.bytes(token.data);
}

export function decodeToken(dec) {
  return {
    hostId: dec.uuid(),
    keyId: dec.string(),
    data: dec.bytes(),
  };
}


// --- Settings, tokens, interfaces and subscriptions ---

export const SETTING_KEY_MAX_LEN = 64;
export const SETTING_VALUE_MAX_LEN = 128;
export const TOKEN_STRING_MAX_LEN = 64;
export const SUBJECT_MAX_LEN = 56;

export const StoredSettingType = {
  Missing: 0,
  Public: 1,
  Private: 2,
};

export const NetworkInterface = {
  Usb: 0,
  Wifi: 1,
  Bluetooth: 2,
};

export const NetworkInterfaceNames = ['Usb', 'Wifi', 'Bluetooth'];

function networkInterfaceName(networkInterface) {
  return NetworkInterfaceNames[networkInterface] ?? `NetworkInterface(${networkInterface})`;
}

function encodeBoundedString(enc, value, maxLength, label) {
  assertMaxLength(value, maxLength, label);
  enc.string(value);
}

function encodeSettingValue(enc, value) {
  if (value.length > SETTING_VALUE_MAX_LEN) {
    throw new RangeError(`A setting value must be ${SETTING_VALUE_MAX_LEN} bytes or fewer`);
  }
  enc.bytes(value);
}

function encodeBoundedList(enc, items, maxLength, label, encodeItems) {
  if (items.length > maxLength) {
    throw new RangeError(`${label} must hold ${maxLength} or fewer`);
  }
  encodeItems(enc, items);
}

// --- Subjects ---

export const EVENT_SUBJECT = 'dev.enody.event';
export const COMMAND_SUBJECT = 'dev.enody.command';

/** The subjects firmware pushes to a subscriber, as filters. */
export const Subjects = Object.freeze({
  internal: 'dev.enody.event.internal',
  fixtureState: 'dev.enody.event.fixture.state',
  gestures: 'dev.enody.event.runtime.gesture.>',
});

function subjectToken(name) {
  return name.replace(/[A-Z]/g, (letter, offset) => `${offset > 0 ? '-' : ''}${letter.toLowerCase()}`);
}

/** The subject of a decoded event, such as `dev.enody.event.host.fixture.count`. */
export function eventSubject(event) {
  const tokens = [EVENT_SUBJECT];
  for (let level = event; level; level = level.event) {
    tokens.push(subjectToken(level.type));
  }
  return tokens.join('.');
}

/** Whether a NATS-style pattern (`*` for one token, a final `>` for one or more) matches a subject. */
export function subjectMatches(pattern, subject) {
  const expectedTokens = pattern.split('.');
  const actualTokens = subject.split('.');
  for (let index = 0; ; index += 1) {
    const expected = expectedTokens[index];
    const actual = actualTokens[index];
    if (expected === '>' && actual !== undefined) {
      return index === expectedTokens.length - 1;
    }
    if (expected === undefined || actual === undefined) {
      return expected === actual;
    }
    if (expected !== '*' && expected !== actual) {
      return false;
    }
  }
}

const FILTER_SUBJECT_VARIANT = 0;

function encodeFilter(enc, pattern) {
  assertMaxLength(pattern, SUBJECT_MAX_LEN, 'A subscription filter');
  enc.enumVariant(FILTER_SUBJECT_VARIANT);
  enc.string(pattern);
}

function decodeFilter(dec) {
  const variant = dec.enumVariant();
  if (variant !== FILTER_SUBJECT_VARIANT) {
    throw new Error(`Unknown Filter variant: ${variant}`);
  }
  return dec.string();
}

// --- States and transitions ---

export const TransitionMethodType = { Linear: 0 };

export class Transition {
  /** A transition to `target` ({ configuration, flux }) over `durationMs` milliseconds. */
  static linear(target, durationMs) {
    return { target, method: { type: TransitionMethodType.Linear, durationMs } };
  }
}

const NANOS_PER_SECOND = 1e9;

function encodeDuration(enc, milliseconds) {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) {
    throw new RangeError('A duration is a non-negative number of milliseconds');
  }
  const nanos = Math.round(milliseconds * 1e6);
  const secs = Math.floor(nanos / NANOS_PER_SECOND);
  enc.u64(secs);
  enc.u32(nanos - secs * NANOS_PER_SECOND);
}

function decodeDuration(dec) {
  const secs = dec.u64();
  const nanos = dec.u32();
  return secs * 1000 + nanos / 1e6;
}

function encodeState(enc, state) {
  encodeConfiguration(enc, state.configuration);
  encodeFlux(enc, state.flux);
}

function decodeState(dec) {
  return { configuration: decodeConfiguration(dec), flux: decodeFlux(dec) };
}

function encodeTransition(enc, transition) {
  encodeState(enc, transition.target);
  if (transition.method.type !== TransitionMethodType.Linear) {
    throw new Error(`Unknown TransitionMethod variant: ${transition.method.type}`);
  }
  enc.enumVariant(TransitionMethodType.Linear);
  encodeDuration(enc, transition.method.durationMs);
}

function decodeTransition(dec) {
  const target = decodeState(dec);
  const method = dec.enumVariant();
  if (method !== TransitionMethodType.Linear) {
    throw new Error(`Unknown TransitionMethod variant: ${method}`);
  }
  return { target, method: { type: method, durationMs: decodeDuration(dec) } };
}

// --- Commands ---

// The command enums, in their Rust order: a name is a variant, and an array is a variant holding
// the enum it lists after its name.
const COUNT_INFO = ['Count', 'Info'];
const COMMAND_TREE = [
  'Internal',
  ['Host', 'Info', ['Fixture', ...COUNT_INFO], ['Network', ['Interface', ...COUNT_INFO], 'Scan', 'Join']],
  ['Runtime', 'Info', 'Host', ['Environment', ...COUNT_INFO],
    ['Setting', 'Get', 'Set', 'Delete', 'Reset'],
    ['Token', 'Generate', 'Revoke', 'RevokeAll'],
    ['Subscription', 'Count', 'Info', 'Add', 'Remove', 'Clear']],
  ['Environment', 'Info', 'Display', ['Runtime', ...COUNT_INFO], ['Fixture', ...COUNT_INFO]],
  ['Fixture', 'Info', 'Display', ['Source', ...COUNT_INFO], 'State', 'Transition'],
  ['Source', 'Info', 'Display', ['Emitter', ...COUNT_INFO], 'State', 'Transition'],
  ['Emitter', 'Info', 'FluxSet', ['SpectralData', 'Info', 'Sample', 'SampleBatch'], 'State'],
];

function variantName(entry) {
  return typeof entry === 'string' ? entry : entry[0];
}

function variantChildren(entry) {
  return typeof entry === 'string' ? [] : entry.slice(1);
}

function encodeCommand(path, encodePayload = null) {
  const enc = new PostcardEncoder();
  let level = COMMAND_TREE;
  for (const name of path) {
    const index = level.findIndex((entry) => variantName(entry) === name);
    if (index < 0) {
      throw new Error(`Unknown command: ${path.join('.')}`);
    }
    enc.enumVariant(index);
    level = variantChildren(level[index]);
  }
  encodePayload?.(enc);
  return enc.result();
}

function readCommandPath(dec) {
  const names = [];
  let level = COMMAND_TREE;
  for (;;) {
    const index = dec.enumVariant();
    const entry = level[index];
    if (entry === undefined) {
      names.push(`Variant(${index})`);
      return names;
    }
    names.push(variantName(entry));
    level = variantChildren(entry);
    if (level.length === 0) {
      return names;
    }
  }
}

export const Commands = {
  hostInfo: () => encodeCommand(['Host', 'Info']),
  hostFixtureCount: () => encodeCommand(['Host', 'Fixture', 'Count']),
  hostFixtureInfo: (index) => encodeCommand(['Host', 'Fixture', 'Info'], (enc) => enc.u32(index)),
  hostNetworkInterfaceCount: () => encodeCommand(['Host', 'Network', 'Interface', 'Count']),
  hostNetworkInterfaceInfo: (index) => encodeCommand(['Host', 'Network', 'Interface', 'Info'], (enc) => enc.u32(index)),
  hostNetworkScan: (networkInterface, filters) => encodeCommand(['Host', 'Network', 'Scan'], (enc) => {
    enc.enumVariant(networkInterface);
    encodeBoundedList(enc, filters, NETWORK_SCAN_FILTER_MAX_LEN, 'Scan filters', encodeNetworkList);
  }),
  hostNetworkJoin: (networkInterface, network, credentials) => encodeCommand(['Host', 'Network', 'Join'], (enc) => {
    enc.enumVariant(networkInterface);
    encodeNetwork(enc, network);
    encodeNetworkCredentials(enc, credentials);
  }),

  runtimeInfo: () => encodeCommand(['Runtime', 'Info']),
  runtimeHost: () => encodeCommand(['Runtime', 'Host']),
  runtimeEnvironmentCount: () => encodeCommand(['Runtime', 'Environment', 'Count']),
  runtimeEnvironmentInfo: (index) => encodeCommand(['Runtime', 'Environment', 'Info'], (enc) => enc.u32(index)),
  runtimeSettingGet: (key) => encodeCommand(['Runtime', 'Setting', 'Get'], (enc) => {
    encodeBoundedString(enc, key, SETTING_KEY_MAX_LEN, 'A setting key');
  }),
  runtimeSettingSet: (key, value) => encodeCommand(['Runtime', 'Setting', 'Set'], (enc) => {
    encodeBoundedString(enc, key, SETTING_KEY_MAX_LEN, 'A setting key');
    encodeSettingValue(enc, value);
  }),
  runtimeSettingDelete: (key) => encodeCommand(['Runtime', 'Setting', 'Delete'], (enc) => {
    encodeBoundedString(enc, key, SETTING_KEY_MAX_LEN, 'A setting key');
  }),
  runtimeSettingReset: () => encodeCommand(['Runtime', 'Setting', 'Reset']),
  runtimeTokenGenerate: () => encodeCommand(['Runtime', 'Token', 'Generate']),
  runtimeTokenRevoke: (keyId) => encodeCommand(['Runtime', 'Token', 'Revoke'], (enc) => {
    encodeBoundedString(enc, keyId, TOKEN_STRING_MAX_LEN, 'A token key ID');
  }),
  runtimeTokenRevokeAll: () => encodeCommand(['Runtime', 'Token', 'RevokeAll']),
  runtimeSubscriptionCount: () => encodeCommand(['Runtime', 'Subscription', 'Count']),
  runtimeSubscriptionInfo: (index) => encodeCommand(['Runtime', 'Subscription', 'Info'], (enc) => enc.u32(index)),
  runtimeSubscriptionAdd: (pattern) => encodeCommand(['Runtime', 'Subscription', 'Add'], (enc) => encodeFilter(enc, pattern)),
  runtimeSubscriptionRemove: (pattern) => encodeCommand(['Runtime', 'Subscription', 'Remove'], (enc) => encodeFilter(enc, pattern)),
  runtimeSubscriptionClear: () => encodeCommand(['Runtime', 'Subscription', 'Clear']),

  environmentInfo: () => encodeCommand(['Environment', 'Info']),
  environmentDisplay: (configuration, flux) => encodeCommand(['Environment', 'Display'], (enc) => {
    encodeConfiguration(enc, configuration);
    encodeFlux(enc, flux);
  }),
  environmentRuntimeCount: () => encodeCommand(['Environment', 'Runtime', 'Count']),
  environmentRuntimeInfo: (index) => encodeCommand(['Environment', 'Runtime', 'Info'], (enc) => enc.u32(index)),
  environmentFixtureCount: () => encodeCommand(['Environment', 'Fixture', 'Count']),
  environmentFixtureInfo: (index) => encodeCommand(['Environment', 'Fixture', 'Info'], (enc) => enc.u32(index)),

  fixtureInfo: () => encodeCommand(['Fixture', 'Info']),
  fixtureDisplay: (configuration, flux) => encodeCommand(['Fixture', 'Display'], (enc) => {
    encodeConfiguration(enc, configuration);
    encodeFlux(enc, flux);
  }),
  fixtureSourceCount: () => encodeCommand(['Fixture', 'Source', 'Count']),
  fixtureSourceInfo: (index) => encodeCommand(['Fixture', 'Source', 'Info'], (enc) => enc.u32(index)),
  fixtureState: () => encodeCommand(['Fixture', 'State']),
  fixtureTransition: (transition) => encodeCommand(['Fixture', 'Transition'], (enc) => encodeTransition(enc, transition)),

  sourceInfo: () => encodeCommand(['Source', 'Info']),
  sourceDisplay: (configuration, flux) => encodeCommand(['Source', 'Display'], (enc) => {
    encodeConfiguration(enc, configuration);
    encodeFlux(enc, flux);
  }),
  sourceEmitterCount: () => encodeCommand(['Source', 'Emitter', 'Count']),
  sourceEmitterInfo: (index) => encodeCommand(['Source', 'Emitter', 'Info'], (enc) => enc.u32(index)),
  sourceState: () => encodeCommand(['Source', 'State']),
  sourceTransition: (transition) => encodeCommand(['Source', 'Transition'], (enc) => encodeTransition(enc, transition)),

  emitterInfo: () => encodeCommand(['Emitter', 'Info']),
  emitterFluxSet: (flux) => encodeCommand(['Emitter', 'FluxSet'], (enc) => encodeFlux(enc, flux)),
  emitterSpectralDataInfo: () => encodeCommand(['Emitter', 'SpectralData', 'Info']),
  emitterSpectralDataSample: (index) => encodeCommand(['Emitter', 'SpectralData', 'Sample'], (enc) => enc.u32(index)),
  emitterSpectralDataSampleBatch: (start, end) => encodeCommand(['Emitter', 'SpectralData', 'SampleBatch'], (enc) => {
    enc.u32(start);
    enc.u32(end);
  }),
  emitterState: () => encodeCommand(['Emitter', 'State']),
};

/** Whether encoded command bytes are `Command::Host(HostCommand::Info)`. */
export function isHostInfoCommand(commandBytes) {
  return commandBytes.length === 2 && commandBytes[0] === 1 && commandBytes[1] === 0;
}

function encodeUuidOption(enc, uuid) {
  enc.option(uuid, (e, v) => e.uuid(v));
}

export function buildCommandMessage(command, resource = null, context = null) {
  const identifier = uuidV4();
  const enc = new PostcardEncoder();

  // Message::Command
  enc.enumVariant(0);

  enc.uuid(identifier);
  encodeUuidOption(enc, context);
  encodeUuidOption(enc, resource);
  enc.buf.push(...command);

  return { identifier, data: frameBytes(enc.result()) };
}

const INDEXED_COMMANDS = new Set([
  'Host.Fixture.Info',
  'Host.Network.Interface.Info',
  'Runtime.Environment.Info',
  'Runtime.Subscription.Info',
  'Environment.Runtime.Info',
  'Environment.Fixture.Info',
  'Fixture.Source.Info',
  'Source.Emitter.Info',
  'Emitter.SpectralData.Sample',
]);

function describeCommandPayload(description, dec) {
  const { name } = description;
  if (INDEXED_COMMANDS.has(name)) {
    description.index = dec.u32();
    return;
  }
  switch (name) {
    case 'Host.Network.Scan':
      description.interface = networkInterfaceName(dec.enumVariant());
      description.filterCount = decodeNetworkList(dec).length;
      break;
    case 'Host.Network.Join': {
      description.interface = networkInterfaceName(dec.enumVariant());
      description.network = decodeNetwork(dec);
      const credentials = decodeNetworkCredentials(dec);
      description.credentialsType = credentials.type;
      if (credentials.credentials?.type === WifiCredentialsType.Password) {
        description.passwordLength = credentials.credentials.password.length;
      }
      break;
    }
    case 'Runtime.Setting.Get':
    case 'Runtime.Setting.Delete':
      description.key = dec.string();
      break;
    case 'Runtime.Setting.Set':
      description.key = dec.string();
      description.valueByteLength = dec.bytes().length;
      break;
    case 'Runtime.Token.Revoke':
      description.keyId = dec.string();
      break;
    case 'Runtime.Subscription.Add':
    case 'Runtime.Subscription.Remove':
      description.filter = decodeFilter(dec);
      break;
    case 'Environment.Display':
    case 'Fixture.Display':
    case 'Source.Display':
      description.configuration = decodeConfiguration(dec);
      description.flux = decodeFlux(dec);
      break;
    case 'Emitter.FluxSet':
      description.flux = decodeFlux(dec);
      break;
    case 'Emitter.SpectralData.SampleBatch':
      description.start = dec.u32();
      description.end = dec.u32();
      break;
    case 'Fixture.Transition':
    case 'Source.Transition':
      description.transition = decodeTransition(dec);
      break;
    default:
      break;
  }
}

/** A loggable description of encoded command bytes; a password appears only as its length. */
export function describeCommand(commandBytes) {
  try {
    const dec = new PostcardDecoder(commandBytes);
    const names = readCommandPath(dec);
    const description = {
      name: names.join('.'),
      subject: [COMMAND_SUBJECT, ...names.map(subjectToken)].join('.'),
    };
    describeCommandPayload(description, dec);
    if (dec.remaining() > 0) {
      description.remainingBytes = dec.remaining();
    }
    return description;
  } catch (error) {
    return {
      name: 'Unknown command',
      byteLength: commandBytes?.length ?? null,
      error: error.message,
    };
  }
}

// --- Errors ---

export const ErrorType = {
  Unknown: 0,
  Debug: 1,
  Unsupported: 2,
  USB: 3,
  Serialization: 4,
  Busy: 5,
  InsufficientData: 6,
  UnexpectedResponse: 7,
  Timeout: 8,
  Argument: 9,
  Permission: 10,
  Canceled: 11,
  Outdated: 12,
  TokenLimit: 13,
};

export const ErrorTypeNames = Object.keys(ErrorType);

export function errorTypeName(type) {
  return ErrorTypeNames[type] ?? `ErrorType(${type})`;
}

// Firmware builds enody-rs without `std`, where `Error::USB` carries `()`, which is no bytes.
function decodeError(dec) {
  const type = dec.enumVariant();
  const error = { type, name: errorTypeName(type) };
  if (type === ErrorType.Debug) {
    error.message = dec.string();
  } else if (type === ErrorType.Outdated) {
    error.version = decodeVersion(dec);
  }
  return error;
}

// --- Events ---

export const EventType = {
  Error: 0,
  Internal: 1,
  Host: 2,
  Runtime: 3,
  Environment: 4,
  Fixture: 5,
  Source: 6,
  Emitter: 7,
};

function decodeCountOrInfo(dec, decodeInfo) {
  const variant = dec.enumVariant();
  switch (variant) {
    case 0: return { type: 'count', count: dec.u32() };
    case 1: return { type: 'info', ...decodeInfo(dec) };
    default: throw new Error(`Unknown Count/Info variant: ${variant}`);
  }
}

function decodeNetworkEvent(dec) {
  const variant = dec.enumVariant();
  switch (variant) {
    case 0: return { type: 'interface', event: decodeCountOrInfo(dec, (d) => ({ info: { interface: d.enumVariant() } })) };
    case 1: return { type: 'scanStart', filters: decodeNetworkList(dec) };
    case 2: return { type: 'scanComplete', networks: decodeNetworkList(dec) };
    case 3: return { type: 'joinStart', network: decodeNetwork(dec) };
    case 4: return { type: 'joinComplete', network: decodeNetwork(dec) };
    default: throw new Error(`Unknown NetworkEvent variant: ${variant}`);
  }
}

function decodeHostEvent(dec) {
  const variant = dec.enumVariant();
  switch (variant) {
    case 0: return { type: 'info', info: decodeVersionedInfo(dec) };
    case 1: return { type: 'fixture', event: decodeCountOrInfo(dec, (d) => ({ info: decodeIdentifierInfo(d) })) };
    case 2: return { type: 'network', event: decodeNetworkEvent(dec) };
    default: throw new Error(`Unknown HostEvent variant: ${variant}`);
  }
}

function decodeStoredSetting(dec) {
  const variant = dec.enumVariant();
  switch (variant) {
    case StoredSettingType.Missing: return { type: 'missing' };
    case StoredSettingType.Public: return { type: 'public', bytes: dec.bytes() };
    case StoredSettingType.Private: return { type: 'private' };
    default: throw new Error(`Unknown StoredSetting variant: ${variant}`);
  }
}

function decodeSettingEvent(dec) {
  const variant = dec.enumVariant();
  switch (variant) {
    case 0: return { type: 'get', key: dec.string(), setting: decodeStoredSetting(dec) };
    case 1: return { type: 'set', key: dec.string() };
    case 2: return { type: 'delete', key: dec.string() };
    case 3: return { type: 'reset' };
    default: throw new Error(`Unknown SettingEvent variant: ${variant}`);
  }
}

function decodeTokenEvent(dec) {
  const variant = dec.enumVariant();
  switch (variant) {
    case 0: return { type: 'generateStart' };
    case 1: return { type: 'generateApproval', method: dec.string() };
    case 2: return { type: 'generated', token: decodeToken(dec) };
    case 3: return { type: 'revoked', keyId: dec.string() };
    case 4: return { type: 'revokedAll' };
    default: throw new Error(`Unknown TokenEvent variant: ${variant}`);
  }
}

function decodeSubscriptionEvent(dec) {
  const variant = dec.enumVariant();
  switch (variant) {
    case 0: return { type: 'count', count: dec.u32() };
    case 1: return { type: 'info', filter: decodeFilter(dec) };
    case 2: return { type: 'add', filter: decodeFilter(dec) };
    case 3: return { type: 'remove', filter: decodeFilter(dec) };
    case 4: return { type: 'clear' };
    default: throw new Error(`Unknown SubscriptionEvent variant: ${variant}`);
  }
}

function decodeGestureEvent(dec) {
  const variant = dec.enumVariant();
  switch (variant) {
    case 0: return { type: 'tap', taps: dec.u8() };
    case 1: return { type: 'hold', taps: dec.u8() };
    case 2: return { type: 'holdEnd' };
    default: throw new Error(`Unknown GestureEvent variant: ${variant}`);
  }
}

function decodeRuntimeEvent(dec) {
  const variant = dec.enumVariant();
  switch (variant) {
    case 0: return { type: 'info', info: decodeVersionedInfo(dec) };
    case 1: return { type: 'log', log: decodeLogEvent(dec) };
    case 2: return { type: 'host', info: decodeVersionedInfo(dec) };
    case 3: return { type: 'environment', event: decodeCountOrInfo(dec, (d) => ({ info: decodeIdentifierInfo(d) })) };
    case 4: return { type: 'setting', event: decodeSettingEvent(dec) };
    case 5: return { type: 'token', event: decodeTokenEvent(dec) };
    case 6: return { type: 'subscription', event: decodeSubscriptionEvent(dec) };
    case 7: return { type: 'gesture', event: decodeGestureEvent(dec) };
    default: throw new Error(`Unknown RuntimeEvent variant: ${variant}`);
  }
}

function decodeEnvironmentEvent(dec) {
  const variant = dec.enumVariant();
  switch (variant) {
    case 0: return { type: 'info', info: decodeIdentifierInfo(dec) };
    case 1: return { type: 'display', configuration: decodeConfiguration(dec), flux: decodeFlux(dec) };
    case 2: return { type: 'runtime', event: decodeCountOrInfo(dec, (d) => ({ info: decodeVersionedInfo(d) })) };
    case 3: return {
      type: 'fixture',
      event: decodeCountOrInfo(dec, (d) => ({ info: decodeIdentifierInfo(d), index: d.u32() })),
    };
    default: throw new Error(`Unknown EnvironmentEvent variant: ${variant}`);
  }
}

// FixtureEvent and SourceEvent share a shape; `child` names the nested Count/Info enum.
function decodeStatefulEvent(dec, child, decodeChildInfo, enumName) {
  const variant = dec.enumVariant();
  switch (variant) {
    case 0: return { type: 'info', info: decodeIdentifierInfo(dec) };
    case 1: return { type: 'display', configuration: decodeConfiguration(dec), flux: decodeFlux(dec) };
    case 2: return { type: child, event: decodeCountOrInfo(dec, (d) => ({ info: decodeChildInfo(d) })) };
    case 3: return { type: 'state', state: decodeState(dec) };
    case 4: return { type: 'transitionStart', state: decodeState(dec), transition: decodeTransition(dec) };
    case 5: return { type: 'transitionEnd', transition: decodeTransition(dec), state: decodeState(dec) };
    default: throw new Error(`Unknown ${enumName} variant: ${variant}`);
  }
}

function decodeSpectralDataEvent(dec) {
  const variant = dec.enumVariant();
  switch (variant) {
    case 0: return { type: 'info', info: decodeSpectralDataInfo(dec) };
    case 1: return { type: 'sample', sample: decodeSpectralSample(dec) };
    case 2: return { type: 'sampleBatch', samples: decodeSpectralSampleList(dec) };
    default: throw new Error(`Unknown SpectralDataEvent variant: ${variant}`);
  }
}

function decodeEmitterEvent(dec) {
  const variant = dec.enumVariant();
  switch (variant) {
    case 0: return { type: 'info', info: decodeEmitterInfo(dec) };
    case 1: return { type: 'fluxSet', flux: decodeFlux(dec) };
    case 2: return { type: 'spectralData', event: decodeSpectralDataEvent(dec) };
    case 3: return { type: 'state', state: { flux: dec.f32() } };
    default: throw new Error(`Unknown EmitterEvent variant: ${variant}`);
  }
}

function decodeInternalEvent(dec) {
  if (dec.remaining() === 0 || dec.enumVariant() !== INTERNAL_EVENT_SENSOR_DATA_VARIANT) {
    return { type: 'internal' };
  }
  return { type: 'internal', sensorData: decodeSensorDataEvent(dec) };
}

function decodeEvent(dec) {
  const variant = dec.enumVariant();
  switch (variant) {
    case EventType.Error: return { type: 'error', error: decodeError(dec) };
    case EventType.Internal: return decodeInternalEvent(dec);
    case EventType.Host: return { type: 'host', event: decodeHostEvent(dec) };
    case EventType.Runtime: return { type: 'runtime', event: decodeRuntimeEvent(dec) };
    case EventType.Environment: return { type: 'environment', event: decodeEnvironmentEvent(dec) };
    case EventType.Fixture:
      return { type: 'fixture', event: decodeStatefulEvent(dec, 'source', decodeIdentifierInfo, 'FixtureEvent') };
    case EventType.Source:
      return { type: 'source', event: decodeStatefulEvent(dec, 'emitter', decodeEmitterInfo, 'SourceEvent') };
    case EventType.Emitter: return { type: 'emitter', event: decodeEmitterEvent(dec) };
    default: throw new Error(`Unknown event type: ${variant}`);
  }
}

/** Decode a received frame into `{ type: 'event', identifier, context, resource, event }`. */
export function decodeMessage(frameData) {
  const payload = unframeBytes(frameData);
  const dec = new PostcardDecoder(payload);
  const messageVariant = dec.enumVariant();

  if (messageVariant === 0) {
    return { type: 'command', raw: payload };
  }

  if (messageVariant === 1) {
    const identifier = dec.uuid();
    const context = dec.option((d) => d.uuid());
    const resource = dec.option((d) => d.uuid());
    const event = decodeEvent(dec);
    return { type: 'event', identifier, context, resource, event };
  }

  throw new Error(`Unknown message variant: ${messageVariant}`);
}
