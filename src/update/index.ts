// Public entry point for `rex-pack update`. The CLI, tests, and renderers import from here.
export {
  BUILTIN_CLI_TARGETS,
  type BuiltinCliTarget,
  CLI_ADAPTERS,
  classifyCliInstall,
  classifyRexServerInstall,
  orderTargets,
  parseOnlyFilter,
  parseVersion,
  resolveConfiguredTargets,
  TARGET_ALIASES,
} from "./adapters.ts";
export {
  type DiscoverFleetOptions,
  discoverFleet,
  type FleetDiscovery,
  type FleetHost,
  normalizeEndpoint,
  parseHostsFilter,
} from "./fleet.ts";
export * from "./live.ts";
export { RexRemoteRunner } from "./remote.ts";
export * from "./render.ts";
export type { RestartOptions, RexRestartResult, RexStatusInfo } from "./rex-restart.ts";
export {
  DEFAULT_TARGET_TIMEOUT_MS,
  defaultCreateRunner,
  type ExecutedUpdateReport,
  type ExecuteOptions,
  executeUpdates,
  hostKey,
  type PlanOptions,
  planOrReportFailed,
  planUpdates,
  type RexRestartConfirmRequest,
  type RunnerDeps,
  shortError,
  summarizeReport,
  type UpdateEvent,
  type UpdateSummary,
} from "./runner.ts";
export { type ActiveRexSessions, type HostRunner, LocalRunner, localRexExec } from "./runners.ts";
export * from "./types.ts";
