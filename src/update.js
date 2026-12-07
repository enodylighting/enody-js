/**
 * Firmware update helpers for EP01 devices.
 *
 * For a host, `UpdateTarget` reads the versions `api.enody.lighting` offers
 * its identifier, writes a version's `recover` install through the chip's ROM
 * bootloader, and waits for the host to come back running that version. Every
 * region is downloaded and checked against the offer before anything is
 * written.
 *
 * Firmware older than 0.3.0 keeps its settings in a layout only 0.3.0
 * migrates. Updating such a host to a later version writes 0.3.0 first and
 * waits for the host to come back running it, then writes the version asked
 * for.
 *
 * The browser SDK cannot enumerate USB serial numbers the way the native
 * SDKs do, so `macAddress()` returns `null`.
 */

import { Runtime, UsbEnvironment } from './device.js';
import { FIRMWARE_VERSION_MIN, Version } from './message.js';
import {
  DEFAULT_FLASH_SIZE,
  DEFAULT_FLASH_BAUDRATE,
  DEFAULT_INITIAL_BAUDRATE,
  ESPFlasher,
  FlashProgressTracker,
  isSerialDisconnectError,
} from './esp-flasher.js';

export const DEFAULT_FIRMWARE_API_URL = 'https://api.enody.lighting';
const UPDATE_VERIFY_TIMEOUT = 30000;
const UPDATE_VERIFY_DELAY = 3000;
const VERSION_PART = /^\+?[0-9]+$/;
const WHOLE_SECONDS = /^[0-9]+$/;

/** The problem `type` of every refusal the firmware API answers, whatever the reason. */
export const NOT_FOUND_PROBLEM = 'https://api.enody.lighting/problems/not-found';

/**
 * The firmware API answered other than 200. `problemType` is the `type` of
 * the refusal's `application/problem+json` body, and `retryAfter` the whole
 * seconds a rate limit or an outage asks a client to wait; each is null when
 * the answer did not say.
 */
export class FirmwareApiError extends Error {
  constructor(url, status, problemType, retryAfter) {
    const wait = retryAfter === null ? '' : `, retry in ${retryAfter} s`;
    super(`Failed to fetch ${url}: ${status}${wait}`);
    this.name = 'FirmwareApiError';
    this.status = status;
    this.problemType = problemType;
    this.retryAfter = retryAfter;
  }
}

async function readProblemType(response) {
  const mediaType = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  if (mediaType !== 'application/problem+json') {
    return null;
  }
  const problem = await response.json().catch(() => null);
  return typeof problem?.type === 'string' ? problem.type : null;
}

function readRetryAfter(response) {
  const value = response.headers.get('Retry-After')?.trim() ?? '';
  return WHOLE_SECONDS.test(value) ? Number(value) : null;
}

function parseFirmwareVersion(text) {
  const parts = String(text).split('.');
  if (parts.length !== 3 || !parts.every((part) => VERSION_PART.test(part))) {
    return null;
  }

  const [major, minor, patch] = parts.map(Number);
  if (major > 0xff || minor > 0xff || patch > 0xffff) {
    return null;
  }
  return new Version(major, minor, patch);
}

function runningVersion(version) {
  if (version instanceof Version) {
    return version;
  }
  return parseFirmwareVersion(version ?? '') ?? new Version();
}

function offeredVersion(entry) {
  const version = parseFirmwareVersion(entry.version);
  if (!version) {
    throw new Error(`Version ${entry.version} is not major.minor.patch`);
  }
  return version;
}

/**
 * The offered versions to write in turn to take a host running `current` to
 * `selected`, each with the version the host then reports. Firmware older than
 * FIRMWARE_VERSION_MIN keeps its settings where only that version moves them
 * from, so such a host asked for a later version takes it first.
 */
function installPlan(current, versions, selected) {
  const target = offeredVersion(selected);
  if (current.compare(FIRMWARE_VERSION_MIN) >= 0 || target.compare(FIRMWARE_VERSION_MIN) <= 0) {
    return [{ version: target, entry: selected }];
  }

  const bridge = versions.find((entry) => parseFirmwareVersion(entry.version)?.compare(FIRMWARE_VERSION_MIN) === 0);
  if (!bridge) {
    throw new Error(`Firmware ${current} needs ${FIRMWARE_VERSION_MIN} first, which is not offered.`);
  }
  return [{ version: FIRMWARE_VERSION_MIN, entry: bridge }, { version: target, entry: selected }];
}

