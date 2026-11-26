/** Every failure thrown by the driver is a CommError carrying one of these codes. */
export type CommErrorCode =
  | 'INVALID_CONFIG'
  | 'INVALID_ROUTE'
  | 'ROUTE_NOT_FOUND'
  | 'MISSING_PARAM'
  | 'INVALID_PARAM'
  | 'NOT_AUTHENTICATED'
  | 'AUTH_FAILED'
  | 'NOT_FOUND'
  | 'HTTP_ERROR'
  | 'NETWORK_ERROR'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'INVALID_JSON';

export interface CommErrorInfo {
  /** HTTP status code, when the error came from a response. */
  status?: number;
  /** Route name the error relates to, when known. */
  route?: string;
  /** Raw response body or underlying error. */
  details?: unknown;
}

export class CommError extends Error {
  readonly code: CommErrorCode;
  readonly status?: number;
  readonly route?: string;
  readonly details?: unknown;

  constructor(code: CommErrorCode, message: string, info: CommErrorInfo = {}) {
    super(message);
    this.name = 'CommError';
    this.code = code;
    this.status = info.status;
    this.route = info.route;
    this.details = info.details;
  }
}

/** True for CommError instances, including ones that crossed an IPC or bundle boundary. */
export function isCommError(err: unknown): err is CommError {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { name?: unknown }).name === 'CommError' &&
    typeof (err as { code?: unknown }).code === 'string'
  );
}
