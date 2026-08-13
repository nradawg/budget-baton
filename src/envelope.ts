import { createHash } from 'node:crypto';
import { InvalidEnvelopeError, type Envelope } from './types.js';

/**
 * Envelopes are the only part of a handoff that leaves the process, so they are
 * the only part that can arrive corrupted, truncated, or from the wrong system.
 *
 * The checksum here is an integrity check and not an authentication check.
 * There is no secret in it, so anyone able to construct an envelope can
 * construct a valid checksum. It exists to turn a truncated string or a hand
 * edited amount into a loud failure at the boundary instead of a quiet
 * disagreement between two systems about what a grant was worth.
 */

const VERSION = 1;

function fingerprint(ledger: string, grant: string, issuer: string, amount: number): string {
  const material = [ledger, grant, issuer, String(amount)].join(' ');
  return createHash('sha256').update(material, 'utf8').digest('hex').slice(0, 32);
}

export function sealEnvelope(parts: Omit<Envelope, 'checksum'>): Envelope {
  return {
    ...parts,
    checksum: fingerprint(parts.ledger, parts.grant, parts.issuer, parts.amount),
  };
}

/** Compact, URL safe, and stable, so the same envelope always encodes identically. */
export function encodeEnvelope(envelope: Envelope): string {
  const wire = {
    v: VERSION,
    l: envelope.ledger,
    g: envelope.grant,
    i: envelope.issuer,
    a: envelope.amount,
    c: envelope.checksum,
  };
  return Buffer.from(JSON.stringify(wire), 'utf8').toString('base64url');
}

/**
 * Reads the five fields out of an arbitrary object and refuses anything partial.
 * A missing field is never defaulted: the amount is the field most likely to be
 * damaged in transit, and a defaulted amount is budget nobody reserved.
 */
function collect(source: Record<string, unknown>, keys: [string, string, string, string, string], origin: string): Envelope {
  const [ledgerKey, grantKey, issuerKey, amountKey, checksumKey] = keys;
  const ledger = source[ledgerKey];
  const grant = source[grantKey];
  const issuer = source[issuerKey];
  const amount = source[amountKey];
  const checksum = source[checksumKey];

  if (
    typeof ledger !== 'string' ||
    typeof grant !== 'string' ||
    typeof issuer !== 'string' ||
    typeof checksum !== 'string' ||
    typeof amount !== 'number'
  ) {
    throw new InvalidEnvelopeError(
      `${origin} is missing fields or has fields of the wrong type. Every field identifies which escrowed grant is being claimed, so a missing one leaves the receiver unable to prove it is claiming the grant the sender actually reserved. Rebuild it with sealEnvelope on the sending side and resend it whole.`);
  }

  return verifyEnvelope({ ledger, grant, issuer, amount, checksum });
}

export function decodeEnvelope(input: string): Envelope {
  if (typeof input !== 'string' || input.length === 0) {
    throw new InvalidEnvelopeError(
      'An encoded envelope must be a non empty string produced by encodeEnvelope. Nothing usable was supplied, so there is no way to tell which grant is being handed over. Pass the exact string encodeEnvelope returned, or pass the Envelope object directly.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(input, 'base64url').toString('utf8'));
  } catch {
    throw new InvalidEnvelopeError(
      'An encoded envelope failed to decode as base64url JSON, which usually means it was truncated in transit or logged and copied back with characters missing. A partially readable envelope must not be guessed at, because the amount is the part most likely to be damaged. Re encode at the sender and resend it whole.');
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new InvalidEnvelopeError(
      'An encoded envelope decoded to something that is not a JSON object. Only objects written by encodeEnvelope carry the grant identity and amount this ledger needs. Check that the string was not swapped for some other payload before it reached this call.');
  }

  const wire = parsed as Record<string, unknown>;
  if (wire['v'] !== VERSION) {
    throw new InvalidEnvelopeError(
      `An encoded envelope declares wire version ${JSON.stringify(wire['v'])} but this build only understands version ${VERSION}. Accepting an unknown version means guessing at field meanings that may have changed, and a wrong guess about the amount field is exactly the overrun this library prevents. Upgrade the reader, or have the sender emit version ${VERSION}.`);
  }

  return collect(wire, ['l', 'g', 'i', 'a', 'c'], 'An encoded envelope');
}

/**
 * Accepts either shape, because callers that stay in process have no reason to
 * pay for serialization and callers that crossed a wire have no choice.
 */
export function parseEnvelope(input: Envelope | string): Envelope {
  if (typeof input === 'string') return decodeEnvelope(input);
  if (typeof input !== 'object' || input === null) {
    throw new InvalidEnvelopeError(
      'An envelope must be an Envelope object or the string returned by encodeEnvelope. Neither was supplied, so the ledger cannot tell which grant to hand to the receiver. Pass the `envelope` property of the Baton that issue returned.');
  }
  return collect(
    input as unknown as Record<string, unknown>,
    ['ledger', 'grant', 'issuer', 'amount', 'checksum'],
    'An Envelope object');
}

export function verifyEnvelope(envelope: Envelope): Envelope {
  const expected = fingerprint(envelope.ledger, envelope.grant, envelope.issuer, envelope.amount);
  if (expected !== envelope.checksum) {
    throw new InvalidEnvelopeError(
      `The envelope for grant ${envelope.grant} does not match its own checksum, so the ledger id, grant id, issuer, or amount changed after it was sealed. An envelope whose amount has drifted is the direct path to a receiver believing it holds more than the sender escrowed. Discard it and ask the sender to reissue.`);
  }
  return envelope;
}
