// Encode the matching small WAT examples without requiring a separate compiler.
import {writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

export function unsigned(value) {
  const bytes = [];
  do {
    const byte = value & 0x7f;
    value >>>= 7;
    bytes.push(byte | (value > 0 ? 0x80 : 0));
  } while (value);
  return bytes;
}

const name = (text) => {
  const bytes = Buffer.from(text);
  return [...unsigned(bytes.length), ...bytes];
};
const vector = (rows) => [...unsigned(rows.length), ...rows.flat()];
const section = (id, content) => [id, ...unsigned(content.length), ...content];
const scalar = 0x7f;
const type = (params) => [0x60, ...vector(Array(params).fill(scalar)), 1, scalar];
const call = (index) => [0x10, ...unsigned(index)];
const get = (index) => [0x20, index];
const set = (index) => [0x21, index];
const c = (value) => [0x41, ...(value < 64 ? [value] : [(value & 0x7f) | 0x80, value >> 7])];

export function moduleBytes({imports = [], instructions, locals = 0, pages = 1, maximum = pages, data, extra = []}) {
  const descriptors = [[...name('runner'), ...name('memory'), 2, 1, ...unsigned(pages), ...unsigned(maximum)]];
  for (const {module = 'runner', field, arity} of imports) {
    descriptors.push([...name(module), ...name(field), 0, [0, null, 1, 2][arity]]);
  }
  const body = [...(locals ? [1, ...unsigned(locals), scalar] : [0]), ...instructions, 0x0b];
  const payload = [
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...section(1, vector([type(0), type(2), type(3)])),
    ...section(2, vector(descriptors)),
    ...section(3, [1, 0]),
    ...extra,
    ...section(7, vector([[...name('run'), 0, ...unsigned(imports.length)]])),
    ...section(10, vector([[...unsigned(body.length), ...body]])),
  ];
  if (data) {
    const bytes = [...Buffer.from(data)];
    payload.push(...section(11, [1, 0, ...c(0), 0x0b, ...unsigned(bytes.length), ...bytes]));
  }
  return Buffer.from(payload);
}

const inputSize = {field: 'input_size', arity: 0};
const inputRead = {field: 'input_read', arity: 3};
export const outputWrite = {field: 'output_write', arity: 2};

export const uppercase = moduleBytes({
  imports: [inputSize, inputRead, outputWrite],
  locals: 3,
  instructions: [
    ...call(0), ...set(0),
    ...c(0), ...c(0), ...get(0), ...call(1), 0x1a,
    0x02, 0x40, 0x03, 0x40,
    ...get(1), ...get(0), 0x4f, 0x0d, 1,
    ...get(1), 0x2d, 0, 0, ...set(2),
    ...get(2), ...c(97), 0x4f, ...get(2), ...c(122), 0x4d, 0x71, 0x04, 0x40,
    ...get(1), ...get(2), ...c(32), 0x6b, 0x3a, 0, 0, 0x0b,
    ...get(1), ...c(1), 0x6a, ...set(1), 0x0c, 0,
    0x0b, 0x0b,
    ...c(0), ...get(0), ...call(2), 0x1a, ...c(0),
  ],
});

export const partialLoop = moduleBytes({
  imports: [outputWrite],
  data: 'DRAFT',
  instructions: [...c(0), ...c(5), ...call(0), 0x1a, 0x03, 0x40, 0x0c, 0, 0x0b, ...c(0)],
});

export const constant = moduleBytes({
  imports: [outputWrite],
  data: '{"ready":true}',
  instructions: [...c(0), ...c(14), ...call(0), 0x1a, ...c(0)],
});

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  for (const [file, bytes] of Object.entries({'uppercase.wasm': uppercase, 'partial-loop.wasm': partialLoop, 'constant.wasm': constant})) {
    writeFileSync(new URL(file, import.meta.url), bytes);
  }
}
