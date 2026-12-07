/**
 * Offline interface tests for the bundled sample data helpers.
 * Run with: node test/interface.test.js
 */

import {
  CONFIGURATION_PRESETS_KEY,
  Commands,
  Configuration,
  Emitter,
  EnodyTransport,
  Fixture,
  Host,
  Flux,
  Network,
  NetworkCredentials,
  NetworkInterface,
  OutdatedError,
  Runtime,
  SENSOR_DATA_STREAMS_KEY,
  SensorStream,
  Source,
  SpectralData,
  Subjects,
  Transition,
  UpdateTarget,
  Version,
  WifiAuth,
  sampleEmitter,
  sampleFixture,
  sampleFixtureJson,
  sampleSource,
} from '../src/index.js';
import { NodeSerialPortAdapter } from '../src/node/serial-provider.js';
import { Transport, UsbJtagSerialReset } from 'esptool-js/bundle.js';
import {
  EventType,
  decodeConfigurationList,
  decodeNetwork,
  decodeNetworkCredentials,
  decodeSensorStreams,
  encodeConfigurationList,
  encodeNetworkList,
  encodeSensorStreams,
} from '../src/message.js';
import { frameBytes, unframeBytes } from '../src/framing.js';
import { PostcardDecoder, PostcardEncoder, uuidFromString, uuidToString, uuidV4 } from '../src/postcard.js';

const HOST_EVENT_INFO = 0;
const HOST_EVENT_NETWORK = 2;
const NETWORK_EVENT_SCAN_START = 1;
const NETWORK_EVENT_SCAN_COMPLETE = 2;

let passed = 0;
let failed = 0;

function assert(condition, message) {
  if (condition) {
    passed++;
  } else {
    failed++;
    console.error(`FAIL: ${message}`);
  }
}

function fakePort() {
  return {
    getInfo() {
      return {
        usbVendorId: 0x303a,
        usbProductId: 0x1001,
      };
    },
  };
}

function assertConfigurationListEq(actual, expected, message) {
  const equal = actual.length === expected.length && actual.every((configuration, index) => {
    const candidate = expected[index];
    if (configuration.type !== candidate.type) {
      return false;
    }

    if (configuration.type === 1) {
      return Math.abs(configuration.kelvin - candidate.kelvin) < 0.01;
    }

    if (configuration.type === 2) {
      return Math.abs(configuration.x - candidate.x) < 1e-5
        && Math.abs(configuration.y - candidate.y) < 1e-5;
    }

    return true;
  });

  assert(equal, message);
}

function hostEventFrame(context, hostEventVariants, encodePayload) {
  const enc = new PostcardEncoder();
  enc.enumVariant(1); // Message::Event
  enc.uuid(uuidV4());
  enc.option(context, (encoder, uuid) => encoder.uuid(uuid));
  enc.option(null, () => {});
  enc.enumVariant(EventType.Host);
  for (const variant of hostEventVariants) enc.enumVariant(variant);
  encodePayload?.(enc);
  return frameBytes(enc.result());
}

function hostInfoFrame(context, version, hostId = uuidV4()) {
  return hostEventFrame(context, [HOST_EVENT_INFO], (enc) => {
    enc.u8(version.major);
    enc.u8(version.minor);
    enc.u16(version.patch);
    enc.uuid(hostId);
  });
}

// A decoded response whose event is `types` deep (`'runtime', 'setting', 'get'`), holding `payload`.
function response(types, payload = {}, resource = null) {
  let event = { type: types[types.length - 1], ...payload };
  for (let index = types.length - 2; index >= 0; index -= 1) {
    event = { type: types[index], event };
  }
  return { type: 'event', identifier: uuidV4(), context: null, resource, event };
}

const startsWith = (bytes, prefix) => prefix.every((byte, index) => bytes[index] === byte);

const HOST_INFO = { identifier: uuidFromString('12345678-1234-1234-1234-123456789abc'), version: new Version(0, 3, 0) };

