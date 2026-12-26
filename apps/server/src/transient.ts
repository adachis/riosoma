import { AppError } from '@riosoma/contracts';

/**
 * Error codes of problems that pass on their own: PostgreSQL's lock timeouts (`55P03`), deadlocks
 * (`40P01`), serialization failures (`40001`), statement timeouts (`57014`), a server shutting
 * down or starting (`57P01` to `57P03`), too many connections (`53300`), and any connection error
 * (class `08`), and the socket errors a lost connection shows up as.
 */
const TRANSIENT_CODES = new Set([
  '55P03',
  '40P01',
  '40001',
  '57014',
  '57P01',
  '57P02',
  '57P03',
  '53300',
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
]);
/** What the driver says when a connection ends or a query outlasts its deadline. */
const TRANSIENT_MESSAGES =
  /Connection terminated|Connection ended|Query read timeout|timeout exceeded when trying to connect|Client has encountered a connection error/i;

/** A failure and what caused it, each with its error code. */
function* causes(error: unknown): Generator<{ code: string; message: string }> {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && typeof current === 'object' && current !== null; depth += 1) {
    yield {
      code: 'code' in current && typeof current.code === 'string' ? current.code : '',
      message: current instanceof Error ? current.message : '',
    };
    current = 'cause' in current ? current.cause : undefined;
  }
}

/** Whether a failure is one that passes on its own, here or in what caused it. */
export function transientFailure(error: unknown): boolean {
  for (const { code, message } of causes(error))
    if (TRANSIENT_CODES.has(code) || /^08[0-9A-Z]{3}$/.test(code) || TRANSIENT_MESSAGES.test(message))
      return true;
  return false;
}

/**
 * Whether the server and the database disagreed about the protocol (`08P01`).  A connection pooler
 * says so in a bad moment, which is why background work tries again.  PostgreSQL says so when a
 * query gets the wrong number of values, which is a bug, so nobody waiting is told to retry.
 */
function protocolViolation(error: unknown): boolean {
  for (const { code } of causes(error)) if (code === '08P01') return true;
  return false;
}

const bug = (cause: unknown) => new AppError('internal', 'errors.internal', { cause });
/** What a change hears when it stopped partway, and nobody can tell how much of it was saved. */
const unsure = (cause: unknown) => new AppError('internal', 'errors.mayHaveSaved', { cause });

/**
 * What a caller hears when its work ran into a problem that passes on its own, such as a query
 * stopped at its time limit, or null when the failure is anything else.  A protocol violation looks
 * like one of those problems but is a bug, so it's always called one.
 *
 * An error only says what happened to its own statement.  A change can take several transactions,
 * and reach a data source or a connected app as well, so an earlier part may be saved before the
 * part that failed.  Only work that's safe to repeat is told to try again.  Everything else is told
 * to check first.  That goes for a command that already answered that the server is busy too,
 * because it can't know what its caller saved before it.
 */
export function passingFailure(error: unknown, repeatable: boolean): AppError | null {
  if (!(error instanceof AppError)) {
    if (!transientFailure(error)) return null;
    if (protocolViolation(error)) return bug(error);
    return repeatable ? new AppError('unavailable', 'errors.unavailable', { cause: error }) : unsure(error);
  }
  if (error.messageKey !== 'errors.unavailable') return null;
  const cause = error.cause ?? error;
  // A command calls whatever stopped it unavailable, so what broke decides whether it's a bug.
  if (cause !== error && (!transientFailure(cause) || protocolViolation(cause))) return bug(cause);
  return repeatable ? error : unsure(cause);
}
