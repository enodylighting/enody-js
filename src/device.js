/**
 * High-level Enody device API.
 *
 * The public hierarchy mirrors the native SDKs:
 *   UsbEnvironment -> Runtime -> Host -> Fixture -> Source -> Emitter
 *
 * A small `EnodyDevice` compatibility wrapper is still exported for the
 * existing demo applications, but new integrations should prefer
 * `UsbEnvironment` and `Runtime`.
 */

import {
  Commands,
  Configuration,
  Flux,
  Network,
  NetworkCredentials,
  NetworkInterface,
  SENSOR_DATA_STREAMS_KEY,
  decodeConfigurationList,
  decodeSensorStreams,
  encodeConfigurationList,
  encodeSensorStreams,
} from './message.js';
import { PostcardDecoder, PostcardEncoder, uuidToString } from './postcard.js';
import { EnodyTransport, EP01_USB_FILTER } from './transport.js';
import { SpectralData } from './colorimetry.js';
import { getDefaultSerialProvider } from './serial-provider-registry.js';

const SPECTRAL_BATCH_SIZE = 32;
const NETWORK_COMMAND_TIMEOUT_MS = 10000;
const TOKEN_GENERATE_TIMEOUT_MS = 30000;
const TRANSITION_END_TIMEOUT_MS = 2000;
export const CONFIGURATION_PRESETS_KEY = 'dev.enody.configuration-presets';

function defaultLogListener(logEvent) {
  const level = (logEvent.levelName || 'info').toLowerCase();
  const logger = console[level] ?? console.log;
  logger.call(console, logEvent.output);
}

const LOG_PREFIX = '[enody-sdk]';

function normalizeLogger(logger) {
  if (logger === true) {
    return console;
  }
  if (!logger) {
    return null;
  }
  if (typeof logger === 'function') {
    return { log: logger, warn: logger, error: logger };
  }
  return logger;
}

function emitLog(logger, level, message, detail = undefined) {
  if (!logger) {
    return;
  }

  const target = logger[level] ?? logger.log;
  if (typeof target !== 'function') {
    return;
  }

  if (detail === undefined) {
    target.call(logger, `${LOG_PREFIX} ${message}`);
    return;
  }
  target.call(logger, `${LOG_PREFIX} ${message}`, detail);
}

function formatUsbId(value) {
  return value === undefined ? undefined : `0x${value.toString(16).padStart(4, '0')}`;
}

function summarizeSerialPort(port) {
  let info = null;
  try {
    info = typeof port?.getInfo === 'function' ? port.getInfo() : null;
  } catch (error) {
    info = { error: error.message };
  }

  return {
    usbVendorId: formatUsbId(info?.usbVendorId),
    usbProductId: formatUsbId(info?.usbProductId),
    readable: Boolean(port?.readable),
    writable: Boolean(port?.writable),
  };
}

function summarizeDeviceInfo(info) {
  if (!info) {
    return null;
  }

  return {
    identifier: info.identifier ? uuidToString(info.identifier) : null,
    version: info.version?.toString?.() ?? null,
  };
}

function normalizeFlux(flux) {
  if (typeof flux === 'number') {
    return Flux.relative(flux);
  }
  return flux;
}

function normalizeIdentifier(identifier) {
  if (!identifier) {
    return null;
  }

  return typeof identifier === 'string' ? identifier : uuidToString(identifier);
}

function unreachableResource(methodName) {
  throw new Error(`${methodName} requires a device-backed resource`);
}

/** The event a response holds at `types` (`'runtime', 'setting', 'get'`), or an unexpected-response error. */
function expectEvent(message, ...types) {
  let event = { event: message.event };
  for (const type of types) {
    event = event.event;
    if (event?.type !== type) {
      throw new Error(`Unexpected response: expected ${types.join('.')}, got ${event?.type ?? 'nothing'}`);
    }
  }
  return event;
}

function expectResource(message, resource) {
  if (!message.resource || uuidToString(message.resource) !== uuidToString(resource)) {
    throw new Error('Unexpected response: from another resource');
  }
}

async function askHostInfo(transport) {
  const message = await transport.sendCommand(Commands.hostInfo());
  return expectEvent(message, 'host', 'info').info;
}

function isCommandTimeout(error) {
  return error?.code === 'ENODY_COMMAND_TIMEOUT';
}

