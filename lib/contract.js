import {closeSync, constants, fstatSync, openSync, readSync} from 'node:fs';
import {basename, dirname, resolve} from 'node:path';

export const PAGE_SIZE = 65_536;
export const MAX_MODULE_BYTES = 256 * 1024;
const MAX_MANIFEST_BYTES = 16 * 1024;
const CAPABILITIES = new Set(['input.read', 'output.write']);
const FORMATS = new Set(['bytes', 'utf8', 'json']);

export class RunError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function boundedFile(path, limit) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile()) throw new RunError('invalid_file', 'Use a regular file.');
    if (file.size > limit) throw new RunError('size_limit', 'File exceeds its declared byte limit.');
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const n = readSync(fd, bytes, length, bytes.length - length);
      if (!n) break;
      length += n;
    }
    if (length > limit) throw new RunError('size_limit', 'File exceeds its declared byte limit.');
    return bytes.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

function object(value, fields, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== fields.length || fields.some((field) => !Object.hasOwn(value, field))) {
    throw new RunError('invalid_manifest', `Invalid ${label} fields. Expected ${fields.join(', ')}.`);
  }
}

export function integer(value, low, high, label) {
  if (!Number.isSafeInteger(value) || value < low || value > high) {
    throw new RunError('invalid_limit', `${label} must be an integer from ${low} through ${high}.`);
  }
  return value;
}

function io(value, label) {
  object(value, ['format', 'maxBytes'], label);
  if (!FORMATS.has(value.format)) throw new RunError('invalid_manifest', `Unknown ${label} format.`);
  return {format: value.format, maxBytes: integer(value.maxBytes, 0, 1024 * 1024, `${label}.maxBytes`)};
}

export function parseManifest(raw) {
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(raw));
  } catch {
    throw new RunError('invalid_manifest', 'Manifest must be valid UTF-8 JSON.');
  }
  object(parsed, ['abi', 'name', 'module', 'capabilities', 'limits', 'input', 'output'], 'manifest');
  if (parsed.abi !== 'runstave/1') throw new RunError('invalid_manifest', 'Manifest ABI must be runstave/1.');
  if (typeof parsed.name !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(parsed.name)) {
    throw new RunError('invalid_manifest', 'Use a 1–48 character lowercase plugin name.');
  }
  if (typeof parsed.module !== 'string' || parsed.module !== basename(parsed.module)
    || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}\.wasm$/.test(parsed.module)) {
    throw new RunError('invalid_manifest', 'Module must name a .wasm file beside the manifest.');
  }
  const caps = parsed.capabilities;
  if (!Array.isArray(caps) || caps.length > CAPABILITIES.size || caps.some((cap) => !CAPABILITIES.has(cap))
    || new Set(caps).size !== caps.length) throw new RunError('invalid_manifest', 'Invalid or duplicate capability.');
  object(parsed.limits, ['memoryPages', 'budgetMs', 'hostCalls'], 'limits');
  const limits = {
    memoryPages: integer(parsed.limits.memoryPages, 1, 16, 'limits.memoryPages'),
    budgetMs: integer(parsed.limits.budgetMs, 25, 5000, 'limits.budgetMs'),
    hostCalls: integer(parsed.limits.hostCalls, 1, 10_000, 'limits.hostCalls'),
  };
  const input = io(parsed.input, 'input');
  const output = io(parsed.output, 'output');
  if ((!caps.includes('input.read') && (input.maxBytes !== 0 || input.format !== 'bytes'))
    || (!caps.includes('output.write') && (output.maxBytes !== 0 || output.format !== 'bytes'))) {
    throw new RunError('invalid_manifest', 'Without an I/O capability, use the bytes contract with maxBytes 0 for that side.');
  }
  return {abi: parsed.abi, name: parsed.name, module: parsed.module, capabilities: [...caps].sort(), limits, input, output};
}

export function loadPlugin(path) {
  const manifest = parseManifest(boundedFile(path, MAX_MANIFEST_BYTES));
  const module = boundedFile(resolve(dirname(path), manifest.module), MAX_MODULE_BYTES);
  return {manifest, module};
}

export function assertData(bytes, contract, direction) {
  if (bytes.byteLength > contract.maxBytes) throw new RunError(`${direction}_limit`, `${direction} exceeds its declared byte limit.`);
  if (contract.format === 'bytes') return;
  try {
    const value = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
    if (contract.format === 'json') JSON.parse(value);
  } catch {
    throw new RunError(`invalid_${direction}`, `${direction} does not satisfy its ${contract.format} format.`);
  }
}
