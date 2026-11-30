const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

/** View an ArrayBufferView or ArrayBuffer as a Uint8Array without copying. */
export function asBytes(value) {
  if (value instanceof Uint8Array && value.constructor === Uint8Array) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return new Uint8Array(value);
}

/** Concatenate multiple byte chunks into one contiguous Uint8Array. */
export function concatBytes(chunks) {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

export const bytesToUtf8 = (bytes) => utf8Decoder.decode(bytes);
export const utf8ToBytes = (text) => utf8Encoder.encode(text);

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
export function bytesToHex(bytes) {
  const view = asBytes(bytes);
  let out = "";
  for (let i = 0; i < view.length; i++) out += HEX[view[i]];
  return out;
}

export function bytesToBase64(bytes) {
  const view = asBytes(bytes);
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < view.length; i += CHUNK) {
    binary += String.fromCharCode(...view.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

export function base64ToBytes(text) {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
