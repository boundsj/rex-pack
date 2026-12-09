// The stack subsystem's public surface: the only module `src/mcp/` may import from `src/stack/`.
export { type StackDiffOptions, type StackOpenOptions, stackDiffOp, stackOpenOp } from "./diff.ts";
export {
  resolvedBackend,
  type StackAddOptions,
  type StackBaseOptions,
  type StackCleanupOptions,
  type StackInitOptions,
  type StackRestackOptions,
  type StackStatusOptions,
  type StackSubmitOptions,
  stackAddOp,
  stackCleanupOp,
  stackInitOp,
  stackListOp,
  stackRestackOp,
  stackStatusOp,
  stackSubmitOp,
} from "./ops.ts";
export {
  type StackAddResult,
  StackBackend,
  type StackCleanupResult,
  type StackDiffResult,
  StackError,
  type StackInitResult,
  type StackListResult,
  type StackOpenResult,
  type StackRestackOpResult,
  type StackStatusResult,
  type StackSubmitOpResult,
} from "./types.ts";
