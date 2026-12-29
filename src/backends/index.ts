export {
  ensureCompiledHelper,
  type HelperCompileSpec,
  type HelperRpcResponse,
  NdjsonHelperClient,
  resolveHelperCacheDir,
} from "./helper-process.js";
export { MacosBackend } from "./macos/macos-backend.js";
export { selectBackend } from "./select.js";
export type {
  BackendActRequest,
  BackendActResponse,
  BackendFindRequest,
  BackendPointerRequest,
  BackendScreenshotRequest,
  BackendStatusInfo,
  BackendTreeRequest,
  BackendTreeResponse,
  DesktopBackend,
} from "./types.js";
export { UnsupportedBackend } from "./unsupported.js";
export { WindowsBackend } from "./windows/windows-backend.js";