function resolveSerialProvider(serialOverride) {
  if (serialOverride) {
    return serialOverride;
  }

  const defaultProvider = getDefaultSerialProvider();
  if (defaultProvider) {
    return defaultProvider;
  }

  throw new Error('WebSerial is not available in this environment');
}

export class UsbEnvironment {
  constructor(options = {}) {
    this.options = {
      ...options,
      filters: options.filters ?? [EP01_USB_FILTER],
    };
    this.serial = resolveSerialProvider(options.serial);
    this._runtimes = [];
    this.logger = normalizeLogger(options.logger ?? (options.debug ? console : null));
  }

  /**
   * Discover runtimes that the browser is allowed to talk to.
   *
   * If the page has not been granted access to any ports yet, this will prompt
   * the user to pick one when `requestPort` is true.
   */
  async runtimes(options = {}) {
    const portQuery = {
      filters: options.filters ?? this.options.filters,
      path: options.path,
    };
    emitLog(this.logger, 'log', 'environment:runtimes:get-ports', portQuery);
    const ports = options.ports ? [...options.ports] : await this.serial.getPorts(portQuery);
    emitLog(this.logger, 'log', 'environment:runtimes:granted-ports', {
      count: ports.length,
      ports: ports.map(summarizeSerialPort),
    });
    const requestPort = options.requestPort ?? ports.length === 0;

    if (requestPort) {
      const requestOptions = {
        filters: options.filters ?? this.options.filters,
        path: options.path,
      };
      emitLog(this.logger, 'log', 'environment:runtimes:request-port', requestOptions);
      const selectedPort = await this.serial.requestPort(requestOptions);
      emitLog(this.logger, 'log', 'environment:runtimes:port-selected', summarizeSerialPort(selectedPort));
      ports.unshift(selectedPort);
    }

    const uniquePorts = Array.from(new Set(ports));
    this._runtimes = [];
    const errors = [];

    for (const [index, port] of uniquePorts.entries()) {
      emitLog(this.logger, 'log', 'environment:runtimes:connect-port', {
        index,
        port: summarizeSerialPort(port),
      });
      try {
        this._runtimes.push(await Runtime.connect(port, this.options));
      } catch (error) {
        errors.push(error);
        emitLog(this.logger, 'warn', 'environment:runtimes:connect-port-failed', {
          index,
          port: summarizeSerialPort(port),
          error,
        });
      }
    }

    if (this._runtimes.length === 0 && errors.length > 0) {
      throw errors[0];
    }

    emitLog(this.logger, 'log', 'environment:runtimes:complete', {
      runtimeCount: this._runtimes.length,
    });
    return this._runtimes;
  }

  async disconnect() {
    emitLog(this.logger, 'log', 'environment:disconnect', {
      runtimeCount: this._runtimes.length,
    });
    await Promise.allSettled(this._runtimes.map((runtime) => runtime.disconnect()));
    this._runtimes = [];
  }
}

export class Runtime {
  static async connect(existingPort = null, options = {}) {
    const logger = normalizeLogger(options.logger ?? (options.debug ? console : null));
    emitLog(logger, 'log', 'runtime:connect:start', {
      hasExistingPort: Boolean(existingPort),
      port: summarizeSerialPort(existingPort),
    });
    const transport = new EnodyTransport(options);
    await transport.connect(existingPort);
    emitLog(logger, 'log', 'runtime:connect:transport-ready');

    // Every firmware answers Host Info the same way, so it also tells an outdated host apart.
    try {
      emitLog(logger, 'log', 'host:info:request');
      const hostInfo = await askHostInfo(transport);
      emitLog(logger, 'log', 'host:info:response', summarizeDeviceInfo(hostInfo));
      return new Runtime(transport, hostInfo);
    } catch (error) {
      await transport.disconnect();
      throw error;
    }
  }

  constructor(transport, hostInfo = null) {
    this.transport = transport;
    this._info = hostInfo;
    this._host = hostInfo ? new Host(this.transport, hostInfo) : null;
  }

  identifier() {
    return normalizeIdentifier(this._info?.identifier);
  }

  version() {
    return this._info?.version ?? null;
  }

  get versionString() {
    return this.version()?.toString?.() ?? '';
  }

  async host() {
    if (!this._host) {
      this._info = await askHostInfo(this.transport);
      this._host = new Host(this.transport, this._info);
    }
    return this._host;
  }

