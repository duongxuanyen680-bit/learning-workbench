import { encodeUtf8 } from "./values";

const CRC_TABLE = new Uint32Array(256);
for (let index = 0; index < 256; index += 1) {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    if ((value & 1) === 1) {
      value = 0xedb88320 ^ (value >>> 1);
    } else {
      value >>>= 1;
    }
  }
  CRC_TABLE[index] = value;
}

const MAX_U16 = 0xffff;
const MAX_U32 = 0xffffffff;

export function zipSafeSegment(name: string): string {
  let out = name.replaceAll("../", "_").replaceAll("..\\", "_");
  out = out.replace(/[^A-Za-z0-9._-]/g, "_");
  while (out.includes("..")) {
    out = out.replaceAll("..", "_");
  }
  out = out.slice(0, 80);
  if (out.length === 0) {
    return "_";
  }
  return out;
}

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < data.length; index += 1) {
    const byte = data[index] ?? 0;
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function writeU16(view: DataView, offset: number, value: number): void {
  view.setUint16(offset, value, true);
}

function writeU32(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, value, true);
}

type EncodedEntry = {
  name: Uint8Array;
  data: Uint8Array;
  crc: number;
};

export function storeZip(entries: readonly { name: string; data: Uint8Array }[]): Uint8Array {
  const encoded: EncodedEntry[] = [];
  let size = 22;
  for (const entry of entries) {
    const name = encodeUtf8(entry.name);
    if (name.length > MAX_U16 || entry.data.length > MAX_U32) {
      throw new Error("Zip entry is too large");
    }
    encoded.push({ name, data: entry.data, crc: crc32(entry.data) });
    size += 30 + name.length + entry.data.length;
    size += 46 + name.length;
  }
  if (encoded.length > MAX_U16) {
    throw new Error("Zip entry is too large");
  }
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  let offset = 0;
  const locals: number[] = [];
  for (const entry of encoded) {
    locals.push(offset);
    writeU32(view, offset, 0x04034b50);
    writeU16(view, offset + 4, 20);
    writeU16(view, offset + 6, 0x0800);
    writeU16(view, offset + 8, 0);
    writeU16(view, offset + 10, 0);
    writeU16(view, offset + 12, 0);
    writeU32(view, offset + 14, entry.crc);
    writeU32(view, offset + 18, entry.data.length);
    writeU32(view, offset + 22, entry.data.length);
    writeU16(view, offset + 26, entry.name.length);
    writeU16(view, offset + 28, 0);
    out.set(entry.name, offset + 30);
    out.set(entry.data, offset + 30 + entry.name.length);
    offset += 30 + entry.name.length + entry.data.length;
  }
  const central = offset;
  for (let index = 0; index < encoded.length; index += 1) {
    const entry = encoded[index];
    if (!entry) {
      throw new Error("Zip entry is missing");
    }
    writeU32(view, offset, 0x02014b50);
    writeU16(view, offset + 4, 20);
    writeU16(view, offset + 6, 20);
    writeU16(view, offset + 8, 0x0800);
    writeU16(view, offset + 10, 0);
    writeU16(view, offset + 12, 0);
    writeU16(view, offset + 14, 0);
    writeU32(view, offset + 16, entry.crc);
    writeU32(view, offset + 20, entry.data.length);
    writeU32(view, offset + 24, entry.data.length);
    writeU16(view, offset + 28, entry.name.length);
    writeU16(view, offset + 30, 0);
    writeU16(view, offset + 32, 0);
    writeU16(view, offset + 34, 0);
    writeU16(view, offset + 36, 0);
    writeU32(view, offset + 38, 0);
    writeU32(view, offset + 42, locals[index] ?? 0);
    out.set(entry.name, offset + 46);
    offset += 46 + entry.name.length;
  }
  writeU32(view, offset, 0x06054b50);
  writeU16(view, offset + 4, 0);
  writeU16(view, offset + 6, 0);
  writeU16(view, offset + 8, encoded.length);
  writeU16(view, offset + 10, encoded.length);
  writeU32(view, offset + 12, offset - central);
  writeU32(view, offset + 16, central);
  writeU16(view, offset + 20, 0);
  return out;
}
