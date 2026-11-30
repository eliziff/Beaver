export function asBytes(value: ArrayBufferView | ArrayBuffer): Uint8Array;
export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array;
export function bytesToUtf8(bytes: Uint8Array): string;
export function utf8ToBytes(text: string): Uint8Array;
export function bytesToHex(bytes: Uint8Array): string;
export function bytesToBase64(bytes: Uint8Array): string;
export function base64ToBytes(text: string): Uint8Array;