  /** A public setting's bytes, or null when it is missing or private. */
  async settingGetBytes(key) {
    const message = await this.transport.sendCommand(Commands.runtimeSettingGet(key));
    const event = expectEvent(message, 'runtime', 'setting', 'get');
    if (event.key !== key) {
      throw new Error('Unexpected response: another setting');
    }
    return event.setting.type === 'public' ? event.setting.bytes : null;
  }

  async settingSetBytes(key, value) {
    const message = await this.transport.sendCommand(Commands.runtimeSettingSet(key, value));
    if (expectEvent(message, 'runtime', 'setting', 'set').key !== key) {
      throw new Error('Unexpected response: another setting');
    }
  }

  async settingDelete(key) {
    const message = await this.transport.sendCommand(Commands.runtimeSettingDelete(key));
    if (expectEvent(message, 'runtime', 'setting', 'delete').key !== key) {
      throw new Error('Unexpected response: another setting');
    }
  }

  async settingReset() {
    const message = await this.transport.sendCommand(Commands.runtimeSettingReset());
    expectEvent(message, 'runtime', 'setting', 'reset');
  }

  async settingGet(key, decodeValue) {
    const bytes = await this.settingGetBytes(key);
    if (bytes === null) {
      return null;
    }

    const decoder = new PostcardDecoder(bytes);
    return decodeValue(decoder);
  }

  async settingSet(key, value, encodeValue) {
    const encoder = new PostcardEncoder();
    encodeValue(encoder, value);
    await this.settingSetBytes(key, encoder.result());
  }

  async configurationPresets() {
    return this.getConfigurationPresets();
  }

  async getConfigurationPresets() {
    const bytes = await this.settingGetBytes(CONFIGURATION_PRESETS_KEY);
    if (bytes === null) {
      return [];
    }

    return decodeConfigurationList(new PostcardDecoder(bytes));
  }

  async setConfigurationPresets(configurations) {
    if (!configurations.length) {
      await this.settingDelete(CONFIGURATION_PRESETS_KEY);
      return;
    }

    const encoder = new PostcardEncoder();
    encodeConfigurationList(encoder, configurations);
    await this.settingSetBytes(CONFIGURATION_PRESETS_KEY, encoder.result());
  }

  async sensorDataStreams() {
    return this.getSensorDataStreams();
  }

  async getSensorDataStreams() {
    const bytes = await this.settingGetBytes(SENSOR_DATA_STREAMS_KEY);
    if (bytes === null) {
      return [];
    }

    return decodeSensorStreams(new PostcardDecoder(bytes));
  }

  async setSensorDataStreams(streams) {
    const encoder = new PostcardEncoder();
    encodeSensorStreams(encoder, streams);
    await this.settingSetBytes(SENSOR_DATA_STREAMS_KEY, encoder.result());
  }

  async disableSensorDataStreams() {
    await this.setSensorDataStreams([]);
  }

  async generateToken(options = {}) {
    const message = await this.transport.sendCommand(
      Commands.runtimeTokenGenerate(),
      null,
      null,
      {
        timeoutMs: options.timeoutMs ?? TOKEN_GENERATE_TIMEOUT_MS,
        responsePredicate: (response) => response.event?.event?.event?.type === 'generated',
        onIntermediateResponse: (response) => {
          const event = response.event?.event?.event;
          if (event?.type === 'generateApproval') {
            options.onApproval?.(event.method);
          } else if (event?.type === 'generateStart') {
            options.onStart?.();
          }
        },
      },
    );
    return expectEvent(message, 'runtime', 'token', 'generated').token;
  }

  async revokeToken(keyId, options = {}) {
    const message = await this.transport.sendCommand(
      Commands.runtimeTokenRevoke(keyId),
      null,
      null,
      {
        timeoutMs: options.timeoutMs ?? NETWORK_COMMAND_TIMEOUT_MS,
      },
    );
    if (expectEvent(message, 'runtime', 'token', 'revoked').keyId !== keyId) {
      throw new Error('Unexpected response: another token');
    }
  }

  /**
   * Subscribe this connection to events matching `filter`, a subject pattern such as
   * `Subjects.fixtureState`. They arrive through `onEvent` with no context. Over USB a
   * subscription lasts until it is removed or the fixture restarts, so a USB client starts with
   * `unsubscribeAll`. Firmware refuses a filter that matches nothing it pushes with `Unsupported`,
   * and one it has no room for with `Busy`.
   */
  async subscribe(filter) {
    const message = await this.transport.sendCommand(Commands.runtimeSubscriptionAdd(filter));
    expectEvent(message, 'runtime', 'subscription', 'add');
  }

