/**
 * Every refusal in this module carries a code so callers can branch without
 * matching on prose, and a message that says what was wrong, why it moves the
 * boundaries this module exists to report, and what to change.
 */
export type VadErrorCode =
  /** An option was missing, out of range, or self contradictory. */
  | 'badConfig'
  /** A pushed block was not PCM this module knows how to read. */
  | 'badInput'
  /** A stream that started in one sample format was handed another. */
  | 'mixedFormat'
  /** A float sample was NaN or Infinity. */
  | 'notFinite'
  /** Float samples sat far outside the normalized range, so the scale is wrong. */
  | 'unnormalized'
  /** push() or end() was called after the stream was closed. */
  | 'closed';

export class VadError extends Error {
  constructor(
    message: string,
    readonly code: VadErrorCode,
  ) {
    super(message);
    this.name = 'VadError';
  }
}

/** A readable rendering of an unexpected value for use inside a refusal. */
export function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'object') return value.constructor?.name ?? 'an object';
  return typeof value;
}