function newestFirst(versions) {
  return versions
    .map((entry) => ({ entry, version: parseFirmwareVersion(entry.version) }))
    .filter(({ version }) => version !== null)
    .sort((left, right) => right.version.compare(left.version));
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isU32(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

function readRegion(region) {
  if (!isObject(region)) {
    return null;
  }

  const { name, offset, length, sha256, href } = region;
  if (typeof name !== 'string' || !isU32(offset) || !isU32(length)
    || typeof sha256 !== 'string' || typeof href !== 'string') {
    return null;
  }
  return { name, offset, length, sha256, href };
}

/**
 * The versions of a `GET /hosts/{host}/firmware` answer, each with the regions
 * of its first `recover` install or null, or null when the answer is not an
 * offer. Members the contract does not name and installs whose method is not
 * `recover` are skipped, as the contract asks of clients.
 */
function readOffer(document) {
  if (!isObject(document) || !Array.isArray(document.versions)) {
    return null;
  }

  const versions = [];
  for (const entry of document.versions) {
    if (!isObject(entry) || typeof entry.version !== 'string' || !Array.isArray(entry.installs)) {
      return null;
    }

    let regions = null;
    for (const install of entry.installs) {
      if (!isObject(install) || typeof install.method !== 'string') {
        return null;
      }
      if (install.method !== 'recover') {
        continue;
      }
      if (!Array.isArray(install.regions)) {
        return null;
      }

      const read = install.regions.map(readRegion);
      if (read.includes(null)) {
        return null;
      }
      regions ??= read;
    }
    versions.push({ version: entry.version, regions });
  }
  return versions;
}

function recoverRegions(entry) {
  if (!entry.regions) {
    throw new Error(`${entry.version} has no recover install.`);
  }
  return entry.regions;
}

function resolveHref(href, apiUrl) {
  try {
    return new URL(href, new URL(apiUrl, globalThis.location?.href)).href;
  } catch (error) {
    throw new Error(`Failed to resolve ${href}`);
  }
}

function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) {
    return reason;
  }

  const error = new Error(reason === undefined ? 'Operation aborted' : String(reason));
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw abortError(signal);
  }
}