  /** Unsubscribe this connection from `filter`, if it was subscribed. */
  async unsubscribe(filter) {
    const message = await this.transport.sendCommand(Commands.runtimeSubscriptionRemove(filter));
    expectEvent(message, 'runtime', 'subscription', 'remove');
  }

  /** Unsubscribe this connection from every filter. */
  async unsubscribeAll() {
    const message = await this.transport.sendCommand(Commands.runtimeSubscriptionClear());
    expectEvent(message, 'runtime', 'subscription', 'clear');
  }

  /** This connection's subscribed filters, oldest first. */
  async subscriptions() {
    const countMessage = await this.transport.sendCommand(Commands.runtimeSubscriptionCount());
    const { count } = expectEvent(countMessage, 'runtime', 'subscription', 'count');
    const filters = [];
    for (let index = 0; index < count; index += 1) {
      const message = await this.transport.sendCommand(Commands.runtimeSubscriptionInfo(index));
      filters.push(expectEvent(message, 'runtime', 'subscription', 'info').filter);
    }
    return filters;
  }

  isConnected() {
    return this.transport.connected;
  }

  enableLogging(listener = defaultLogListener) {
    return this.transport.onEvent((message) => {
      if (message.event?.type === 'runtime' && message.event.event?.type === 'log') {
        listener(message.event.event.log);
      }
    });
  }

  onEvent(listener) {
    return this.transport.onEvent(listener);
  }

  async disconnect() {
    await this.transport.disconnect();
  }
}

export class Host {
  constructor(transport, info) {
    this.transport = transport;
    this.info = info;
    this._fixtures = null;
    this._resourceIdentifier = info.identifier;
  }

  identifier() {
    return normalizeIdentifier(this._resourceIdentifier);
  }

  version() {
    return this.info.version;
  }

  get versionString() {
    return this.version().toString();
  }

  get identifierString() {
    return this.identifier();
  }

  async fixtures() {
    if (this._fixtures) {
      return this._fixtures;
    }

    const countMessage = await this.transport.sendCommand(
      Commands.hostFixtureCount(),
      this._resourceIdentifier,
    );
    const { count } = expectEvent(countMessage, 'host', 'fixture', 'count');

    const fixtures = [];
    for (let index = 0; index < count; index += 1) {
      const infoMessage = await this.transport.sendCommand(
        Commands.hostFixtureInfo(index),
        this._resourceIdentifier,
      );
      fixtures.push(new Fixture({
        transport: this.transport,
        info: expectEvent(infoMessage, 'host', 'fixture', 'info').info,
      }));
    }

    this._fixtures = fixtures;
    return fixtures;
  }

  async getFixtures() {
    return this.fixtures();
  }

  /** The interfaces this host reaches networks through, as `{ interface }` (a `NetworkInterface`). */
  async networkInterfaces() {
    const countMessage = await this.transport.sendCommand(
      Commands.hostNetworkInterfaceCount(),
      this._resourceIdentifier,
    );
    const { count } = expectEvent(countMessage, 'host', 'network', 'interface', 'count');
    const interfaces = [];
    for (let index = 0; index < count; index += 1) {
      const message = await this.transport.sendCommand(
        Commands.hostNetworkInterfaceInfo(index),
        this._resourceIdentifier,
      );
      interfaces.push(expectEvent(message, 'host', 'network', 'interface', 'info').info);
    }
    return interfaces;
  }

  /** Scan networks matching `filters` through `networkInterface`. */
  async networkScan(networkInterface, filters, options = {}) {
    const message = await this.transport.sendCommand(
      Commands.hostNetworkScan(networkInterface, filters),
      this._resourceIdentifier,
      null,
      {
        timeoutMs: options.timeoutMs ?? NETWORK_COMMAND_TIMEOUT_MS,
        responsePredicate: (response) => response.event?.event?.event?.type === 'scanComplete',
        onIntermediateResponse: options.onIntermediateResponse,
      },
    );
    return expectEvent(message, 'host', 'network', 'scanComplete').networks;
  }

