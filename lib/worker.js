import {parentPort, workerData} from 'node:worker_threads';
import {RunError} from './contract.js';

const {manifest, moduleBytes, input, counters} = workerData;
const stats = new Int32Array(counters);
const memory = new WebAssembly.Memory({initial: manifest.limits.memoryPages, maximum: manifest.limits.memoryPages});
const staged = new Uint8Array(manifest.output.maxBytes);
let written = 0;
let violation;

function deny(code, message) {
  violation ??= new RunError(code, message);
  throw violation;
}

function useHostCall() {
  if (violation) throw violation;
  if (Atomics.add(stats, 1, 1) >= manifest.limits.hostCalls) {
    deny('host_call_limit', 'Host call budget exceeded.');
  }
}

function boundedRange(offset, length, limit) {
  const pointer = offset >>> 0;
  if ((length >>> 0) > limit || pointer > limit - (length >>> 0)) {
    deny('invalid_range', 'A host call requested an invalid buffer range.');
  }
  return pointer;
}

const imports = Object.assign(Object.create(null), {memory});
if (manifest.capabilities.includes('input.read')) {
  imports.input_size = () => {
    useHostCall();
    return input.length;
  };
  imports.input_read = (offset, destination, size) => {
    useHostCall();
    const count = size >>> 0;
    const from = boundedRange(offset, count, input.length);
    const to = boundedRange(destination, count, memory.buffer.byteLength);
    new Uint8Array(memory.buffer).set(input.subarray(from, from + count), to);
    return count;
  };
}
if (manifest.capabilities.includes('output.write')) {
  imports.output_write = (source, size) => {
    useHostCall();
    const count = size >>> 0;
    const from = boundedRange(source, count, memory.buffer.byteLength);
    if (count > staged.length - written) deny('output_limit', 'Output byte limit exceeded.');
    staged.set(new Uint8Array(memory.buffer, from, count), written);
    written += count;
    Atomics.store(stats, 0, written);
    return count;
  };
}

try {
  const compiled = new WebAssembly.Module(moduleBytes);
  const instance = new WebAssembly.Instance(compiled, {runner: imports});
  const exit = instance.exports.run();
  if (violation) throw violation;
  if (exit !== 0) parentPort.postMessage({code: 'plugin_error', detail: `Guest returned status ${exit}.`});
  else {
    const output = staged.slice(0, written);
    parentPort.postMessage({code: 'success', output}, [output.buffer]);
  }
} catch (error) {
  const refusal = violation ?? error;
  if (refusal instanceof RunError) parentPort.postMessage({code: refusal.code, detail: refusal.message});
  else if (error instanceof WebAssembly.CompileError) parentPort.postMessage({code: 'invalid_module', detail: 'Engine validation rejected the module.'});
  else parentPort.postMessage({code: 'guest_trap', detail: 'The module trapped during instantiation or execution.'});
}
