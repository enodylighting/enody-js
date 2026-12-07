import { Version } from '../src/message.js';
import { UpdateTarget } from '../src/update.js';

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

console.log(`\nResults: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