  /** Join `network` through `networkInterface` and wait until the host has joined it. */
  async networkJoin(networkInterface, network, credentials, options = {}) {
    const message = await this.transport.sendCommand(
      Commands.hostNetworkJoin(networkInterface, network, credentials),
      this._resourceIdentifier,
      null,
      {
        timeoutMs: options.timeoutMs ?? NETWORK_COMMAND_TIMEOUT_MS,
        responsePredicate: (response) => response.event?.event?.event?.type === 'joinComplete',
        onIntermediateResponse: options.onIntermediateResponse,
      },
    );
    return expectEvent(message, 'host', 'network', 'joinComplete').network;
  }

  async wifiScan(options = {}) {
    return this.networkScan(NetworkInterface.Wifi, [Network.wifi()], options);
  }

  async wifiJoin(ssid, password = '', options = {}) {
    const network = Network.wifi({ ssid });
    const credentials = password
      ? NetworkCredentials.wifiPassword(password)
      : NetworkCredentials.none();
    return this.networkJoin(NetworkInterface.Wifi, network, credentials, options);
  }
}

async function showDisplay(resource, level, command) {
  const message = await resource.transport.sendCommand(command, resource._resourceIdentifier);
  const { configuration, flux } = expectEvent(message, level, 'display');
  return { configuration, flux };
}

async function readState(resource, level, command) {
  const message = await resource.transport.sendCommand(command, resource._resourceIdentifier);
  expectResource(message, resource._resourceIdentifier);
  return expectEvent(message, level, 'state').state;
}

async function runTransition(resource, level, command, transition, options) {
  const message = await resource.transport.sendCommand(command, resource._resourceIdentifier, null, {
    timeoutMs: transition.method.durationMs + TRANSITION_END_TIMEOUT_MS,
    responsePredicate: (response) => response.event?.event?.type === 'transitionEnd',
    onIntermediateResponse: options.onIntermediateResponse,
  });
  expectResource(message, resource._resourceIdentifier);
  return expectEvent(message, level, 'transitionEnd').state;
}

export class Fixture {
  static fromJson(jsonData) {
    const sources = jsonData.sources.map((source) => Source.fromJson(source));
    return new Fixture({
      identifier: jsonData.identifier,
      sources,
    });
  }

  constructor(options) {
    this.transport = options.transport ?? null;
    this.info = options.info ?? null;
    this._resourceIdentifier = options.info?.identifier ?? null;
    this._identifier = options.identifier ?? normalizeIdentifier(this._resourceIdentifier);
    this._sources = options.sources ?? null;
  }

  identifier() {
    return this._identifier ?? normalizeIdentifier(this._resourceIdentifier);
  }

  get identifierString() {
    return this.identifier();
  }

  async sources() {
    if (this._sources) {
      return this._sources;
    }

    if (!this.transport || !this._resourceIdentifier) {
      return unreachableResource('sources');
    }

    const countMessage = await this.transport.sendCommand(
      Commands.fixtureSourceCount(),
      this._resourceIdentifier,
    );
    const { count } = expectEvent(countMessage, 'fixture', 'source', 'count');

    const sources = [];
    for (let index = 0; index < count; index += 1) {
      const infoMessage = await this.transport.sendCommand(
        Commands.fixtureSourceInfo(index),
        this._resourceIdentifier,
      );
      sources.push(new Source({
        transport: this.transport,
        info: expectEvent(infoMessage, 'fixture', 'source', 'info').info,
        fixture: this,
      }));
    }

    this._sources = sources;
    return sources;
  }

  async getSources() {
    return this.sources();
  }

  async tensor() {
    const tensors = [];
    for (const source of await this.sources()) {
      tensors.push(await source.tensor());
    }
    return tensors;
  }

  /** Display a configuration at a target flux; returns the `{ configuration, flux }` shown. */
  async display(config, flux) {
    if (!this.transport || !this._resourceIdentifier) {
      return unreachableResource('display');
    }
    return showDisplay(this, 'fixture', Commands.fixtureDisplay(config, normalizeFlux(flux)));
  }

  /** The fixture's current target state, `{ configuration, flux }`. */
  async state() {
    if (!this.transport || !this._resourceIdentifier) {
      return unreachableResource('state');
    }
    return readState(this, 'fixture', Commands.fixtureState());
  }

  /** Run a transition (`Transition.linear`) and wait for its end; returns the state it ended in. */
  async transition(transition, options = {}) {
    if (!this.transport || !this._resourceIdentifier) {
      return unreachableResource('transition');
    }
    return runTransition(this, 'fixture', Commands.fixtureTransition(transition), transition, options);
  }

  async setCCT(kelvin, brightness = 1.0) {
    await this.display(Configuration.blackbody(kelvin), Flux.relative(brightness));
  }

