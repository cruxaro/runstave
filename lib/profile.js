import {MAX_MODULE_BYTES, RunError} from './contract.js';

const HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
const SCALARS = new Set([0x7f, 0x7e, 0x7d, 0x7c]);
const SECTIONS = new Set([0, 1, 2, 3, 6, 7, 10, 11, 12]);
const IMPORTS = {
  input_size: {cap: 'input.read', signature: '->127'},
  input_read: {cap: 'input.read', signature: '127,127,127->127'},
  output_write: {cap: 'output.write', signature: '127,127->127'},
};
const MAX_FUNCTIONS = 512;
const MAX_LOCALS = 1024;

function invalid(message) {
  throw new RunError('profile_rejected', message);
}

class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.offset = 0;
  }

  get done() {
    return this.offset === this.bytes.length;
  }

  byte() {
    if (this.done) invalid('Unexpected end of module section.');
    return this.bytes[this.offset++];
  }

  span(length) {
    if (length > this.bytes.length - this.offset) invalid('Module section is truncated.');
    const bytes = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return bytes;
  }

  u32() {
    let result = 0;
    for (let i = 0; i < 5; i++) {
      const value = this.byte();
      if (i === 4 && value > 0x0f) invalid('Invalid 32-bit section integer.');
      result += (value & 0x7f) * (2 ** (7 * i));
      if (value < 0x80) return result;
    }
    invalid('Invalid 32-bit section integer.');
  }

  name() {
    const bytes = this.span(this.u32());
    if (bytes.length > 64) invalid('Import/export name exceeds the profile limit.');
    try {
      return new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);
    } catch {
      invalid('Invalid UTF-8 import/export name.');
    }
  }

  vector(limit, read) {
    const count = this.u32();
    if (count > limit) invalid('Module vector exceeds the profile limit.');
    return Array.from({length: count}, () => read());
  }

  scalar() {
    const type = this.byte();
    if (!SCALARS.has(type)) invalid('Use numeric scalar types in declared functions, locals, and globals.');
    return type;
  }

  finish() {
    if (!this.done) invalid('Unexpected bytes in a checked section.');
  }
}

function inspectImports(section, types, manifest) {
  const names = new Set();
  const functions = [];
  let memory = false;
  section.vector(4, () => {
    const namespace = section.name();
    const name = section.name();
    const kind = section.byte();
    if (namespace !== 'runner' || names.has(name)) invalid('Use distinct allowlisted imports from runner.');
    names.add(name);
    if (kind === 2 && name === 'memory') {
      const flags = section.u32();
      if (flags !== 1 || section.u32() !== manifest.limits.memoryPages || section.u32() !== manifest.limits.memoryPages) {
        invalid('Import non-shared memory with the explicit fixed page count declared in the manifest.');
      }
      memory = true;
      return;
    }
    const declared = Object.hasOwn(IMPORTS, name) && IMPORTS[name];
    if (kind !== 0 || !declared || !manifest.capabilities.includes(declared.cap)) invalid('Module import is forbidden or capability was not granted.');
    const type = types[section.u32()];
    if (type !== declared.signature) invalid('Host import signature does not match the ABI.');
    functions.push(type);
  });
  if (!memory) invalid('Module must import runner.memory.');
  return functions;
}

function readConstant(section, type) {
  if (section.byte() !== 0x41 + (0x7f - type)) invalid('Initializers must be single numeric constants.');
  if (type === 0x7d || type === 0x7c) {
    section.span(type === 0x7d ? 4 : 8);
  } else {
    const max = type === 0x7f ? 5 : 10;
    let width = 1;
    while (section.byte() >= 0x80) {
      if (width++ === max) invalid('Invalid numeric initializer.');
    }
  }
  if (section.byte() !== 0x0b) invalid('Invalid numeric initializer terminator.');
}

function inspectGlobals(section) {
  section.vector(32, () => {
    const type = section.scalar();
    if (section.byte() > 1) invalid('Invalid global mutability.');
    readConstant(section, type);
  });
}

function inspectData(section) {
  section.vector(64, () => {
    const flags = section.u32();
    if (flags > 2 || (flags === 2 && section.u32() !== 0)) invalid('Invalid data segment type or memory index.');
    if (flags !== 1) readConstant(section, 0x7f);
    section.span(section.u32());
  });
}

function inspectCode(section, expectedCount) {
  const bodies = section.vector(MAX_FUNCTIONS, () => {
    const body = new Reader(section.span(section.u32()));
    let locals = 0;
    body.vector(MAX_LOCALS, () => {
      locals += body.u32();
      if (locals > MAX_LOCALS) invalid('A function exceeds the local variable limit.');
      body.scalar();
    });
    // V8 performs instruction decoding and full WebAssembly validation in the worker.
  });
  if (bodies.length !== expectedCount) invalid('Function and code counts do not agree.');
}

export function assertProfile(bytes, manifest) {
  if (bytes.length < HEADER.length || bytes.length > MAX_MODULE_BYTES
    || HEADER.some((byte, index) => bytes[index] !== byte)) invalid('Use a bounded WebAssembly 1 binary module.');
  const reader = new Reader(bytes.subarray(HEADER.length));
  let types = [];
  let imports = [];
  let defined = [];
  let runnable = false;
  const seen = new Set();
  while (!reader.done) {
    const id = reader.byte();
    if (!SECTIONS.has(id)) invalid('The profile disallows this module section (including private memory, tables, start, and tags).');
    const section = new Reader(reader.span(reader.u32()));
    if (id === 0) continue;
    if (seen.has(id)) invalid('Repeated module section.');
    seen.add(id);
    if (id === 1) {
      types = section.vector(MAX_FUNCTIONS, () => {
        if (section.byte() !== 0x60) invalid('Only simple numeric function types are supported.');
        const parameters = section.vector(32, () => section.scalar());
        const results = section.vector(1, () => section.scalar());
        return `${parameters}->${results}`;
      });
    } else if (id === 2) {
      imports = inspectImports(section, types, manifest);
    } else if (id === 3) {
      defined = section.vector(MAX_FUNCTIONS, () => {
        const type = types[section.u32()];
        if (type === undefined) invalid('Function refers to an unknown type.');
        return type;
      });
    } else if (id === 6) {
      inspectGlobals(section);
    } else if (id === 7) {
      section.vector(1, () => {
        const name = section.name();
        const kind = section.byte();
        const index = section.u32();
        runnable = name === 'run' && kind === 0 && defined[index - imports.length] === '->127';
        if (!runnable) invalid('Export only a defined run function of type () -> i32.');
      });
    } else if (id === 10) {
      inspectCode(section, defined.length);
    } else if (id === 11) {
      inspectData(section);
    } else if (id === 12) {
      if (section.u32() > 64) invalid('Module declares too many data segments.');
    }
    section.finish();
  }
  if (!seen.has(2) || !runnable || !seen.has(10)) invalid('Module must import memory and export a defined run function.');
}
