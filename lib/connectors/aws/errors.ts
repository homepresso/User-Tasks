/**
 * AWS error mapping: the provider's code is kept, the message explains what
 * to fix (credentials vs permission vs region vs throttling). Messages never
 * include credentials, signatures or request bodies.
 */
 

export type AwsErrorKind =
  | 'credentials'   // the key or signature is wrong
  | 'expired'       // temporary credentials expired / clock skew
  | 'permission'    // authenticated, but the policy does not allow the action
  | 'not_found'
  | 'region'        // the service / opt-in region is not available
  | 'throttled'
  | 'validation'
  | 'conflict'
  | 'server'
  | 'network'
  | 'unknown'

export class AwsError extends Error {
  readonly kind: AwsErrorKind
  readonly code: string
  readonly status: number
  readonly requestId?: string
  readonly providerMessage: string
  constructor(init: { kind: AwsErrorKind; code: string; status: number; message: string; providerMessage?: string; requestId?: string }) {
    super(init.message)
    this.name = 'AwsError'
    this.kind = init.kind
    this.code = init.code
    this.status = init.status
    this.requestId = init.requestId
    this.providerMessage = init.providerMessage ?? ''
  }
}

const CREDENTIAL_CODES = new Set([
  'InvalidClientTokenId', 'UnrecognizedClientException', 'InvalidAccessKeyId', 'AuthFailure',
  'SignatureDoesNotMatch', 'IncompleteSignature', 'InvalidSignatureException', 'MissingAuthenticationToken',
  'MissingAuthenticationTokenException', 'InvalidToken', 'InvalidSecurity', 'NotAuthorized',
])
const EXPIRED_CODES = new Set(['ExpiredToken', 'ExpiredTokenException', 'RequestExpired', 'RequestTimeTooSkewed', 'TokenRefreshRequired'])
const PERMISSION_CODES = new Set([
  'AccessDenied', 'AccessDeniedException', 'UnauthorizedOperation', 'AuthorizationError', 'AuthorizationErrorException',
  'Forbidden', 'UnauthorizedException', 'AWSOrganizationsNotInUseException', 'AllAccessDisabled',
])
const THROTTLE_CODES = new Set([
  'Throttling', 'ThrottlingException', 'ThrottledException', 'RequestLimitExceeded', 'TooManyRequestsException',
  'RequestThrottled', 'RequestThrottledException', 'SlowDown', 'ProvisionedThroughputExceededException',
  'PriorRequestNotComplete', 'TransactionInProgressException', 'EC2ThrottledException',
  'BandwidthLimitExceeded', 'Throttled', 'ServiceUnavailable', 'Unavailable',
])
const REGION_CODES = new Set(['OptInRequired', 'UnknownEndpoint', 'InvalidAction', 'UnsupportedOperation', 'InvalidEndpointException', 'PermanentRedirect', 'AuthorizationHeaderMalformed', 'IllegalLocationConstraintException'])
const CONFLICT_CODES = new Set(['IncorrectState', 'IncorrectInstanceState', 'InvalidDBInstanceState', 'InvalidDBInstanceStateFault', 'ResourceInUse', 'ResourceInUseException', 'ResourceConflictException', 'ConflictException', 'DependencyViolation', 'DeleteConflict', 'BucketNotEmpty', 'BucketAlreadyExists', 'BucketAlreadyOwnedByYou', 'EntityAlreadyExists', 'AlreadyExistsException', 'ResourceExistsException', 'OperationAbortedException'])

export function isThrottleCode(code: string): boolean {
  return THROTTLE_CODES.has(code) || /throttl/i.test(code)
}

function classify(code: string, status: number): AwsErrorKind {
  if (CREDENTIAL_CODES.has(code)) return 'credentials'
  if (EXPIRED_CODES.has(code)) return 'expired'
  if (PERMISSION_CODES.has(code) || /^AccessDenied/.test(code)) return 'permission'
  if (isThrottleCode(code) || status === 429) return 'throttled'
  if (REGION_CODES.has(code)) return 'region'
  if (CONFLICT_CODES.has(code)) return 'conflict'
  if (/NotFound|NoSuch|DoesNotExist/i.test(code)) return 'not_found'
  if (/Validation|Invalid|Malformed|Missing|Parameter/i.test(code) || status === 400) return 'validation'
  if (status >= 500) return 'server'
  return 'unknown'
}