  async setChromaticity(x, y, brightness = 1.0) {
    await this.display(Configuration.chromatic(x, y), Flux.relative(brightness));
  }

  async setManual(brightness = 1.0) {
    await this.display(Configuration.manual(), Flux.relative(brightness));
  }
}

export class Source {
  static fromJson(jsonData) {
    const emitters = jsonData.emitters.map((emitter) => Emitter.fromJson(emitter));
    return new Source({
      identifier: jsonData.identifier,
      emitters,
    });
  }

  constructor(options) {
    this.transport = options.transport ?? null;
    this.info = options.info ?? null;
    this.fixture = options.fixture ?? null;
    this._resourceIdentifier = options.info?.identifier ?? null;
    this._identifier = options.identifier ?? normalizeIdentifier(this._resourceIdentifier);
    this._emitters = options.emitters ?? null;
  }

  identifier() {
    return this._identifier ?? normalizeIdentifier(this._resourceIdentifier);
  }

  get identifierString() {
    return this.identifier();
  }

  async emitters() {
    if (this._emitters) {
      return this._emitters;
    }

    if (!this.transport || !this._resourceIdentifier) {
      return unreachableResource('emitters');
    }

    const countMessage = await this.transport.sendCommand(
      Commands.sourceEmitterCount(),
      this._resourceIdentifier,
    );
    const { count } = expectEvent(countMessage, 'source', 'emitter', 'count');

    const emitters = [];
    for (let index = 0; index < count; index += 1) {
      let infoMessage = null;
      try {
        infoMessage = await this.transport.sendCommand(
          Commands.sourceEmitterInfo(index),
          this._resourceIdentifier,
        );
      } catch (error) {
        if (isCommandTimeout(error) && emitters.length > 0) {
          emitLog(this.transport.logger, 'warn', 'source:emitter-info:timeout-stopping-enumeration', {
            source: this.identifier(),
            requestedCount: count,
            discoveredCount: emitters.length,
            failedIndex: index,
            timeoutMs: error.timeoutMs,
          });
          break;
        }
        throw error;
      }

      emitters.push(new Emitter({
        transport: this.transport,
        info: expectEvent(infoMessage, 'source', 'emitter', 'info').info,
        source: this,
      }));
    }

    this._emitters = emitters;
    return emitters;
  }

  async getEmitters() {
    return this.emitters();
  }

  async tensor() {
    const tensors = [];
    for (const emitter of await this.emitters()) {
      tensors.push(await emitter.tensor());
    }
    return tensors;
  }

  /** Display a configuration at a target flux; returns the `{ configuration, flux }` shown. */
  async display(config, flux) {
    if (!this.transport || !this._resourceIdentifier) {
      return unreachableResource('display');
    }
    return showDisplay(this, 'source', Commands.sourceDisplay(config, normalizeFlux(flux)));
  }

  /** The source's current target state, `{ configuration, flux }`. */
  async state() {
    if (!this.transport || !this._resourceIdentifier) {
      return unreachableResource('state');
    }
    return readState(this, 'source', Commands.sourceState());
  }

  /** Run a transition (`Transition.linear`) and wait for its end; returns the state it ended in. */
  async transition(transition, options = {}) {
    if (!this.transport || !this._resourceIdentifier) {
      return unreachableResource('transition');
    }
    return runTransition(this, 'source', Commands.sourceTransition(transition), transition, options);
  }
}

export class Emitter {
  static fromJson(jsonData) {
    return new Emitter({
      identifier: jsonData.identifier,
      spectralData: SpectralData.fromJson(jsonData.spectral_data, `Emitter ${jsonData.identifier}`),
    });
  }

  constructor(options) {
    this.transport = options.transport ?? null;
    this.info = options.info ?? null;
    this.source = options.source ?? null;
    this._resourceIdentifier = options.info?.identifier ?? null;
    this._identifier = options.identifier ?? normalizeIdentifier(this._resourceIdentifier);
    this._spectralData = options.spectralData ?? null;
  }

  identifier() {
    return this._identifier ?? normalizeIdentifier(this._resourceIdentifier);
  }

  get identifierString() {
    return this.identifier();
  }

  /** The relative flux the emitter supports, `{ min, max }`, from its info. */
  async fluxRange() {
    if (!this.info) {
      return unreachableResource('fluxRange');
    }
    return { min: this.info.fluxRange.start.value, max: this.info.fluxRange.end.value };
  }