function wait(milliseconds, signal = null) {
  if (signal?.aborted) {
    return Promise.reject(abortError(signal));
  }

  return new Promise((resolve, reject) => {
    let timeoutId = null;

    const cleanup = () => {
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      signal?.removeEventListener?.('abort', onAbort);
    };

    const onAbort = () => {
      cleanup();
      reject(abortError(signal));
    };

    timeoutId = setTimeout(() => {
      cleanup();
      resolve();
    }, milliseconds);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function diagnosticDetail(detail) {
  if (detail === undefined) {
    return '';
  }

  try {
    return ` ${JSON.stringify(detail)}`;
  } catch (error) {
    return ` ${String(detail)}`;
  }
}

function diagnosticLog(onLog, message, detail = undefined) {
  onLog?.(`sdk:update:${message}${diagnosticDetail(detail)}`);
}

function serialPortInfo(port) {
  try {
    return typeof port?.getInfo === 'function' ? port.getInfo() : null;
  } catch (error) {
    return null;
  }
}

function serialPortsMatch(left, right) {
  if (!left || !right) {
    return false;
  }

  if (left === right) {
    return true;
  }

  const leftInfo = serialPortInfo(left);
  const rightInfo = serialPortInfo(right);
  if (!leftInfo || !rightInfo) {
    return false;
  }

  return leftInfo.usbVendorId === rightInfo.usbVendorId
    && leftInfo.usbProductId === rightInfo.usbProductId;
}

function formatUsbId(value) {
  return value === undefined ? undefined : `0x${value.toString(16).padStart(4, '0')}`;
}

function summarizePort(port) {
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

function summarizePayloads(payloads) {
  return payloads.map((payload, index) => ({
    index,
    address: `0x${payload.address.toString(16)}`,
    byteLength: payload.data.length,
  }));
}

function serialEventTarget(serial) {
  if (serial?.addEventListener && serial?.removeEventListener) {
    return serial;
  }

  const browserSerial = globalThis.navigator?.serial;
  if (browserSerial?.addEventListener && browserSerial?.removeEventListener) {
    return browserSerial;
  }

  return null;
}

function serialEventSupported(serial, type) {
  return Boolean(serialEventTarget(serial) && type);
}

function waitForSerialEvent(serial, type, options = {}) {
  const target = serialEventTarget(serial);
  if (!target || !type) {
    return Promise.resolve(null);
  }

  if (options.signal?.aborted) {
    return Promise.reject(abortError(options.signal));
  }

  return new Promise((resolve, reject) => {
    let timeoutId = null;

    const cleanup = () => {
      target.removeEventListener(type, onEvent);
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
      }
      options.signal?.removeEventListener?.('abort', onAbort);
    };

    const onEvent = (event) => {
      cleanup();
      resolve(event);
    };

    const onAbort = () => {
      cleanup();
      reject(abortError(options.signal));
    };

    target.addEventListener(type, onEvent);
    options.signal?.addEventListener?.('abort', onAbort, { once: true });

    if (Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
      timeoutId = setTimeout(() => {
        cleanup();
        reject(new Error(`Timed out waiting for WebSerial ${type} event`));
      }, options.timeoutMs);
    }
  });
}

async function sha256Hex(data) {
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

async function checkRegion(region, data) {
  if (data.length !== region.length) {
    throw new Error(
      `Region ${region.name} size mismatch: expected ${region.length} bytes, got ${data.length}`,
    );
  }

  const hash = await sha256Hex(data);
  if (hash !== region.sha256) {
    throw new Error(`Region ${region.name} SHA-256 mismatch: expected ${region.sha256}, got ${hash}`);
  }
}

function toUint8Array(image) {
  if (image instanceof Uint8Array) {
    return image;
  }

  if (image instanceof ArrayBuffer) {
    return new Uint8Array(image);
  }

  throw new Error('Firmware image must be a Uint8Array or ArrayBuffer');
}

export class UpdateTarget {
  static async discover(options = {}) {
    if (options.requestPort) {
      const environment = new UsbEnvironment(options);
      const requestOptions = {
        filters: environment.options.filters,
        path: options.path,
      };

      const selectedPort = await environment.serial.requestPort(requestOptions);
      return [await UpdateTarget.fromPort(selectedPort, options)];
    }

    const environment = new UsbEnvironment(options);
    const runtimes = await environment.runtimes(options);
    const targets = [];

    for (const runtime of runtimes) {
      targets.push(await UpdateTarget.fromRuntime(runtime, options));
    }

    return targets;
  }

  static async fromRuntime(runtime, options = {}) {
    const host = await runtime.host();
    return new UpdateTarget({
      runtime,
      host,
      port: runtime.transport.port,
      apiUrl: options.apiUrl,
      fetchImpl: options.fetch,
      filters: runtime.transport.filters,
      path: runtime.transport.port?.path,
      serial: runtime.transport.serial,
      flasherFactory: options.flasherFactory,
      runtimeFactory: options.runtimeFactory,
    });
  }

  static async fromPort(port, options = {}) {
    const runtime = await Runtime.connect(port, options);
    return UpdateTarget.fromRuntime(runtime, options);
  }

  static fromRecoveryPort(port, options = {}) {
    if (!options.hostIdentifier) {
      throw new Error('fromRecoveryPort requires options.hostIdentifier');
    }

    const environment = new UsbEnvironment(options);
    return new UpdateTarget({
      port,
      apiUrl: options.apiUrl,
      fetchImpl: options.fetch,
      filters: environment.options.filters,
      path: options.path ?? port?.path,
      serial: environment.serial,
      flasherFactory: options.flasherFactory,
      runtimeFactory: options.runtimeFactory,
      hostIdentifier: options.hostIdentifier,
      hostVersion: options.hostVersion ?? null,
    });
  }

  constructor(options) {
    this.runtime = options.runtime ?? null;
    this.host = options.host ?? null;
    this.hostIdentifier = options.hostIdentifier ?? null;
    this.hostVersion = options.hostVersion ?? null;
    this.port = options.port ?? null;
    this.apiUrl = options.apiUrl ?? DEFAULT_FIRMWARE_API_URL;
    this.fetchImpl = options.fetchImpl ?? fetch.bind(globalThis);
    this.filters = options.filters ?? [];
    this.path = options.path ?? this.port?.path ?? null;
    this.serial = options.serial ?? null;
    this.flasherFactory = options.flasherFactory
      ?? ((port, flasherOptions) => new ESPFlasher(port, flasherOptions));
    this.runtimeFactory = options.runtimeFactory ?? ((port) => Runtime.connect(port));
    this._offer = null;
  }

  identifier() {
    return this.host?.identifier() ?? this.hostIdentifier ?? null;
  }

  version() {
    return this.host?.version() ?? this.hostVersion ?? null;
  }

  macAddress() {
    return null;
  }

  /** The versions `api.enody.lighting` offers this host, as `{ version, regions }`, in the offer's order. */
  async firmwareVersions() {
    if (this._offer) {
      return this._offer;
    }

    if (!this.identifier()) {
      throw new Error('No host identifier is available for firmware lookup');
    }

    const path = `/hosts/${this.identifier()}/firmware`;
    const response = await this._get(path, 'application/json');
    const versions = readOffer(await response.json().catch(() => null));
    if (!versions) {
      throw new Error(`Failed to read the firmware offered at ${path}`);
    }

    this._offer = versions;
    return versions;
  }

  /** The offered versions a host can report, newest first. */
  async availableFirmware() {
    return newestFirst(await this.firmwareVersions()).map(({ entry }) => entry.version);
  }

  /**
   * The newest offered version when it is newer than the host runs, or null,
   * so that an update taken by default never takes a host back to older
   * firmware or writes the version it runs again.
   */
  async recommendedFirmware() {
    const [newest] = newestFirst(await this.firmwareVersions());
    const current = runningVersion(this.version());
    return newest && newest.version.compare(current) > 0 ? newest.entry.version : null;
  }

  async updateAvailable() {
    return (await this.recommendedFirmware()) !== null;
  }

  /**
   * The offered versions `updateDevice(version)` writes in turn, as
   * `{ version, regions }`: a host below 0.3.0 asked for a later version takes
   * 0.3.0 first.
   */
  async updatePlan(version) {
    return (await this._plan(version)).map(({ entry }) => entry);
  }

  async _plan(version) {
    const versions = await this.firmwareVersions();
    const selected = versions.find((entry) => entry.version === version);
    if (!selected) {
      throw new Error(`Version ${version} not found`);
    }

    const plan = installPlan(runningVersion(this.version()), versions, selected);
    plan.forEach(({ entry }) => recoverRegions(entry));
    return plan;
  }

  async _get(href, accept, signal = null) {
    const url = resolveHref(href, this.apiUrl);
    let response;
    try {
      response = await this.fetchImpl(url, {
        headers: { Accept: accept },
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      throwIfAborted(signal);
      throw new Error(`Failed to fetch ${url}`);
    }

    if (response.status !== 200) {
      throw new FirmwareApiError(url, response.status, await readProblemType(response), readRetryAfter(response));
    }
    return response;
  }

  async _downloadRegion(region, signal = null) {
    const response = await this._get(region.href, 'application/octet-stream', signal);
    let data;
    try {
      data = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      throwIfAborted(signal);
      throw new Error(`Failed to download ${region.name}`);
    }

    await checkRegion(region, data);
    return data;
  }

  async flashFirmwareImage(image, options = {}) {
    if (!Number.isInteger(options.offset) || options.offset < 0) {
      throw new Error('flashFirmwareImage requires options.offset; offered firmware is written by updateDevice()');
    }

    const payload = {
      address: options.offset,
      data: toUint8Array(image),
    };
    await this.flashPayloads([payload], options);
  }

  async refreshPort(options = {}) {
    throwIfAborted(options.signal);

    if (!this.port) {
      throw new Error('No serial port is associated with this update target');
    }

    if (!this.serial?.getPorts) {
      diagnosticLog(options.onLog, 'refresh-port:skipped', {
        hasSerialGetPorts: Boolean(this.serial?.getPorts),
        port: summarizePort(this.port),
      });
      return this.port;
    }

    const attempts = options.attempts ?? 8;
    const intervalMs = options.intervalMs ?? 500;
    let lastPorts = [];

    diagnosticLog(options.onLog, 'refresh-port:start', {
      attempts,
      intervalMs,
      currentPort: summarizePort(this.port),
      filters: options.filters ?? this.filters,
      path: options.path ?? this.path,
    });

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      throwIfAborted(options.signal);
      const ports = await this.serial.getPorts({
        filters: options.filters ?? this.filters,
        path: options.path ?? this.path,
      });
      throwIfAborted(options.signal);
      lastPorts = ports;

      const matchingPorts = ports.filter((port) => serialPortsMatch(port, this.port));
      const refreshed = matchingPorts.find((port) => port !== this.port)
        ?? (ports.length === 1 ? ports[0] : null)
        ?? matchingPorts[0]
        ?? null;

      diagnosticLog(options.onLog, 'refresh-port:attempt', {
        attempt,
        portCount: ports.length,
        matchingCount: matchingPorts.length,
        selected: refreshed ? summarizePort(refreshed) : null,
        ports: ports.map(summarizePort),
      });

      if (refreshed) {
        if (refreshed !== this.port) {
          options.onLog?.('Serial port refreshed after device reset.');
        }
        this.port = refreshed;
        diagnosticLog(options.onLog, 'refresh-port:complete', {
          attempt,
          refreshed: true,
          port: summarizePort(this.port),
        });
        return this.port;
      }

      if (attempt < attempts) {
        await wait(intervalMs, options.signal);
      }
    }

    if (lastPorts.length === 0) {
      diagnosticLog(options.onLog, 'refresh-port:failed-no-ports');
      throw new Error('The EP01 serial port is not available after reset');
    }

    diagnosticLog(options.onLog, 'refresh-port:complete', {
      refreshed: false,
      port: summarizePort(this.port),
      lastPorts: lastPorts.map(summarizePort),
    });
    return this.port;
  }

  async _disconnectRuntimeForBootloader(options, reason) {
    throwIfAborted(options.signal);

    if (this.runtime?.isConnected()) {
      options.onLog?.(`Closing runtime connection before ${reason}...`);
      await this.runtime.disconnect();
      throwIfAborted(options.signal);
      options.onLog?.('Runtime connection closed.');
      diagnosticLog(options.onLog, 'runtime-disconnected', {
        reason,
        port: summarizePort(this.port),
      });
    }
  }

  async _newFlasherSession(options = {}) {
    throwIfAborted(options.signal);

    if (!this.port) {
      throw new Error('No serial port is associated with this update target');
    }

    await this.refreshPort({
      onLog: options.onLog,
      attempts: options.refreshAttempts,
      intervalMs: options.refreshIntervalMs,
      filters: options.filters,
      path: options.path,
      signal: options.signal,
    });
    throwIfAborted(options.signal);

    return this.flasherFactory(this.port, {
      log: options.onLog,
      ESPLoader: options.ESPLoader,
      Transport: options.Transport,
      serial: serialEventTarget(this.serial) ?? this.serial,
    });
  }

  async _connectFlasher(flasher, options = {}, phase = 'rom') {
    throwIfAborted(options.signal);

    diagnosticLog(options.onLog, `${phase}-connect:start`, {
      port: summarizePort(this.port),
      baudrate: options.baudrate ?? DEFAULT_INITIAL_BAUDRATE,
      flashBaudrate: options.flashBaudrate ?? DEFAULT_FLASH_BAUDRATE,
      flashSize: options.flashSize ?? DEFAULT_FLASH_SIZE,
    });

    await flasher.connect(options.baudrate ?? DEFAULT_INITIAL_BAUDRATE, {
      flashBaudrate: options.flashBaudrate ?? DEFAULT_FLASH_BAUDRATE,
      connectAttempts: options.connectAttempts,
      resetMode: options.resetMode,
      debugLogging: options.debugLogging,
      tracing: options.tracing,
      serialOptions: options.serialOptions,
      resetConstructors: options.resetConstructors,
      signal: options.signal,
    });
    throwIfAborted(options.signal);

    diagnosticLog(options.onLog, `${phase}-connect:complete`, {
      port: summarizePort(this.port),
    });
  }

  async flashPayloads(payloads, options = {}) {
    throwIfAborted(options.signal);

    if (!this.port) {
      throw new Error('No serial port is associated with this update target');
    }

    const progressTracker = options.progressTracker ?? new FlashProgressTracker(payloads);
    const maxBootSessions = options.maxBootSessions ?? 12;

    diagnosticLog(options.onLog, 'flash-payloads:start', {
      payloads: summarizePayloads(payloads),
      port: summarizePort(this.port),
      runtimeConnected: Boolean(this.runtime?.isConnected?.()),
      baudrate: options.baudrate ?? DEFAULT_INITIAL_BAUDRATE,
      flashBaudrate: options.flashBaudrate ?? DEFAULT_FLASH_BAUDRATE,
      flashSize: options.flashSize ?? DEFAULT_FLASH_SIZE,
      maxBootSessions,
    });

    await this._disconnectRuntimeForBootloader(options, 'entering ROM bootloader');

    for (let bootSession = 1; bootSession <= maxBootSessions; bootSession += 1) {
      throwIfAborted(options.signal);
      const flasher = await this._newFlasherSession(options);
      let reconnectPromise = null;

      try {
        options.onLog?.(`Connecting to ROM bootloader (session ${bootSession}/${maxBootSessions})...`);
        await this._connectFlasher(flasher, options, 'rom');
        diagnosticLog(options.onLog, 'rom-flash:start', {
          bootSession,
          maxBootSessions,
          payloads: summarizePayloads(payloads),
          progress: progressTracker.summary(),
        });
        await flasher.flash(payloads, options.onProgress, {
          flashMode: options.flashMode,
          flashFreq: options.flashFreq,
          flashSize: typeof options.flashSize === 'string' ? options.flashSize : options.flashSizeName,
          progressTracker,
          signal: options.signal,
        });
        throwIfAborted(options.signal);
        diagnosticLog(options.onLog, 'rom-flash:complete', {
          bootSession,
          progress: progressTracker.summary(),
        });
        diagnosticLog(options.onLog, 'rom-reboot:start');
        throwIfAborted(options.signal);
        await flasher.reboot(options.signal);
        throwIfAborted(options.signal);
        diagnosticLog(options.onLog, 'rom-reboot:complete');
        return;
      } catch (error) {
        if (options.signal?.aborted) {
          throw abortError(options.signal);
        }

        if (!isSerialDisconnectError(error)) {
          throw error;
        }

        diagnosticLog(options.onLog, 'flash-payloads:disconnect-detected', {
          bootSession,
          maxBootSessions,
          error: error.message,
          port: summarizePort(this.port),
          progress: progressTracker.summary(),
        });

        if (bootSession >= maxBootSessions) {
          throw error;
        }

        reconnectPromise = this._waitForFlashingReconnect({
          ...options,
          bootSession,
          maxBootSessions,
          progressTracker,
        });
      } finally {
        diagnosticLog(options.onLog, 'flasher-disconnect:start', {
          bootSession,
          port: summarizePort(this.port),
        });
        await flasher.disconnect();
        diagnosticLog(options.onLog, 'flasher-disconnect:complete', {
          bootSession,
          port: summarizePort(this.port),
        });
      }

      if (reconnectPromise) {
        await reconnectPromise;
        throwIfAborted(options.signal);
      }
    }
  }

  async _waitForFlashingReconnect(options = {}) {
    const timeoutMs = options.reconnectTimeoutMs ?? 30000;

    if (serialEventSupported(this.serial, 'connect')) {
      diagnosticLog(options.onLog, 'serial-reconnect:wait-connect-event', {
        bootSession: options.bootSession,
        maxBootSessions: options.maxBootSessions,
        timeoutMs,
        progress: options.progressTracker?.summary?.() ?? null,
      });
      const event = await waitForSerialEvent(this.serial, 'connect', {
        timeoutMs,
        signal: options.signal,
      });
      throwIfAborted(options.signal);
      if (event?.target) {
        this.port = event.target;
        diagnosticLog(options.onLog, 'serial-reconnect:connect-event', {
          bootSession: options.bootSession,
          port: summarizePort(this.port),
        });
        return this.port;
      }
    }

    diagnosticLog(options.onLog, 'serial-reconnect:refresh-fallback', {
      bootSession: options.bootSession,
      hasSerialEvents: serialEventSupported(this.serial, 'connect'),
    });
    return this.refreshPort({
      onLog: options.onLog,
      attempts: options.refreshAttempts,
      intervalMs: options.refreshIntervalMs,
      filters: options.filters,
      path: options.path,
      signal: options.signal,
    });
  }

  async rebootDevice(options = {}) {
    throwIfAborted(options.signal);

    if (!this.port) {
      throw new Error('No serial port is associated with this update target');
    }

    diagnosticLog(options.onLog, 'reboot-device:start', {
      port: summarizePort(this.port),
      runtimeConnected: Boolean(this.runtime?.isConnected?.()),
    });

    await this._disconnectRuntimeForBootloader(options, 'recovery reboot');

    const flasher = await this._newFlasherSession(options);

    try {
      options.onLog?.('Connecting to ROM bootloader for recovery reboot...');
      await this._connectFlasher(flasher, options, 'recovery-rom');
      diagnosticLog(options.onLog, 'recovery-rom-reboot:start');
      throwIfAborted(options.signal);
      await flasher.reboot(options.signal);
      throwIfAborted(options.signal);
      diagnosticLog(options.onLog, 'recovery-rom-reboot:complete');
    } finally {
      diagnosticLog(options.onLog, 'recovery-flasher-disconnect:start', {
        port: summarizePort(this.port),
      });
      await flasher.disconnect();
      diagnosticLog(options.onLog, 'recovery-flasher-disconnect:complete', {
        port: summarizePort(this.port),
      });
    }
  }

  async recoverBootloader(options = {}) {
    throwIfAborted(options.signal);

    if (!this.port) {
      throw new Error('No serial port is associated with this update target');
    }

    diagnosticLog(options.onLog, 'recover-bootloader:start', {
      port: summarizePort(this.port),
      runtimeConnected: Boolean(this.runtime?.isConnected?.()),
    });

    await this._disconnectRuntimeForBootloader(options, 'recovery reset');

    const flasher = await this._newFlasherSession(options);

    try {
      options.onLog?.('Resetting into ROM bootloader for recovery...');
      await this._connectFlasher(flasher, options, 'recovery-bootloader');
    } finally {
      diagnosticLog(options.onLog, 'recovery-bootloader-disconnect:start', {
        port: summarizePort(this.port),
      });
      await flasher.disconnect();
      diagnosticLog(options.onLog, 'recovery-bootloader-disconnect:complete', {
        port: summarizePort(this.port),
      });
    }
  }

  async rebootDevice(options = {}) {
    if (!this.port) {
      throw new Error('No serial port is associated with this update target');
    }

    if (this.runtime?.isConnected()) {
      options.onLog?.('Closing runtime connection before recovery reboot...');
      await this.runtime.disconnect();
      options.onLog?.('Runtime connection closed.');
    }

    const flasher = new ESPFlasher(this.port, {
      log: options.onLog,
    });

    try {
      options.onLog?.('Connecting to ROM bootloader for recovery reboot...');
      await flasher.connect(options.baudrate);
      await flasher.reboot();
    } finally {
      await flasher.disconnect();
    }
  }

  /**
   * Writes the offered `version`'s `recover` install and waits for the host to
   * come back running it. A host below 0.3.0 asked for a later version takes
   * 0.3.0 first, and must come back running that too. Every region of every
   * version written is downloaded and checked against the offer before
   * anything is written. `onProgress(index, written, total)` counts the
   * regions of the versions `updatePlan(version)` lists, in order.
   */
  async updateDevice(version, options = {}) {
    throwIfAborted(options.signal);

    diagnosticLog(options.onLog, 'update-device:start', {
      version,
      currentVersion: this.version()?.toString?.() ?? null,
      hostIdentifier: this.identifier(),
      port: summarizePort(this.port),
    });
    const plan = await this._plan(version);
    if (plan.length > 1) {
      const current = runningVersion(this.version());
      options.onLog?.(`Firmware ${current} goes through ${FIRMWARE_VERSION_MIN} first, which moves its settings.`);
    }

    const releases = [];
    for (const { version: release, entry } of plan) {
      options.onLog?.(`Downloading firmware version ${release}...`);
      const payloads = [];
      for (const region of entry.regions) {
        options.onLog?.(`  Downloading ${region.name} (${region.length} bytes at offset 0x${region.offset.toString(16)})...`);
        payloads.push({ address: region.offset, data: await this._downloadRegion(region, options.signal) });
      }
      releases.push({ version: release, payloads });
    }
    throwIfAborted(options.signal);
    diagnosticLog(options.onLog, 'update-device:payloads-downloaded', {
      version,
      payloads: summarizePayloads(releases.flatMap(({ payloads }) => payloads)),
    });

    let regionsWritten = 0;
    for (const [index, { version: release, payloads }] of releases.entries()) {
      const firstRegion = regionsWritten;
      diagnosticLog(options.onLog, 'install:start', { version: release.toString(), index, count: releases.length });
      options.onLog?.(`Flashing ${payloads.length} payload(s) of ${release}...`);
      await this.flashPayloads(payloads, {
        ...options,
        onProgress: (region, written, total) => options.onProgress?.(firstRegion + region, written, total),
      });
      regionsWritten += payloads.length;
      throwIfAborted(options.signal);
      options.onLog?.(`Flash complete. Verifying ${release}...`);
      await this.verifyUpdatedHost({
        expectedVersion: release,
        timeoutMs: options.timeoutMs,
        intervalMs: options.intervalMs,
        onLog: options.onLog,
        signal: options.signal,
      });
      throwIfAborted(options.signal);
    }
    diagnosticLog(options.onLog, 'update-device:complete', { version });
  }

  async verifyUpdatedHost(options = {}) {
    throwIfAborted(options.signal);

    if (!this.port) {
      throw new Error('No serial port is associated with this update target');
    }

    const expected = options.expectedVersion == null ? null : Version.parse(options.expectedVersion);
    const timeoutMs = options.timeoutMs ?? UPDATE_VERIFY_TIMEOUT;
    const intervalMs = options.intervalMs ?? UPDATE_VERIFY_DELAY;
    const deadline = Date.now() + timeoutMs;
    let attempt = 0;
    let running = null;

    diagnosticLog(options.onLog, 'verify:start', {
      expectedVersion: expected?.toString() ?? null,
      timeoutMs,
      intervalMs,
      port: summarizePort(this.port),
    });

    for (;;) {
      throwIfAborted(options.signal);
      attempt += 1;
      let runtime = null;
      try {
        await this.refreshPort({
          onLog: options.onLog,
          attempts: options.refreshAttempts ?? 2,
          intervalMs: options.refreshIntervalMs ?? 500,
          signal: options.signal,
        });
        throwIfAborted(options.signal);
        diagnosticLog(options.onLog, 'verify:attempt:start', {
          attempt,
          port: summarizePort(this.port),
        });

        runtime = await this.runtimeFactory(this.port);
        throwIfAborted(options.signal);
        const host = await runtime.host();
        throwIfAborted(options.signal);
        const sameIdentifier = host.identifier() === this.identifier();
        const versionMatches = !expected || host.version().compare(expected) === 0;
        if (sameIdentifier) {
          running = host.version();
        }

        diagnosticLog(options.onLog, 'verify:attempt:host', {
          attempt,
          hostIdentifier: host.identifier(),
          expectedIdentifier: this.identifier(),
          hostVersion: host.version().toString(),
          expectedVersion: expected?.toString() ?? null,
          sameIdentifier,
          versionMatches,
        });

        if (sameIdentifier && versionMatches) {
          this.runtime = runtime;
          this.host = host;
          options.onLog?.(`Verified hostInfo for ${host.identifier()} (version ${host.version()}).`);
          diagnosticLog(options.onLog, 'verify:complete', {
            attempt,
            hostIdentifier: host.identifier(),
            hostVersion: host.version().toString(),
          });
          return host;
        }
      } catch (error) {
        // The device may still be rebooting or re-enumerating.
        diagnosticLog(options.onLog, 'verify:attempt:failed', {
          attempt,
          error: error.message,
          port: summarizePort(this.port),
        });
      }

      await runtime?.disconnect();
      throwIfAborted(options.signal);
      if (Date.now() >= deadline) {
        break;
      }
      await wait(intervalMs, options.signal);
    }

    diagnosticLog(options.onLog, 'verify:failed-timeout', {
      attempts: attempt,
      timeoutMs,
      runningVersion: running?.toString() ?? null,
    });
    // A host that answers with another version still runs an image the write did not replace.
    throw new Error(running && expected
      ? `The host came back running ${running}, not ${expected}.`
      : 'Timed out waiting for update verification.');
  }
}