// A serial port that answers each command frame through `answer(commandBytes, identifier)`, which
// returns response frames, and records the commands it was sent.
function devicePort(answer) {
  const sent = [];
  const queue = [];
  let wake = null;
  const port = {
    sent,
    async open() {},
    async setSignals() {},
    async close() {},
    getInfo: () => ({ usbVendorId: 0x303a, usbProductId: 0x1001 }),
    writable: {
      getWriter: () => ({
        async write(frame) {
          const dec = new PostcardDecoder(unframeBytes(frame));
          dec.enumVariant();
          const identifier = dec.uuid();
          dec.option((d) => d.uuid());
          dec.option((d) => d.uuid());
          const commandBytes = dec.data.slice(dec.pos);
          sent.push(Array.from(commandBytes));
          queue.push(...answer(commandBytes, identifier));
          wake?.();
        },
        releaseLock() {},
      }),
    },
    readable: {
      getReader() {
        let closed = false;
        return {
          async read() {
            while (queue.length === 0 && !closed) {
              await new Promise((resolve) => { wake = resolve; });
            }
            return closed ? { value: undefined, done: true } : { value: queue.shift(), done: false };
          },
          async cancel() {
            closed = true;
            wake?.();
          },
          releaseLock() {},
        };
      },
    },
  };
  return port;
}

const fixtureJson = sampleFixtureJson();

function spectralMeasurementsFromJson(spectralDataJson) {
  if (Array.isArray(spectralDataJson)) {
    return spectralDataJson.map((sample) => sample.measurement);
  }
  return spectralDataJson.values;
}

// --- Emitter deserialization ---
{
  const emitterJson = fixtureJson.sources[0].emitters[0];
  const emitter = Emitter.fromJson(emitterJson);
  const spectralData = await emitter.spectralData();
  const expectedMeasurements = spectralMeasurementsFromJson(emitterJson.spectral_data);

  assert(emitter.identifier() === emitterJson.identifier, 'Emitter identifier matches JSON');
  assert(spectralData instanceof SpectralData, 'Emitter spectral data is a SpectralData instance');
  assert(spectralData.sampleCount() === expectedMeasurements.length, 'Emitter sample count matches JSON');
  assert(spectralData.measurements()[0] === expectedMeasurements[0], 'Emitter measurements are loaded');
}

// --- Source deserialization ---
{
  const sourceJson = fixtureJson.sources[0];
  const source = Source.fromJson(sourceJson);
  const emitters = await source.emitters();

  assert(source.identifier() === sourceJson.identifier, 'Source identifier matches JSON');
  assert(emitters.length === sourceJson.emitters.length, 'Source emitter count matches JSON');
}

// --- Source emitter enumeration overreported by firmware ---
{
  let infoAttempts = 0;
  const timeout = new Error('Command timeout (2000ms)');
  timeout.code = 'ENODY_COMMAND_TIMEOUT';
  timeout.timeoutMs = 2000;

  const source = new Source({
    info: { identifier: 'source-id' },
    transport: {
      async sendCommand(commandBytes) {
        if (startsWith(commandBytes, [5, 2, 0])) {
          return response(['source', 'emitter', 'count'], { count: 3 });
        }

        if (startsWith(commandBytes, [5, 2, 1])) {
          infoAttempts++;
          if (commandBytes[3] === 0) {
            return response(['source', 'emitter', 'info'], {
              info: { identifier: 'emitter-id', fluxRange: { start: Flux.relative(0), end: Flux.relative(1) } },
            });
          }
          throw timeout;
        }

        throw new Error(`Unexpected command ${Array.from(commandBytes).join(',')}`);
      },
    },
  });

  const emitters = await source.emitters();
  assert(emitters.length === 1, 'Source.emitters stops after timeout on overreported emitter count');
  assert(infoAttempts === 2, 'Source.emitters stops at the first timed-out extra emitter');
}

// --- Fixture deserialization ---
{
  const fixture = Fixture.fromJson(fixtureJson);
  const sources = await fixture.sources();

  assert(fixture.identifier() === fixtureJson.identifier, 'Fixture identifier matches JSON');
  assert(sources.length === fixtureJson.sources.length, 'Fixture source count matches JSON');
}

