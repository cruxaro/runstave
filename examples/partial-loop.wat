(module
  (import "runner" "memory" (memory 1 1))
  (import "runner" "output_write" (func $write (param i32 i32) (result i32)))
  (data (i32.const 0) "DRAFT")
  (func (export "run") (result i32)
    (drop (call $write (i32.const 0) (i32.const 5)))
    (loop $again (br $again))
    (i32.const 0)))