/** Strip anything credential-shaped a provider message might echo back. */
function scrub(message: string): string {
  return message
    .replace(/\b(AKIA|ASIA)[A-Z0-9]{12,}\b/g, '$1***')
    .replace(/Signature=[0-9a-f]{16,}/gi, 'Signature=***')
    .slice(0, 600)
}

/**
 * The connector's error for an AWS failure. `operation` is `service:Action`
 * (the IAM action name, quoted in permission hints).
 */
export function awsError(init: { code: string; status: number; providerMessage?: string; requestId?: string; operation: string; region?: string; partition?: string }): AwsError {
  const code = init.code || `HTTP${init.status}`
  const provider = scrub(String(init.providerMessage ?? '').trim())
  const kind = classify(code, init.status)
  let hint: string
  switch (kind) {
    case 'credentials':
      hint = code === 'SignatureDoesNotMatch' || code === 'InvalidSignatureException'
        ? 'AWS rejected the request signature: check the secret access key (and that the access key belongs to this partition).'
        : `AWS did not recognise the access key: check the access key ID${init.partition && init.partition !== 'aws' ? ` and that it is a ${init.partition} key` : ''}, or the session token for temporary credentials.`
      break
    case 'expired':
      hint = code === 'RequestTimeTooSkewed' || code === 'RequestExpired'
        ? "The request's timestamp was rejected: the server clock is off by more than 5 minutes."
        : 'The temporary credentials (session token or assumed role) have expired. Paste new ones, or use an access key with AssumeRole so they renew automatically.'
      break
    case 'permission':
      hint = `The credentials are valid but are not allowed to call ${init.operation}. Add "${init.operation}" (on the right resources) to the IAM policy of the user or role.`
      break
    case 'region':
      hint = `This request is not available in ${init.region ?? 'the configured region'}: check the region (opt-in regions must be enabled for the account) and that the service is offered there.`
      break
    case 'throttled':
      hint = 'AWS is throttling requests for this account; it was retried with backoff. Try again later or lower the request rate.'
      break
    case 'not_found':
      hint = `The resource was not found in ${init.region ?? 'this region'} (check the id and the region).`
      break
    case 'conflict':
      hint = 'The resource is not in a state that allows this change.'
      break
    case 'server':
      hint = 'AWS returned a server error.'
      break
    default:
      hint = ''
  }
  const message = `AWS ${init.operation} failed (${code})${provider ? `: ${provider.replace(/\.$/, '')}` : ''}.${hint ? ` ${hint}` : ''}`
  return new AwsError({ kind, code, status: init.status, message, providerMessage: provider, requestId: init.requestId })
}

/** Network-level failure (DNS, TLS, refused) → actionable text. */
export function awsNetworkError(error: unknown, operation: string, host: string, region?: string): AwsError {
  const err = error as { name?: string; message?: string; cause?: { code?: string } }
  if (err?.name === 'EgressBlockedError') {
    return new AwsError({ kind: 'network', code: 'EgressBlocked', status: 495, message: `${err.message ?? 'Blocked by the egress policy'} (a private custom endpoint must be allowed with EGRESS_PRIVATE_ALLOW)` })
  }
  if (err?.name === 'ConnectorTimeoutError' || err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    return new AwsError({ kind: 'network', code: 'Timeout', status: 504, message: `AWS ${operation} timed out` })
  }
  const code = err?.cause?.code ?? ''
  if (code === 'ENOTFOUND' || /ENOTFOUND|getaddrinfo/i.test(String(err?.message ?? ''))) {
    return new AwsError({ kind: 'region', code: 'UnknownEndpoint', status: 502, message: `AWS ${operation} failed: ${host} does not resolve. Check the region${region ? ` (${region})` : ''}, the partition and that the service is offered there.` })
  }
  return new AwsError({ kind: 'network', code: code || 'NetworkError', status: 502, message: `AWS ${operation} failed: could not reach ${host} (${String(err?.message ?? 'network error').slice(0, 200)})` })
}