// --- Bundled helpers ---
{
  const fixture = sampleFixture();
  const source = sampleSource();
  const emitter = sampleEmitter();

  assert(!!fixture.identifier(), 'sampleFixture returns a fixture');
  assert(!!source.identifier(), 'sampleSource returns a source');
  assert(!!emitter.identifier(), 'sampleEmitter returns an emitter');
}

// --- Runtime answers its host from Host Info alone ---
{
  const runtime = new Runtime({
    connected: true,
    async sendCommand(commandBytes) {
      throw new Error(`Unexpected command ${Array.from(commandBytes).join(',')}`);
    },
  }, HOST_INFO);

  const host = await runtime.host();
  assert(host.identifier() === uuidToString(HOST_INFO.identifier), 'Runtime.host returns the Host Info host');
  assert(host.versionString === '0.3.0', 'Runtime.host keeps the Host Info version');
  assert(runtime.versionString === '0.3.0', 'Runtime.version is the host version');
}

// --- A runtime made from a transport alone asks Host Info when its host is asked for ---
{
  const port = devicePort((commandBytes, identifier) => (
    startsWith(commandBytes, [1, 0]) ? [hostInfoFrame(identifier, new Version(0, 3, 0))] : []
  ));
  const transport = new EnodyTransport();
  await transport.connect(port);
  const runtime = new Runtime(transport);
  assert(runtime.version() === null && port.sent.length === 0, 'A runtime made from a transport sends nothing until asked');
  const host = await runtime.host();
  await runtime.host();
  assert(host.versionString === '0.3.0', 'Runtime.host asks the host it was not given');
  assert(runtime.versionString === '0.3.0', 'Runtime.version is the host version once asked');
  assert(port.sent.length === 1 && startsWith(port.sent[0], [1, 0]), 'Runtime.host asks Host Info once');
  await transport.disconnect();
}

// --- An outdated host is sent nothing but Host Info ---
{
  const port = devicePort((commandBytes, identifier) => (
    startsWith(commandBytes, [1, 0]) ? [hostInfoFrame(identifier, new Version(0, 2, 5))] : []
  ));
  const runtime = await Runtime.connect(port);
  assert(runtime.versionString === '0.2.5', 'Runtime.connect reaches a 0.2.5 host');

  let refusal = null;
  try {
    await runtime.configurationPresets();
  } catch (error) {
    refusal = error;
  }
  assert(refusal instanceof OutdatedError, 'A command to a 0.2.5 host fails with OutdatedError');
  assert(refusal?.version?.toString() === '0.2.5', 'OutdatedError carries the host version');
  assert(
    port.sent.length === 1 && startsWith(port.sent[0], [1, 0]),
    `Only Host Info reaches a 0.2.5 host (${JSON.stringify(port.sent)})`,
  );
  await runtime.disconnect();
}

// --- A transport asks Host Info before the first other command, once ---
{
  let hostInfoCount = 0;
  const port = devicePort((commandBytes, identifier) => {
    if (startsWith(commandBytes, [1, 0])) {
      hostInfoCount++;
      return [hostInfoFrame(identifier, new Version(0, 3, 0))];
    }
    if (startsWith(commandBytes, [4, 3])) {
      const enc = new PostcardEncoder();
      enc.enumVariant(1);
      enc.uuid(uuidV4());
      enc.option(identifier, (encoder, uuid) => encoder.uuid(uuid));
      enc.option(null);
      enc.enumVariant(EventType.Fixture);
      enc.enumVariant(3);
      enc.enumVariant(1);
      enc.f32(2700);
      enc.enumVariant(0);
      enc.f32(0.5);
      return [frameBytes(enc.result())];
    }
    return [];
  });
  const transport = new EnodyTransport();
  await transport.connect(port);
  const first = await transport.sendCommand(Commands.fixtureState());
  await transport.sendCommand(Commands.fixtureState());
  assert(first.event.event.state.configuration.kelvin === 2700, 'A gated command reaches a 0.3.0 host');
  assert(hostInfoCount === 1, `The transport asks Host Info once per connection (${hostInfoCount})`);
  assert(startsWith(port.sent[0], [1, 0]), 'Host Info goes before the first other command');
  await transport.disconnect();
  assert(transport.hostVersion === null, 'A disconnected transport forgets the host version');
}

