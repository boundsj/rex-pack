// The stack subsystem's public surface: the only module `src/mcp/` may import from `src/stack/`.
export {
  resolvedBackend,
  type StackAddOptions,
  type StackBaseOptions,
  type StackInitOptions,
  type StackStatusOptions,
  stackAddOp,
  stackInitOp,
  stackListOp,
  stackStatusOp,
} from "./ops.ts";
export {
  type StackAddResult,
  StackBackend,
  StackError,
  type StackInitResult,
  type StackListResult,
  type StackStatusResult,
} from "./types.ts";
