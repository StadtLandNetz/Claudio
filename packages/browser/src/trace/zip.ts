import { createReadStream } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { Readable } from "node:stream";
import { createInflateRaw, inflateRawSync } from "node:zlib";

/**
 * A small reader for the zip files Playwright writes: entries are stored or
 * deflated, there is no zip64 and no encryption. It reads the central directory
 * once and then any entry by random access, so a 100 MB trace never has to be
 * loaded whole.
 */
export type ZipEntry = { name: string; method: number; crc32: number; compressedSize: number; uncompressedSize: number; localHeaderOffset: number };
export type ZipDirectory = { path: string; size: number; mtimeMs: number; entries: Map<string, ZipEntry> };

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const STORED = 0;
const DEFLATED = 8;

/** Reads the end-of-central-directory record and the central directory. */
export async function readZipDirectory(path: string): Promise<ZipDirectory> {
  const fh = await open(path, "r");
  try {
    const { size, mtimeMs } = await fh.stat();
    // The record is 22 bytes, followed by a comment of at most 64 KiB.
    const tailLen = Math.min(size, 22 + 0xffff);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === EOCD_SIG) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error("not a zip file");
    const count = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new Error("zip64 is not supported");
    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);
    const entries = new Map<string, ZipEntry>();
    let pos = 0;
    for (let n = 0; n < count; n++) {
      if (pos + 46 > cdSize || cd.readUInt32LE(pos) !== CENTRAL_SIG) throw new Error("malformed central directory");
      const nameLen = cd.readUInt16LE(pos + 28);
      const extraLen = cd.readUInt16LE(pos + 30);
      const commentLen = cd.readUInt16LE(pos + 32);
      const name = cd.toString("utf8", pos + 46, pos + 46 + nameLen);
      entries.set(name, {
        name,
        method: cd.readUInt16LE(pos + 10),
        crc32: cd.readUInt32LE(pos + 16),
        compressedSize: cd.readUInt32LE(pos + 20),
        uncompressedSize: cd.readUInt32LE(pos + 24),
        localHeaderOffset: cd.readUInt32LE(pos + 42)
      });
      pos += 46 + nameLen + extraLen + commentLen;
    }
    return { path, size, mtimeMs, entries };
  } finally {
    await fh.close();
  }
}

/**
 * Where an entry"s bytes begin. The local header repeats name and extra field with
 * its own lengths; its sizes are not trusted, because writers that stream (like
 * Playwright"s) leave them at zero and put the real sizes into the central directory.
 */
async function dataRange(dir: ZipDirectory, entry: ZipEntry): Promise<{ start: number; end: number }> {
  if (entry.method !== STORED && entry.method !== DEFLATED) throw new Error(`unsupported compression method ${entry.method} for ${entry.name}`);
  const fh = await open(dir.path, "r");
  try {
    const head = Buffer.alloc(30);
    await fh.read(head, 0, 30, entry.localHeaderOffset);
    if (head.readUInt32LE(0) !== LOCAL_SIG) throw new Error(`malformed local header for ${entry.name}`);
    const start = entry.localHeaderOffset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
    return { start, end: start + entry.compressedSize };
  } finally {
    await fh.close();
  }
}

/** The whole entry, inflated. For small entries such as screencast frames. */
export async function readZipEntry(dir: ZipDirectory, name: string): Promise<Buffer | null> {
  const entry = dir.entries.get(name);
  if (!entry) return null;
  const { start, end } = await dataRange(dir, entry);
  const raw = Buffer.alloc(end - start);
  if (raw.length) {
    const fh = await open(dir.path, "r");
    try {
      await fh.read(raw, 0, raw.length, start);
    } finally {
      await fh.close();
    }
  }
  return entry.method === DEFLATED ? inflateRawSync(raw) : raw;
}

/** The entry as a stream, inflated on the fly. For the large trace file. */
export async function streamZipEntry(dir: ZipDirectory, name: string): Promise<Readable | null> {
  const entry = dir.entries.get(name);
  if (!entry) return null;
  const { start, end } = await dataRange(dir, entry);
  if (end === start) return Readable.from([]);
  const raw = createReadStream(dir.path, { start, end: end - 1 });
  if (entry.method === STORED) return raw;
  const inflate = createInflateRaw();
  raw.on("error", (e) => inflate.destroy(e));
  return raw.pipe(inflate);
}

const COPY_CHUNK = 1024 * 1024;

/**
 * Writes the entries of several archives into one, copied as they are. `rename` gives an entry
 * its name in the result; of several entries with the same name the first one stays.
 */
export async function mergeZips(paths: string[], out: string, rename: (name: string, part: number) => string): Promise<void> {
  const target = await open(out, "w");
  try {
    const central: Buffer[] = [];
    const written = new Set<string>();
    let offset = 0;
    for (const [part, path] of paths.entries()) {
      const dir = await readZipDirectory(path);
      const source = await open(path, "r");
      try {
        for (const entry of dir.entries.values()) {
          const name = rename(entry.name, part);
          if (written.has(name)) continue;
          written.add(name);
          const encoded = Buffer.from(name, "utf8");
          const local = Buffer.alloc(30);
          local.writeUInt32LE(LOCAL_SIG, 0);
          writeEntryFields(local, 4, entry, encoded.length);
          await target.write(Buffer.concat([local, encoded]));
          const { start } = await dataRange(dir, entry);
          await copyBytes(source, start, entry.compressedSize, target);

          const record = Buffer.alloc(46);
          record.writeUInt32LE(CENTRAL_SIG, 0);
          record.writeUInt16LE(20, 4);
          writeEntryFields(record, 6, entry, encoded.length);
          record.writeUInt32LE(offset, 42);
          central.push(record, encoded);
          offset += local.length + encoded.length + entry.compressedSize;
        }
      } finally {
        await source.close();
      }
    }
    const directory = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(EOCD_SIG, 0);
    end.writeUInt16LE(written.size, 8);
    end.writeUInt16LE(written.size, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(offset, 16);
    await target.write(Buffer.concat([directory, end]));
  } finally {
    await target.close();
  }
}

/** The fields local header and central record share: version, UTF-8 flag, method, date, checksum, sizes, name length. */
function writeEntryFields(header: Buffer, at: number, entry: ZipEntry, nameLength: number): void {
  header.writeUInt16LE(20, at);
  header.writeUInt16LE(0x0800, at + 2);
  header.writeUInt16LE(entry.method, at + 4);
  header.writeUInt16LE(0x21, at + 8); // 1 January 1980: zero is no valid date
  header.writeUInt32LE(entry.crc32, at + 10);
  header.writeUInt32LE(entry.compressedSize, at + 14);
  header.writeUInt32LE(entry.uncompressedSize, at + 18);
  header.writeUInt16LE(nameLength, at + 22);
}

async function copyBytes(source: FileHandle, start: number, length: number, target: FileHandle): Promise<void> {
  const chunk = Buffer.alloc(Math.min(length, COPY_CHUNK));
  for (let done = 0; done < length; ) {
    const { bytesRead } = await source.read(chunk, 0, Math.min(chunk.length, length - done), start + done);
    if (!bytesRead) throw new Error("unexpected end of the archive");
    await target.write(chunk, 0, bytesRead);
    done += bytesRead;
  }
}