// --- Host WiFi setup helpers ---
{
  const networks = [
    Network.wifi({
      ssid: 'Studio WiFi',
      rssi: -51,
      auth: WifiAuth.Secured,
    }),
  ];
  let scanOptions = null;
  let joinNetwork = null;
  let joinCredentials = null;

  let scanInterface = null;
  let joinInterface = null;
  const host = new Host({
    async sendCommand(commandBytes, resource, context, options) {
      if (startsWith(commandBytes, [1, 2, 1])) {
        scanOptions = options;
        scanInterface = commandBytes[3];
        return response(['host', 'network', 'scanComplete'], { networks });
      }

      if (startsWith(commandBytes, [1, 2, 2])) {
        const decoder = new PostcardDecoder(commandBytes.slice(3));
        joinInterface = decoder.enumVariant();
        joinNetwork = decodeNetwork(decoder);
        joinCredentials = decodeNetworkCredentials(decoder);
        return response(['host', 'network', 'joinComplete'], { network: joinNetwork });
      }

      throw new Error(`Unexpected command ${Array.from(commandBytes).join(',')}`);
    },
  }, {
    identifier: 'host-id',
    version: new Version(1, 2, 3),
  });

  const scanned = await host.wifiScan();
  await host.wifiJoin('Studio WiFi', 'secret-pass');

  assert(scanned[0].network.ssid === 'Studio WiFi', 'Host.wifiScan returns WiFi networks');
  assert(typeof scanOptions.responsePredicate === 'function', 'Host.wifiScan waits for scan completion');
  assert(joinNetwork.network.ssid === 'Studio WiFi', 'Host.wifiJoin encodes target SSID');
  assert(joinCredentials.credentials.password === 'secret-pass', 'Host.wifiJoin encodes password credentials');
  assert(scanInterface === NetworkInterface.Wifi && joinInterface === NetworkInterface.Wifi, 'Host Wi-Fi helpers name the Wi-Fi interface');
}

// --- Transport waits for terminal correlated WiFi event ---
{
  const transport = new EnodyTransport();
  transport.port = {};
  transport.writer = { write: async () => {} };
  transport.hostVersion = new Version(0, 3, 0);

  const networks = [Network.wifi({ ssid: 'Studio WiFi', auth: WifiAuth.Secured })];
  const pending = transport.sendCommand(
    Commands.hostNetworkScan(NetworkInterface.Wifi, [Network.wifi()]),
    null,
    null,
    {
      timeoutMs: 100,
      responsePredicate: (message) => message.event?.event?.event?.type === 'scanComplete',
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 0));

  const [contextId] = transport.pendingRequests.keys();
  const context = uuidFromString(contextId);

  transport._handleFrame(hostEventFrame(context, [HOST_EVENT_NETWORK, NETWORK_EVENT_SCAN_START], (enc) => {
    encodeNetworkList(enc, [Network.wifi()]);
  }));
  assert(transport.pendingRequests.has(contextId), 'Transport keeps WiFi scan pending after start event');

  transport._handleFrame(hostEventFrame(context, [HOST_EVENT_NETWORK, NETWORK_EVENT_SCAN_COMPLETE], (enc) => {
    encodeNetworkList(enc, networks);
  }));
  const message = await pending;
  assert(!transport.pendingRequests.has(contextId), 'Transport clears WiFi scan after complete event');
  assert(message.event.event.event.networks[0].network.ssid === 'Studio WiFi', 'Transport resolves with scan completion');
}

