import { sha256 as nobleSha256 } from "@noble/hashes/sha2";

import type { Bytes32, OutPoint, UtxoRecord, UtxoView } from "./types.js";

export const ZERO32 = new Uint8Array(32);

export function utf8Bytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function sha256(data: Uint8Array): Bytes32 {
  return new Uint8Array(nobleSha256(data));
}

export function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) {
      return false;
    }
  }
  return true;
}

export function encodeU8(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xff) {
    throw new Error(`u8 out of range: ${value}`);
  }
  return Uint8Array.of(value);
}

export function encodeU32(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new Error(`u32 out of range: ${value}`);
  }
  const out = new Uint8Array(4);
  const view = new DataView(out.buffer);
  view.setUint32(0, value, false);
  return out;
}

export function encodeU64(value: bigint): Uint8Array {
  if (value < 0n || value > 0xffff_ffff_ffff_ffffn) {
    throw new Error(`u64 out of range: ${value.toString()}`);
  }
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setBigUint64(0, value, false);
  return out;
}

export function encodeString(value: string): Uint8Array {
  const bytes = utf8Bytes(value);
  return concatBytes(encodeU32(bytes.length), bytes);
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

export function fromHex(hex: string): Uint8Array {
  if (!/^[0-9a-f]*$/u.test(hex) || hex.length % 2 !== 0) {
    throw new Error("invalid lowercase hex string");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let index = 0; index < out.length; index += 1) {
    out[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return out;
}

export function asBytes32(bytes: Uint8Array, label: string): Bytes32 {
  if (bytes.length !== 32) {
    throw new Error(`${label} must be 32 bytes`);
  }
  return new Uint8Array(bytes);
}

export function cloneBytes(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(bytes);
}

export function outPointKey(outPoint: OutPoint): string {
  return `${toHex(outPoint.txId)}:${outPoint.outputIndex}`;
}

export function mapView(utxos: Map<string, UtxoRecord>): UtxoView {
  return {
    get(outPoint) {
      return utxos.get(outPointKey(outPoint));
    },
    has(outPoint) {
      return utxos.has(outPointKey(outPoint));
    },
  };
}

export function ok<T>(value: T) {
  return { ok: true as const, value };
}

export function err(code: import("./types.js").RejectCode, message: string) {
  return { ok: false as const, error: { code, message } };
}

export class ByteReader {
  private offset = 0;

  public constructor(private readonly bytes: Uint8Array) {}

  public readU8(): number {
    this.ensureRemaining(1);
    const value = this.bytes[this.offset]!;
    this.offset += 1;
    return value;
  }

  public readU32(): number {
    this.ensureRemaining(4);
    const view = new DataView(
      this.bytes.buffer,
      this.bytes.byteOffset + this.offset,
      4,
    );
    const value = view.getUint32(0, false);
    this.offset += 4;
    return value;
  }

  public readU64(): bigint {
    this.ensureRemaining(8);
    const view = new DataView(
      this.bytes.buffer,
      this.bytes.byteOffset + this.offset,
      8,
    );
    const value = view.getBigUint64(0, false);
    this.offset += 8;
    return value;
  }

  public readBytes(length: number): Uint8Array {
    this.ensureRemaining(length);
    const value = this.bytes.slice(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  public readString(): string {
    const length = this.readU32();
    return new TextDecoder().decode(this.readBytes(length));
  }

  public ensureFullyConsumed(): void {
    if (this.remaining() !== 0) {
      throw new Error(`unexpected trailing bytes: ${this.remaining()}`);
    }
  }

  public remaining(): number {
    return this.bytes.length - this.offset;
  }

  private ensureRemaining(length: number): void {
    if (this.remaining() < length) {
      throw new Error("unexpected end of bytes");
    }
  }
}
