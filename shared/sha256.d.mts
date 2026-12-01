export { canonicalJson } from "./canonical-json.mjs";
export interface Sha256Hasher {
  update(value: string | ArrayBufferView | ArrayBuffer): this;
  digestBytes(): Uint8Array;
  digest(): string;
}
export function createSha256(): Sha256Hasher;
export function sha256(value: string | ArrayBufferView | ArrayBuffer): string;
export function sha256Base64Url(value: string | ArrayBufferView | ArrayBuffer): string;
export function canonicalJsonSha256(value: unknown): string;
export function deterministicUuid(value: string | ArrayBufferView | ArrayBuffer): string;
