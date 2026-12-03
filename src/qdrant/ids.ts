import { createHash } from 'node:crypto';

const NAMESPACE = '6f1c1b7e-8a4f-4b1e-9c3d-2a7e4b9f0c11';

/** RFC 4122 UUID v5: the same name always maps to the same point id, which keeps re-indexing idempotent. */
export function uuidV5(name: string, namespace: string = NAMESPACE): string {
  const hash = createHash('sha1')
    .update(Buffer.from(namespace.replace(/-/g, ''), 'hex'))
    .update(name, 'utf8')
    .digest();
  const bytes = hash.subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function chunkPointId(documentId: string, chunkIndex: number): string {
  return uuidV5(`${documentId}#${chunkIndex}`);
}