// --- Subscriptions ---
{
  const sent = [];
  const runtime = new Runtime({
    connected: true,
    async sendCommand(commandBytes) {
      sent.push(Array.from(commandBytes));
      if (startsWith(commandBytes, [2, 5, 0])) return response(['runtime', 'subscription', 'count'], { count: 2 });
      if (startsWith(commandBytes, [2, 5, 1])) {
        const filter = commandBytes[3] === 0 ? Subjects.fixtureState : Subjects.internal;
        return response(['runtime', 'subscription', 'info'], { filter });
      }
      if (startsWith(commandBytes, [2, 5, 2])) return response(['runtime', 'subscription', 'add'], { filter: Subjects.internal });
      if (startsWith(commandBytes, [2, 5, 3])) return response(['runtime', 'subscription', 'remove'], { filter: Subjects.internal });
      if (startsWith(commandBytes, [2, 5, 4])) return response(['runtime', 'subscription', 'clear']);
      throw new Error(`Unexpected command ${Array.from(commandBytes).join(',')}`);
    },
  }, HOST_INFO);

  await runtime.unsubscribeAll();
  await runtime.subscribe(Subjects.internal);
  const filters = await runtime.subscriptions();
  await runtime.unsubscribe(Subjects.internal);
  assert(
    JSON.stringify(filters) === JSON.stringify([Subjects.fixtureState, Subjects.internal]),
    'Runtime.subscriptions reads every filter in order',
  );
  assert(
    JSON.stringify(sent.map((bytes) => bytes.slice(0, 3))) === JSON.stringify([[2, 5, 4], [2, 5, 2], [2, 5, 0], [2, 5, 1], [2, 5, 1], [2, 5, 3]]),
    'Runtime subscription methods send Clear, Add, Count, Info, Info, Remove',
  );

  let wrongAnswer = null;
  const confused = new Runtime({
    connected: true,
    async sendCommand() {
      return response(['runtime', 'subscription', 'remove'], { filter: Subjects.internal });
    },
  }, HOST_INFO);
  try {
    await confused.subscribe(Subjects.internal);
  } catch (error) {
    wrongAnswer = error;
  }
  assert(/Unexpected response/.test(wrongAnswer?.message), 'Runtime.subscribe refuses an answer to another command');
}

// --- Fixture transitions wait for their end ---
{
  const fixtureId = uuidV4();
  let transitionOptions = null;
  const target = { configuration: Configuration.blackbody(2700), flux: Flux.relative(0.5) };
  const fixture = new Fixture({
    info: { identifier: fixtureId },
    transport: {
      async sendCommand(commandBytes, resource, context, options) {
        if (startsWith(commandBytes, [4, 4])) {
          transitionOptions = options;
          return response(['fixture', 'transitionEnd'], { transition: {}, state: target }, fixtureId);
        }
        if (startsWith(commandBytes, [4, 3])) {
          return response(['fixture', 'state'], { state: target }, uuidV4());
        }
        throw new Error(`Unexpected command ${Array.from(commandBytes).join(',')}`);
      },
    },
  });

  const ended = await fixture.transition(Transition.linear(target, 1500));
  assert(ended === target, 'Fixture.transition returns the state it ended in');
  assert(transitionOptions.timeoutMs === 3500, 'Fixture.transition waits its duration and two seconds');
  assert(
    transitionOptions.responsePredicate(response(['fixture', 'transitionEnd']))
      && !transitionOptions.responsePredicate(response(['fixture', 'transitionStart'])),
    'Fixture.transition waits past TransitionStart for TransitionEnd',
  );

  let wrongResource = null;
  try {
    await fixture.state();
  } catch (error) {
    wrongResource = error;
  }
  assert(/another resource/.test(wrongResource?.message), 'Fixture.state refuses an answer from another resource');
}

