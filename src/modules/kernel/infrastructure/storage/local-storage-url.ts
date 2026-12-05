import { createHmac, timingSafeEqual } from 'node:crypto';

/** App path that serves and accepts filesystem-stored objects. */
export const LOCAL_STORAGE_PATHNAME = '/api/local-storage';

const KEY_DERIVATION_LABEL = 'selective-designer:local-object-storage:v1';

export type LocalStorageGrant =
  | { method: 'GET'; objectKey: string; attachmentFileName?: string }
  | {
      method: 'PUT';
      objectKey: string;
      contentType: string;
      byteLength: number;
      cacheControl?: string;
    };

export type LocalStorageGrantOutcome =
  | { type: 'grant_valid'; grant: LocalStorageGrant }
  | { type: 'grant_invalid' }
  | { type: 'grant_expired' };

const deriveKey = (secret: string) =>
  createHmac('sha256', secret).update(KEY_DERIVATION_LABEL).digest();

/**
 * Every field the request handler acts on is signed. JSON keeps the fields
 * unambiguous, so no value can be shifted into a neighbouring one.
 */
const signaturePayload = (grant: LocalStorageGrant, expiresAtSeconds: number) =>
  JSON.stringify(
    grant.method === 'GET'
      ? [
          'GET',
          grant.objectKey,
          expiresAtSeconds,
          grant.attachmentFileName ?? null,
        ]
      : [
          'PUT',
          grant.objectKey,
          expiresAtSeconds,
          grant.contentType,
          grant.byteLength,
          grant.cacheControl ?? null,
        ]
  );

const sign = (secret: string, payload: string) =>
  createHmac('sha256', deriveKey(secret)).update(payload).digest();

/** Query string granting one read or one upload of one object until it expires. */
export const signLocalStorageGrant = (input: {
  secret: string;
  grant: LocalStorageGrant;
  expiresAtSeconds: number;
}): string => {
  const { grant } = input;
  const params = new URLSearchParams({
    k: grant.objectKey,
    e: String(input.expiresAtSeconds),
  });
  if (grant.method === 'GET') {
    if (grant.attachmentFileName) params.set('d', grant.attachmentFileName);
  } else {
    params.set('t', grant.contentType);
    params.set('l', String(grant.byteLength));
    if (grant.cacheControl) params.set('c', grant.cacheControl);
  }
  params.set(
    's',
    sign(
      input.secret,
      signaturePayload(grant, input.expiresAtSeconds)
    ).toString('base64url')
  );
  return params.toString();
};

const parseNonNegativeInteger = (value: string | null) => {
  if (value === null || !/^\d{1,15}$/u.test(value)) return undefined;
  return Number(value);
};

/** Check a request's query string against the method it arrived with. */
export const verifyLocalStorageGrant = (input: {
  secret: string;
  method: 'GET' | 'PUT';
  params: URLSearchParams;
  nowSeconds: number;
}): LocalStorageGrantOutcome => {
  const { params } = input;
  const objectKey = params.get('k');
  const expiresAtSeconds = parseNonNegativeInteger(params.get('e'));
  const signature = params.get('s');
  if (!objectKey || expiresAtSeconds === undefined || !signature) {
    return { type: 'grant_invalid' };
  }

  let grant: LocalStorageGrant;
  if (input.method === 'GET') {
    const attachmentFileName = params.get('d');
    grant = {
      method: 'GET',
      objectKey,
      ...(attachmentFileName ? { attachmentFileName } : {}),
    };
  } else {
    const contentType = params.get('t');
    const byteLength = parseNonNegativeInteger(params.get('l'));
    const cacheControl = params.get('c');
    if (contentType === null || byteLength === undefined) {
      return { type: 'grant_invalid' };
    }
    grant = {
      method: 'PUT',
      objectKey,
      contentType,
      byteLength,
      ...(cacheControl ? { cacheControl } : {}),
    };
  }

  const expected = sign(
    input.secret,
    signaturePayload(grant, expiresAtSeconds)
  );
  const provided = Buffer.from(signature, 'base64url');
  if (
    provided.byteLength !== expected.byteLength ||
    !timingSafeEqual(provided, expected)
  ) {
    return { type: 'grant_invalid' };
  }
  // Checked after the signature so an unsigned request learns nothing.
  if (input.nowSeconds >= expiresAtSeconds) return { type: 'grant_expired' };
  return { type: 'grant_valid', grant };
};
