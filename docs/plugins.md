# Write and operate a Runstave plugin

Runstave uses a byte-oriented profile of the core WebAssembly binary format. The examples include readable WAT source, a deterministic Node-only builder, manifests and matching binaries. Write a new plugin in WAT and compile it with a tool such as WABT’s `wat2wasm`. Other toolchains work when their binaries match this ABI and profile.

## Manifest

Save a UTF-8 JSON manifest beside the module. This example generates a JSON response without reading input.

```json
{
  "abi": "runstave/1",
  "name": "constant",
  "module": "constant.wasm",
  "capabilities": ["output.write"],
  "limits": {"memoryPages": 1, "budgetMs": 1500, "hostCalls": 1},
  "input": {"format": "bytes", "maxBytes": 0},
  "output": {"format": "json", "maxBytes": 32}
}
```

Names use lowercase letters, digits and hyphens and start with a letter. A module path is a simple `.wasm` filename beside the manifest. Files must be regular files. The manifest is limited to 16 KiB and the binary to 256 KiB. Runstave accepts the capabilities `input.read` and `output.write`. For a side without a capability, use the `bytes` contract with a zero-byte limit.

Formats are `bytes`, `utf8`, and `json`. UTF-8 validation rejects malformed sequences. JSON accepts any single value supported by JavaScript’s JSON parser. The contract checks size and encoding, with schema validation left to the plugin or caller. The byte limit for either side is 1 MiB. `run` accepts an explicit input file; an empty file can be supplied when a plugin supports an empty input.

## Byte ABI

All imports use the `runner` module. Export exactly one defined `run () -> i32` function. Return zero when the complete output is ready, or a nonzero integer to signal an unsuccessful run.

| Import | Signature | Capability and behavior |
| --- | --- | --- |
| `memory` | `(memory N N)` | Required. One nonshared 32-bit linear memory fixed at the manifest’s page count. |
| `input_size` | `() -> i32` | `input.read`. Returns the length of the immutable input snapshot. |
| `input_read` | `(offset, destination, length) -> i32` | `input.read`. Copies a range from the input snapshot to linear memory and returns the number of bytes. |
| `output_write` | `(source, length) -> i32` | `output.write`. Appends a copy from linear memory to the private staging buffer and returns the number of bytes. |

I/O pointers, offsets and lengths are treated as unsigned 32-bit values. Invalid ranges, extra bytes and excessive host calls trap the run. The profile allows up to 512 defined functions, 1,024 numeric locals per function, 32 numeric globals and 64 data segments. It excludes private memories, shared memory, tables, start functions, exception tags, nonnumeric function and local declarations, and reference type definitions. Engine validation also checks the instructions and module structure. WASI imports and ambient filesystem, environment, clocks, randomness, and network APIs are unavailable to the guest.

## Resource accounting and trust boundary

- Linear memory has a fixed allocation from 1 to 16 WebAssembly pages (64 KiB to 1 MiB). Module bytes, host input, staging bytes, calls to host functions, and selected module structures have separate caps.
- The elapsed budget ranges from 25 to 5,000 ms and can be reduced by the caller. It includes profile checking, worker startup, engine validation and compilation, instantiation, and guest execution up to the observed result. If input and profile checks use the full budget, the worker does not start. Completion received at or beyond the deadline is rejected. Reaping the worker, output contract validation and the database commit can add time after execution. There is no deterministic instruction-fuel meter or hard real-time stop guarantee.
- A separate Worker runs the trusted host adapter and WebAssembly guest. The host terminates the worker on timeout or cancellation. Its JavaScript heap and stack settings supplement the linear-memory and I/O caps. They do not measure or bound all native compiler memory or whole-process RSS. Runstave relies on a patched Node/V8 sandbox for Wasm isolation and provides no separate operating-system isolation from an engine defect.
- A CLI invocation runs at most one worker. If running multiple invocations, the operator controls aggregate CPU and RAM through their job scheduler. Use a dedicated trust boundary before offering the CLI as a service.

## Audit and publication

The runner records a `running` row after executable inputs are loaded. It retains the normalized manifest, hashes of the module and input, timestamps, effective budget, host-call count, and staged byte count. Raw input stays outside the ledger. Hashes can reveal that two inputs matched; use a private workspace for sensitive data.

Only a completed zero exit that passes the output contract can publish. The success status, byte count, digest, and output BLOB commit together with SQLite WAL and FULL synchronous mode. Cancellation observed before that commit prevents publication. A cancellation after a committed result cannot retract it. Timeouts, traps, host-call failures, schema failures, and abandoned `running` rows have no result. Abrupt process termination can leave a `running` receipt for review; the operator can rerun with a new receipt ID. Errors before a receipt starts, such as an unreadable file or invalid manifest, are CLI errors. Never infer success from a staged-byte count.

`result` verifies the committed byte digest and emits the exact stored bytes. If another application needs an atomic file, stage the stdout in a private file and rename it on the same filesystem only after a zero exit. Shell redirection by itself creates the destination before Runstave runs. Keep workspace directories owned by the current user with mode 0700. Stop writes and copy the entire workspace when backing up active SQLite state. The ledger accepts up to 2,000 receipts and 64 MiB of committed output. Archive the workspace and start a new one when either cap is reached.

## References

- [WebAssembly core specification](https://webassembly.github.io/spec/core/)
- [WebAssembly portability and host imports](https://webassembly.org/docs/portability/)
- [Node.js Worker termination and resource limits](https://nodejs.org/docs/latest-v24.x/api/worker_threads.html)
- [Wasmtime’s security and capability model](https://docs.wasmtime.dev/security.html)
- [Wasmtime interruption and deterministic fuel](https://docs.wasmtime.dev/examples-interrupting-wasm.html)
- [SQLite write-ahead logging](https://www.sqlite.org/wal.html)
