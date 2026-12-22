export const KUMIRO_CLI_VERSION = "14.0.0";

export {
  assertSafeApiBaseUrl,
  DEFAULT_API_BASE_URL,
  defaultDaemonConfigPath,
  defaultKumiroDir,
  defaultStateDbPath,
  generatePkcePair,
  isLoopbackHost,
  loginWithDeviceFlow,
  pairAgentWithRoom,
  type DeviceLoginOptions,
  type DeviceLoginResult,
  type PairAgentKind,
  type PairAgentOptions,
  type PairAgentResult,
  type PairCliPreset,
  type PairWorkspaceMode,
  type PkcePair,
} from "./pair.js";

export {
  installKumiroService,
  kumiroServiceStatus,
  kumiroServiceUnitPath,
  renderKumiroLaunchdPlist,
  renderKumiroSystemdUnit,
  uninstallKumiroService,
  type InstallKumiroServiceOptions,
  type KumiroServicePlatform,
  type KumiroServiceTemplateInput,
} from "./service.js";
