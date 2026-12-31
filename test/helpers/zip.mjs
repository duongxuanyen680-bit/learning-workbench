/** 读取只用 store 方法、没有 zip64 和注释的归档，返回 [{ name, data }]。 */
export function readZipEntries(bytes) {
  const buffer = Buffer.from(bytes);
  const end = buffer.length - 22;
  if (end < 0 || buffer.readUInt32LE(end) !== 0x06054b50) {
    throw new Error("Zip directory is missing");
  }
  const count = buffer.readUInt16LE(end + 10);
  let cursor = buffer.readUInt32LE(end + 16);
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("Zip directory is invalid");
    }
    if (buffer.readUInt16LE(cursor + 10) !== 0) {
      throw new Error("Zip method is not store");
    }
    const size = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const tailLength = buffer.readUInt16LE(cursor + 30) + buffer.readUInt16LE(cursor + 32);
    const local = buffer.readUInt32LE(cursor + 42);
    if (buffer.readUInt32LE(local) !== 0x04034b50) {
      throw new Error("Zip entry is invalid");
    }
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    if (start + size > buffer.length) {
      throw new Error("Zip is truncated");
    }
    entries.push({
      name: buffer.toString("utf8", cursor + 46, cursor + 46 + nameLength),
      data: buffer.subarray(start, start + size),
    });
    cursor += 46 + nameLength + tailLength;
  }
  return entries;
}