// --- Emitters read flux range from info and spectral data in batches ---
{
  const sent = [];
  const transport = {
    async sendCommand(commandBytes) {
      sent.push(Array.from(commandBytes));
      if (startsWith(commandBytes, [6, 2, 0])) {
        return response(['emitter', 'spectralData', 'info'], {
          info: { identifier: uuidV4(), domain: { start: 380, end: 420 }, sampleCount: 41 },
        });
      }
      if (startsWith(commandBytes, [6, 2, 2])) {
        const dec = new PostcardDecoder(commandBytes.slice(3));
        const start = dec.u32();
        const end = dec.u32();
        const samples = [];
        for (let index = start; index < end; index += 1) samples.push({ wavelength: 380 + index, measurement: index / 40 });
        return response(['emitter', 'spectralData', 'sampleBatch'], { samples });
      }
      throw new Error(`Unexpected command ${Array.from(commandBytes).join(',')}`);
    },
  };
  const emitter = new Emitter({
    transport,
    info: { identifier: uuidV4(), fluxRange: { start: Flux.relative(0), end: Flux.relative(0.8) } },
  });

  const range = await emitter.fluxRange();
  assert(range.min === 0 && Math.abs(range.max - 0.8) < 1e-6 && sent.length === 0, 'Emitter.fluxRange reads its info without a command');

  const spectralData = await emitter.spectralData();
  assert(spectralData.sampleCount() === 41 && spectralData.wavelengths()[40] === 420, 'Emitter.spectralData reads every sample');
  assert(
    JSON.stringify(sent.map((bytes) => bytes.slice(0, 5))) === JSON.stringify([[6, 2, 0], [6, 2, 2, 0, 32], [6, 2, 2, 32, 41]]),
    'Emitter.spectralData asks Info, then batches of 32',
  );
}

// --- Tensors keep one command in flight ---
{
  let inFlight = 0;
  let mostInFlight = 0;
  const transport = {
    async sendCommand(commandBytes) {
      inFlight++;
      mostInFlight = Math.max(mostInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 0));
      inFlight--;
      if (startsWith(commandBytes, [6, 2, 0])) {
        return response(['emitter', 'spectralData', 'info'], {
          info: { identifier: uuidV4(), domain: { start: 380, end: 381 }, sampleCount: 2 },
        });
      }
      if (startsWith(commandBytes, [6, 2, 2])) {
        return response(['emitter', 'spectralData', 'sampleBatch'], {
          samples: [{ wavelength: 380, measurement: 0 }, { wavelength: 381, measurement: 1 }],
        });
      }
      throw new Error(`Unexpected command ${Array.from(commandBytes).join(',')}`);
    },
  };
  const emitter = () => new Emitter({ transport, info: { identifier: uuidV4() } });
  const source = () => new Source({ transport, info: { identifier: uuidV4() }, emitters: [emitter(), emitter()] });
  const fixture = new Fixture({ transport, info: { identifier: uuidV4() }, sources: [source(), source()] });

  const tensors = await fixture.tensor();
  assert(tensors.length === 2 && tensors.every((emitters) => emitters.length === 2), 'Fixture.tensor returns a tensor per source and emitter');
  assert(mostInFlight === 1, `Fixture.tensor keeps one command in flight (${mostInFlight})`);
}

// --- Transport clears RTS before DTR on macOS only ---
{
  function signalPort(calls) {
    return {
      async open() {
        calls.push('open');
      },
      async setSignals(signals) {
        calls.push(JSON.stringify(signals));
      },
      async close() {
        calls.push('close');
      },
      writable: {
        getWriter: () => ({ write: async () => {}, releaseLock() {} }),
      },
      readable: {
        getReader() {
          let finish = null;
          return {
            read: () => new Promise((resolve) => {
              finish = resolve;
            }),
            cancel: async () => finish?.({ value: undefined, done: true }),
            releaseLock() {},
          };
        },
      },
      getInfo: () => ({ usbVendorId: 0x303a, usbProductId: 0x1001 }),
    };
  }

  async function openingSignals(navigator) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { value: navigator, configurable: true });
    try {
      const calls = [];
      const transport = new EnodyTransport();
      await transport.connect(signalPort(calls));
      await transport.disconnect();
      return calls.join(' ');
    } finally {
      if (descriptor) {
        Object.defineProperty(globalThis, 'navigator', descriptor);
      } else {
        delete globalThis.navigator;
      }
    }
  }

  const bothAtOnce = 'open {"dataTerminalReady":false,"requestToSend":false} close';
  assert(
    await openingSignals({ userAgentData: { platform: 'macOS' }, platform: 'MacIntel' })
      === 'open {"requestToSend":false} {"dataTerminalReady":false} close',
    'Transport clears RTS, then DTR, when Chromium reports macOS',
  );
  assert(
    await openingSignals({ platform: 'MacIntel' })
      === 'open {"requestToSend":false} {"dataTerminalReady":false} close',
    'Transport clears RTS, then DTR, when navigator.platform names a Mac',
  );
  assert(
    await openingSignals({ userAgentData: { platform: 'Windows' }, platform: 'Win32' }) === bothAtOnce,
    'Transport clears DTR and RTS in one call on Windows',
  );
  assert(
    await openingSignals({ platform: 'Linux x86_64' }) === bothAtOnce,
    'Transport clears DTR and RTS in one call on Linux',
  );
}

