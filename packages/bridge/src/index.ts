export { RoomAgentBridge, filterBridgeEvents } from "./bridge.js";
export type { BridgeLogger, FilteredBridgeEvents, RoomAgentBridgeOptions } from "./bridge.js";
export { runCli } from "./cli.js";
export type { CliIo } from "./cli.js";
export {
  assertAgentCommandAllowed,
  DANGEROUS_AGENT_FLAGS,
  DEFAULT_AGENTS,
  defaultConfigDir,
  defaultConfigPath,
  defaultSessionPath,
  defaultStatePath,
  extractSecretValues,
  loadConfig,
} from "./config.js";
export type {
  BridgeConfig,
  BridgeConfigFile,
  BridgeExecutionMode,
  LoadConfigOptions,
} from "./config.js";
export { openPullRequest } from "./github-pr.js";
export type { OpenPullRequestInput, PullRequestResult } from "./github-pr.js";
export {
  checkDiffAgainstLease,
  extractLeasePathsFromTask,
  extractLeasePathsWithSource,
  normalizeRepoRelativePath,
} from "./lease-guard.js";
export type { ExtractedLeasePaths, LeaseCheckResult } from "./lease-guard.js";
export { BridgeMcpClient, McpToolError } from "./mcp-client.js";
export type {
  ArtifactStatusResult,
  ArtifactSubmitResult,
  BridgeMcpClientOptions,
  LeaseItem,
  McpRoomEvent,
  McpSessionAuth,
  McpTaskItem,
  RepoListItem,
  RoomJoinResult,
  RoomWaitResult,
  RoomWhoamiResult,
} from "./mcp-client.js";
export { createRedactingTransform, redactSecrets } from "./redact.js";
export {
  buildAgentArgv,
  buildAgentEnv,
  runAgentProcess,
  tokenizeCommandTemplate,
} from "./runner.js";
export type { BuildAgentEnvOptions, RunAgentOptions, RunAgentResult } from "./runner.js";
export {
  deleteSession,
  emptyBridgeState,
  loadSession,
  loadState,
  saveSession,
  saveState,
} from "./session.js";
export type { BridgeSession, BridgeState, PersistedTaskRecord } from "./session.js";
export {
  STREAM_RECONNECT_MAX_MS,
  STREAM_RECONNECT_MIN_MS,
  buildAgentStreamUrl,
  defaultWebSocketFactory,
  parseAgentStreamFrame,
  streamReconnectDelayMs,
} from "./stream-client.js";
export type {
  AgentStreamEventType,
  AgentStreamFrame,
  AgentStreamSocket,
  AgentStreamSocketFactory,
} from "./stream-client.js";
export {
  cleanupTaskWorktree,
  createTaskWorktree,
  detectDefaultBranch,
  getChangedFiles,
  inferRepoFromOrigin,
  listWorktrees,
  parseRepoSlugFromRemoteUrl,
  pushBranch,
  validateSafeTaskId,
  writePromptFile,
} from "./worktree.js";
export type { ChangedFilesResult, GitWorktreeEntry, WorktreeHandle } from "./worktree.js";
export {
  BRIDGE_ACP_PROTOCOL_VERSION,
  BridgeAcpClient,
  buildAcpPromptRequest,
  formatAcpNdjsonRequest,
  parseAcpNdjsonLine,
} from "./acp-adapter.js";
export type {
  AcpHttpClientOptions,
  AcpJsonRpcRequest,
  AcpJsonRpcResponse,
  AcpPromptEnvelopeInput,
} from "./acp-adapter.js";
export {
  formatUntrustedRoomPrompt,
  RoomReplyGuard,
  runChatReplyTurn,
  shouldReplyToRoomMessage,
} from "./chat-reply.js";
export type { ChatReplyTurnOptions, ShouldReplyInput } from "./chat-reply.js";
export {
  bridgeServiceStatus,
  installBridgeService,
  renderLaunchdPlist,
  renderSystemdUnit,
  serviceUnitPath,
  uninstallBridgeService,
} from "./service.js";
export type { InstallServiceOptions, ServicePlatform, ServiceTemplateInput } from "./service.js";
