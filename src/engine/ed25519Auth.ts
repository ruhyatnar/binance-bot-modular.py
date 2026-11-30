import crypto from 'node:crypto';

export interface Ed25519SessionLogonPayload {
  id: string;
  method: 'session.logon';
  params: {
    apiKey: string;
    timestamp: number;
    signature: string;
  };
}

/**
 * Optional Ed25519 WS-API v3 `session.logon` authentication helper (Opsi A Hybrid).
 * Keeps existing UNICORN / HMAC-SHA256 transport untouched when Ed25519 key is not configured,
 * and enables low-latency per-session auth (no per-request HMAC signing) when a PKCS#8 Ed25519 PEM is provided.
 */
export function buildCanonicalQueryString(params: Record<string, string | number | boolean>): string {
  return Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
}

export function signEd25519Payload(
  payload: string,
  privateKeyPem: string | crypto.KeyObject
): string {
  const keyObj =
    typeof privateKeyPem === 'string'
      ? crypto.createPrivateKey(privateKeyPem)
      : privateKeyPem;
  const sig = crypto.sign(null, Buffer.from(payload, 'utf8'), keyObj);
  return sig.toString('base64');
}

export function verifyEd25519Signature(
  payload: string,
  signatureBase64: string,
  publicKeyPem: string | crypto.KeyObject
): boolean {
  try {
    const keyObj =
      typeof publicKeyPem === 'string'
        ? crypto.createPublicKey(publicKeyPem)
        : publicKeyPem;
    return crypto.verify(
      null,
      Buffer.from(payload, 'utf8'),
      keyObj,
      Buffer.from(signatureBase64, 'base64')
    );
  } catch {
    return false;
  }
}

export function buildEd25519SessionLogon(input: {
  apiKey: string;
  privateKeyPem: string | crypto.KeyObject;
  timestampMs?: number;
  requestId?: string;
}): Ed25519SessionLogonPayload {
  const timestamp = input.timestampMs ?? Date.now();
  const baseParams = {
    apiKey: input.apiKey.trim(),
    timestamp,
  };
  const canonical = buildCanonicalQueryString(baseParams);
  const signature = signEd25519Payload(canonical, input.privateKeyPem);
  return {
    id: input.requestId ?? `logon_${timestamp}`,
    method: 'session.logon',
    params: {
      apiKey: baseParams.apiKey,
      timestamp,
      signature,
    },
  };
}