// --- Node adapter reports a port's USB IDs as WebSerial does ---
{
  const adapter = new NodeSerialPortAdapter({ path: '/dev/cu.test', vendorId: '303a', productId: '1001' });
  const info = adapter.getInfo();
  assert(info.usbVendorId === 0x303a && info.usbProductId === 0x1001, 'Node adapter reports USB vendor and product IDs');
  assert(new Transport(adapter).getPid() === 0x1001, 'esptool-js sees a USB Serial/JTAG port on Node');
}

// --- esptool-js lets go of a Node port's reader before it closes the port ---
{
  const adapter = new NodeSerialPortAdapter({ path: '/dev/cu.test' });
  let pendingAtClose = null;
  adapter._closed = false;
  adapter._port = {
    close(callback) {
      pendingAtClose = adapter._pendingReads.length;
      adapter._closed = true;
      adapter.cancelReads();
      callback(null);
    },
  };
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  const transport = new Transport(adapter);
  transport.readLoop();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await transport.disconnect();
  await new Promise((resolve) => setTimeout(resolve, 10));
  process.off('unhandledRejection', onUnhandled);
  assert(
    pendingAtClose === 0 && unhandled.length === 0,
    `esptool-js cancels its read before closing a Node port (${pendingAtClose} pending, ${unhandled.length} unhandled)`,
  );
}

// --- Node adapter walks esptool's USB-JTAG reset as WebSerial does ---
{
  const lines = [];
  const adapter = new NodeSerialPortAdapter({ path: '/dev/cu.test' });
  adapter._port = {
    set(flags, callback) {
      lines.push(`${Number(flags.dtr)}${Number(flags.rts)}`);
      callback(null);
    },
  };
  await new UsbJtagSerialReset(new Transport(adapter)).reset();
  const walk = lines.filter((state, index) => state !== lines[index - 1]).join(' ');
  assert(walk === '10 00 10 11 01 00', `Node adapter keeps the line setSignals is not given (DTR RTS: ${walk})`);
}

// --- Runtime configuration presets ---
{
  const expectedPresets = [
    Configuration.blackbody(2700),
    Configuration.chromatic(0.3127, 0.3290),
  ];
  const presetBytes = new PostcardEncoder();
  encodeConfigurationList(presetBytes, expectedPresets);
  let savedPresetBytes = null;
  let deleteKey = null;

  const runtime = new Runtime({
    connected: true,
    async sendCommand(commandBytes) {
      if (startsWith(commandBytes, [2, 3, 0])) {
        return response(['runtime', 'setting', 'get'], {
          key: CONFIGURATION_PRESETS_KEY,
          setting: { type: 'public', bytes: presetBytes.result() },
        });
      }

      if (startsWith(commandBytes, [2, 3, 1])) {
        const decoder = new PostcardDecoder(commandBytes.slice(3));
        const key = decoder.string();
        savedPresetBytes = decoder.bytes();
        return response(['runtime', 'setting', 'set'], { key });
      }

      if (startsWith(commandBytes, [2, 3, 2])) {
        const decoder = new PostcardDecoder(commandBytes.slice(3));
        deleteKey = decoder.string();
        return response(['runtime', 'setting', 'delete'], { key: deleteKey });
      }

      throw new Error(`Unexpected command ${Array.from(commandBytes).join(',')}`);
    },
  }, HOST_INFO);

  const presets = await runtime.configurationPresets();
  assertConfigurationListEq(
    presets,
    expectedPresets,
    'Runtime.configurationPresets loads stored configurations',
  );

  await runtime.setConfigurationPresets(expectedPresets);
  assertConfigurationListEq(
    decodeConfigurationList(new PostcardDecoder(savedPresetBytes)),
    expectedPresets,
    'Runtime.setConfigurationPresets stores postcard-encoded configuration lists',
  );

  await runtime.setConfigurationPresets([]);
  assert(deleteKey === CONFIGURATION_PRESETS_KEY, 'Runtime.setConfigurationPresets([]) deletes the preset setting');
}