  async getFluxRange() {
    return this.fluxRange();
  }

  async setFlux(value) {
    if (!this.transport || !this._resourceIdentifier) {
      return unreachableResource('setFlux');
    }

    const message = await this.transport.sendCommand(
      Commands.emitterFluxSet(normalizeFlux(value)),
      this._resourceIdentifier,
    );
    return expectEvent(message, 'emitter', 'fluxSet').flux.value;
  }

  /** The emitter's current target state, `{ flux }` as a ratio from 0 to 1. */
  async state() {
    if (!this.transport || !this._resourceIdentifier) {
      return unreachableResource('state');
    }
    const message = await this.transport.sendCommand(Commands.emitterState(), this._resourceIdentifier);
    expectResource(message, this._resourceIdentifier);
    return expectEvent(message, 'emitter', 'state').state;
  }

  /** The emitter's spectral data metadata, `{ identifier, domain: { start, end }, sampleCount }`. */
  async spectralInfo() {
    if (!this.transport || !this._resourceIdentifier) {
      return unreachableResource('spectralInfo');
    }
    const message = await this.transport.sendCommand(
      Commands.emitterSpectralDataInfo(),
      this._resourceIdentifier,
    );
    return expectEvent(message, 'emitter', 'spectralData', 'info').info;
  }

  async spectralSampleCount() {
    if (!this.transport || !this._resourceIdentifier) {
      if (this._spectralData) {
        return this._spectralData.sampleCount();
      }
      return unreachableResource('spectralSampleCount');
    }
    return (await this.spectralInfo()).sampleCount;
  }

  async getSpectralSampleCount() {
    return this.spectralSampleCount();
  }

  async spectralDomain() {
    if (!this.transport || !this._resourceIdentifier) {
      const wavelengths = this._spectralData?.wavelengths() ?? [];
      return {
        min: wavelengths[0] ?? null,
        max: wavelengths[wavelengths.length - 1] ?? null,
      };
    }

    const { domain } = await this.spectralInfo();
    return { min: domain.start, max: domain.end };
  }

  async getSpectralDomain() {
    return this.spectralDomain();
  }

  async spectralData(onProgress = null) {
    if (this._spectralData) {
      return this._spectralData;
    }

    if (!this.transport || !this._resourceIdentifier) {
      return unreachableResource('spectralData');
    }

    const sampleCount = await this.spectralSampleCount();
    const samples = [];

    let offset = 0;
    while (offset < sampleCount) {
      const batchEnd = Math.min(offset + SPECTRAL_BATCH_SIZE, sampleCount);
      const message = await this.transport.sendCommand(
        Commands.emitterSpectralDataSampleBatch(offset, batchEnd),
        this._resourceIdentifier,
      );

      samples.push(...expectEvent(message, 'emitter', 'spectralData', 'sampleBatch').samples);
      offset = batchEnd;

      if (onProgress) {
        onProgress(offset, sampleCount);
      }
    }

    this._spectralData = new SpectralData(samples, `Emitter ${this.identifier()}`);
    return this._spectralData;
  }

  async getSpectralData(onProgress = null) {
    return (await this.spectralData(onProgress)).samples();
  }

  async tensor() {
    return (await this.spectralData()).tensor();
  }
}

/**
 * Backwards-compatible facade used by the existing demo application.
 *
 * New code should prefer `UsbEnvironment` + `Runtime`.
 */
export class EnodyDevice {
  constructor(options = {}) {
    this.options = options;
    this.runtime = null;
    this.host = null;
    this._pendingListeners = [];
  }

  async connect(existingPort = null) {
    this.runtime = await Runtime.connect(existingPort, this.options);
    for (const listener of this._pendingListeners) {
      this.runtime.onEvent(listener);
    }
    this.host = await this.runtime.host();
    return this.host;
  }

  async disconnect() {
    if (this.runtime) {
      await this.runtime.disconnect();
    }
    this.runtime = null;
    this.host = null;
  }

  get connected() {
    return this.runtime?.isConnected() ?? false;
  }

  get transport() {
    return this.runtime?.transport ?? null;
  }

  onEvent(listener) {
    if (!this.runtime) {
      this._pendingListeners.push(listener);
      return () => {
        this._pendingListeners = this._pendingListeners.filter((candidate) => candidate !== listener);
      };
    }
    return this.runtime.onEvent(listener);
  }
}