// --- Runtime sensor data streams ---
{
  const expectedStreams = [SensorStream.FDC1004];
  const streamBytes = new PostcardEncoder();
  encodeSensorStreams(streamBytes, expectedStreams);
  let savedStreamBytes = null;

  const runtime = new Runtime({
    connected: true,
    async sendCommand(commandBytes) {
      if (startsWith(commandBytes, [2, 3, 0])) {
        return response(['runtime', 'setting', 'get'], {
          key: SENSOR_DATA_STREAMS_KEY,
          setting: { type: 'public', bytes: streamBytes.result() },
        });
      }

      if (startsWith(commandBytes, [2, 3, 1])) {
        const decoder = new PostcardDecoder(commandBytes.slice(3));
        const key = decoder.string();
        savedStreamBytes = decoder.bytes();
        return response(['runtime', 'setting', 'set'], { key });
      }

      throw new Error(`Unexpected command ${Array.from(commandBytes).join(',')}`);
    },
  }, HOST_INFO);

  const streams = await runtime.sensorDataStreams();
  assert(streams.length === 1 && streams[0] === SensorStream.FDC1004, 'Runtime.sensorDataStreams loads enabled streams');

  await runtime.setSensorDataStreams(expectedStreams);
  const savedStreams = decodeSensorStreams(new PostcardDecoder(savedStreamBytes));
  assert(savedStreams.length === 1 && savedStreams[0] === SensorStream.FDC1004, 'Runtime.setSensorDataStreams stores postcard-encoded stream lists');

  await runtime.disableSensorDataStreams();
  const disabledStreams = decodeSensorStreams(new PostcardDecoder(savedStreamBytes));
  assert(disabledStreams.length === 0, 'Runtime.disableSensorDataStreams stores an empty stream list');
}

// --- Manual firmware image flashing requires an explicit offset ---
{
  const target = new UpdateTarget({});
  let failedAsExpected = false;
  try {
    await target.flashFirmwareImage(new Uint8Array([0x01]));
  } catch (error) {
    failedAsExpected = error.message.includes('options.offset');
  }

  assert(failedAsExpected, 'UpdateTarget.flashFirmwareImage requires an explicit offset');
}

// --- Recovery targets can look up firmware by cached host identifier ---
{
  const hostId = '87654321-4321-4321-4321-cba987654321';
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push(url);
    return new Response(JSON.stringify({
      versions: [{ version: '2.0.0', installs: [{ method: 'recover', regions: [] }] }],
    }));
  };

  const target = UpdateTarget.fromRecoveryPort(fakePort(), {
    hostIdentifier: hostId,
    hostVersion: 'unknown',
    apiUrl: 'https://api.example',
    fetch: fetchImpl,
    serial: {
      getPorts: async () => [],
      requestPort: async () => fakePort(),
    },
  });

  const versions = await target.availableFirmware();

  assert(target.identifier() === hostId, 'UpdateTarget recovery mode uses cached host identifier');
  assert(versions[0] === '2.0.0', 'UpdateTarget recovery mode fetches the firmware offer');
  assert(requests[0] === `https://api.example/hosts/${hostId}/firmware`, 'UpdateTarget recovery mode uses cached host identifier in the offer URL');
}

console.log(`\nResults: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
