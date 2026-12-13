import type { PakFileEntry, FileTree } from '@/types';
import JSZip from 'jszip';

const PAK_HEADER_ID = 'PACK';
const PAK_HEADER_SIZE = 12;
const PAK_DIR_ENTRY_SIZE = 64;
// Quake 1 and the classic GoldSrc filesystem use this limit.
const MAX_PAK_ENTRIES = 2048;
const MAX_ZIP_ENTRIES = 65535;

/** Normalize and validate a game-archive path (not an OS filesystem path). */
export function normalizeArchivePath(input: string, allowDirectory = false): string {
  if (typeof input !== 'string' || input.length === 0 || input.includes('\0')) {
    throw new Error('Archive entry has an empty or invalid path.');
  }

  const normalized = input.replace(/\\/g, '/');
  const path = allowDirectory ? normalized.replace(/\/+$/, '') : normalized;

  if (!path || path.startsWith('/') || /^[a-z]:/i.test(path)) {
    throw new Error(`Archive path must be relative: "${input}".`);
  }

  const segments = path.split('/');
  if (segments.some(segment => !segment || segment === '.' || segment === '..' || segment.includes(':') || /[\u0000-\u001f\u007f]/.test(segment))) {
    throw new Error(`Archive path contains an invalid component: "${input}".`);
  }

  return segments.join('/');
}

function validateUniquePaths(entries: PakFileEntry[]): void {
  const filePaths = new Map<string, string>();
  const directoryPaths = new Map<string, string>();

  for (const entry of entries) {
    const logicalPath = entry.isDirectory
      ? entry.path.replace(/\/\.placeholder$/, '')
      : entry.path;
    const path = normalizeArchivePath(logicalPath);
    const key = path.toLowerCase();

    if (entry.isDirectory) {
      const previousDirectory = directoryPaths.get(key);
      if (previousDirectory) {
        throw new Error(`Duplicate directory path (case-insensitive): "${previousDirectory}" and "${path}".`);
      }
      const conflictingFile = filePaths.get(key);
      if (conflictingFile) {
        throw new Error(`Path conflict: "${path}" is represented as both a file and a directory.`);
      }
      directoryPaths.set(key, path);
    } else {
      const previousFile = filePaths.get(key);
      if (previousFile) {
        throw new Error(`Duplicate archive path (case-insensitive): "${previousFile}" and "${path}".`);
      }
      if (directoryPaths.has(key)) {
        throw new Error(`Path conflict: "${path}" is represented as both a file and a directory.`);
      }
      filePaths.set(key, path);
    }
  }

  // A regular file cannot be used as a parent of either a file or a directory.
  for (const path of [...filePaths.values(), ...directoryPaths.values()]) {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/').toLowerCase();
      if (filePaths.has(parent)) {
        throw new Error(`File path conflict: "${parts.slice(0, i).join('/')}" is both a file and a directory.`);
      }
    }
  }
}

/** Parse a Quake/GoldSrc PAK archive. */
export async function parsePak(buffer: ArrayBuffer): Promise<PakFileEntry[]> {
  if (buffer.byteLength < PAK_HEADER_SIZE) {
    throw new Error('PAK file is smaller than its 12-byte header.');
  }

  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const headerId = new TextDecoder('ascii').decode(bytes.subarray(0, 4));
  if (headerId !== PAK_HEADER_ID) {
    throw new Error('Invalid PAK file format.');
  }

  const dirOffset = view.getUint32(4, true);
  const dirLength = view.getUint32(8, true);
  const dirEnd = dirOffset + dirLength;

  if (dirOffset < PAK_HEADER_SIZE || dirOffset > buffer.byteLength || !Number.isSafeInteger(dirEnd) || dirEnd > buffer.byteLength) {
    throw new Error('PAK directory is out of bounds.');
  }
  if (dirLength % PAK_DIR_ENTRY_SIZE !== 0) {
    throw new Error('PAK directory size is not a multiple of 64 bytes.');
  }

  const numEntries = dirLength / PAK_DIR_ENTRY_SIZE;
  if (numEntries > MAX_PAK_ENTRIES) {
    throw new Error(`PAK contains ${numEntries} entries; Quake/GoldSrc compatibility limit is ${MAX_PAK_ENTRIES}.`);
  }

  const entries: PakFileEntry[] = [];

  for (let i = 0; i < numEntries; i++) {
    const entryOffset = dirOffset + i * PAK_DIR_ENTRY_SIZE;
    const nameBytes = bytes.subarray(entryOffset, entryOffset + 56);
    const nameEnd = nameBytes.indexOf(0);
    if (nameEnd < 0) {
      throw new Error(`PAK entry ${i + 1} has no NUL terminator in its 56-byte filename field.`);
    }

    // PAK does not define a character encoding for names. Map bytes directly to
    // single-byte code points for display and keep the source bytes for lossless round-trips.
    const rawPathBytes = nameBytes.slice(0, nameEnd);
    const rawName = Array.from(rawPathBytes, byte => String.fromCharCode(byte)).join('');
    const path = normalizeArchivePath(rawName);

    const fileOffset = view.getUint32(entryOffset + 56, true);
    const fileSize = view.getUint32(entryOffset + 60, true);
    const fileEnd = fileOffset + fileSize;

    if (fileOffset > buffer.byteLength || !Number.isSafeInteger(fileEnd) || fileEnd > buffer.byteLength || (fileSize > 0 && fileOffset < PAK_HEADER_SIZE)) {
      throw new Error(`PAK entry "${path}" points outside the archive.`);
    }
    if (fileSize > 0 && fileOffset < dirEnd && fileEnd > dirOffset) {
      throw new Error(`PAK entry "${path}" overlaps the archive directory.`);
    }

    entries.push({
      name: path.split('/').pop() || '',
      path,
      offset: fileOffset,
      size: fileSize,
      data: buffer.slice(fileOffset, fileEnd),
      pakNameBytes: rawPathBytes,
    });
  }

  validateUniquePaths(entries);
  return entries;
}

/** Create a Quake/GoldSrc PAK archive. Empty-directory markers are not serialized. */
export async function createPak(entries: PakFileEntry[]): Promise<ArrayBuffer> {
  const files = entries.filter(entry => !entry.isDirectory);
  if (files.length > MAX_PAK_ENTRIES) {
    throw new Error(`PAK supports at most ${MAX_PAK_ENTRIES} entries for Quake/GoldSrc compatibility.`);
  }
  validateUniquePaths(files);

  const encoder = new TextEncoder();
  let currentOffset = PAK_HEADER_SIZE;
  const encodedEntries = files.map(entry => {
    const path = normalizeArchivePath(entry.path);
    const originalName = entry.pakNameBytes
      ? Array.from(entry.pakNameBytes, byte => String.fromCharCode(byte)).join('')
      : null;
    const nameBytes = originalName === path && entry.pakNameBytes
      ? new Uint8Array(entry.pakNameBytes)
      : encoder.encode(path);
    // The classic engine copies the field as a C string; keep one byte for NUL.
    if (nameBytes.byteLength > 55) {
      throw new Error(`PAK filename "${path}" is ${nameBytes.byteLength} bytes; the Quake/GoldSrc-safe limit is 55 UTF-8 bytes.`);
    }
    if (entry.data.byteLength > 0xffffffff) {
      throw new Error(`File "${path}" is too large for the PAK format.`);
    }
    const offset = currentOffset;
    currentOffset += entry.data.byteLength;
    if (currentOffset > 0xffffffff) {
      throw new Error('Archive is too large for the 32-bit PAK format.');
    }
    return { path, nameBytes, data: new Uint8Array(entry.data), offset, size: entry.data.byteLength };
  });

  const dirOffset = currentOffset;
  const dirLength = encodedEntries.length * PAK_DIR_ENTRY_SIZE;
  const totalSize = dirOffset + dirLength;
  if (dirLength > 0xffffffff || totalSize > 0xffffffff || !Number.isSafeInteger(totalSize)) {
    throw new Error('Archive exceeds the limits of the PAK format.');
  }

  const buffer = new ArrayBuffer(totalSize);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  bytes.set(encoder.encode(PAK_HEADER_ID), 0);
  view.setUint32(4, dirOffset, true);
  view.setUint32(8, dirLength, true);

  for (const entry of encodedEntries) {
    bytes.set(entry.data, entry.offset);
  }

  let directoryCursor = dirOffset;
  for (const entry of encodedEntries) {
    const nameField = new Uint8Array(56);
    nameField.set(entry.nameBytes);
    bytes.set(nameField, directoryCursor);
    directoryCursor += 56;
    view.setUint32(directoryCursor, entry.offset, true);
    view.setUint32(directoryCursor + 4, entry.size, true);
    directoryCursor += 8;
  }

  return buffer;
}


/** Validate central-directory features supported by Xash3D's ZIP reader. */
function validateZipCentralDirectory(buffer: ArrayBuffer): void {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const minimumEocdSize = 22;
  if (buffer.byteLength < minimumEocdSize) throw new Error('ZIP file is too small to contain an End of Central Directory record.');

  const minimumOffset = Math.max(0, buffer.byteLength - minimumEocdSize - 0xffff);
  let eocdOffset = -1;
  for (let offset = buffer.byteLength - minimumEocdSize; offset >= minimumOffset; offset--) {
    if (view.getUint32(offset, true) !== 0x06054b50) continue;
    const commentLength = view.getUint16(offset + 20, true);
    if (offset + minimumEocdSize + commentLength === buffer.byteLength) {
      eocdOffset = offset;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('ZIP End of Central Directory record was not found.');

  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const centralDirectoryDisk = view.getUint16(eocdOffset + 6, true);
  const entriesOnDisk = view.getUint16(eocdOffset + 8, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralDirectorySize = view.getUint32(eocdOffset + 12, true);
  const centralDirectoryOffset = view.getUint32(eocdOffset + 16, true);

  if (diskNumber !== 0 || centralDirectoryDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new Error('Multi-disk ZIP archives are not supported by Quake-family game archives.');
  }
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP contains ${totalEntries} entries; the Xash3D-compatible limit is ${MAX_ZIP_ENTRIES}.`);
  }
  if (centralDirectorySize === 0xffffffff || centralDirectoryOffset === 0xffffffff) {
    throw new Error('ZIP64 archives are not supported by Xash3D FWGS.');
  }

  const centralDirectoryEnd = centralDirectoryOffset + centralDirectorySize;
  if (!Number.isSafeInteger(centralDirectoryEnd) || centralDirectoryEnd > eocdOffset) {
    throw new Error('ZIP central directory is out of bounds.');
  }

  const pathEntries: PakFileEntry[] = [];
  let cursor = centralDirectoryOffset;
  for (let index = 0; index < totalEntries; index++) {
    if (cursor + 46 > centralDirectoryEnd || view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error(`ZIP central directory entry ${index + 1} is missing or truncated.`);
    }

    const generalPurposeFlags = view.getUint16(cursor + 8, true);
    const compressionMethod = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const fileNameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const startDisk = view.getUint16(cursor + 34, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);
    const recordEnd = cursor + 46 + fileNameLength + extraLength + commentLength;

    if (fileNameLength === 0 || recordEnd > centralDirectoryEnd) {
      throw new Error(`ZIP central directory entry ${index + 1} has an invalid name or truncated metadata.`);
    }
    if ((generalPurposeFlags & 0x0001) !== 0 || (generalPurposeFlags & 0x0040) !== 0) {
      throw new Error('Encrypted ZIP entries are not supported by Xash3D FWGS.');
    }
    if (compressionMethod !== 0 && compressionMethod !== 8) {
      throw new Error(`ZIP entry ${index + 1} uses unsupported compression method ${compressionMethod}; only STORE and DEFLATE are supported.`);
    }
    if (startDisk !== 0 || compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      throw new Error('ZIP64 or multi-disk entries are not supported by Xash3D FWGS.');
    }

    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + fileNameLength);
    const rawName = Array.from(nameBytes, byte => String.fromCharCode(byte)).join('');
    const isDirectory = rawName.endsWith('/');
    const path = normalizeArchivePath(rawName, isDirectory);
    if (isDirectory && uncompressedSize !== 0) {
      throw new Error(`ZIP directory entry "${path}" unexpectedly contains file data.`);
    }

    pathEntries.push({
      name: path.split('/').pop() || '',
      path,
      offset: localHeaderOffset,
      size: uncompressedSize,
      data: new ArrayBuffer(0),
      isDirectory,
    });
    cursor = recordEnd;
  }

  // JSZip stores entries in a map and can replace duplicate names during load.
  // Validate the raw central-directory names first so duplicates cannot vanish.
  validateUniquePaths(pathEntries);
}

/** Parse ZIP/PK3 archives while retaining genuinely empty directories. */
export async function parseZip(buffer: ArrayBuffer): Promise<PakFileEntry[]> {
  validateZipCentralDirectory(buffer);
  const zip = await JSZip.loadAsync(buffer, { checkCRC32: true });
  const files = Object.values(zip.files);

  const entries: PakFileEntry[] = [];
  const explicitDirectories = files.filter(file => file.dir);

  for (const zipEntry of files) {
    const unsafeName = (zipEntry as JSZip.JSZipObject & { unsafeOriginalName?: string }).unsafeOriginalName;
    if (unsafeName && unsafeName !== zipEntry.name) {
      throw new Error(`Unsafe ZIP path was rejected: "${unsafeName}".`);
    }

    if (zipEntry.dir) continue;
    const path = normalizeArchivePath(zipEntry.name);
    const data = await zipEntry.async('arraybuffer');
    entries.push({ name: path.split('/').pop() || '', path, offset: 0, size: data.byteLength, data });
  }

  for (const directory of explicitDirectories) {
    const directoryPath = normalizeArchivePath(directory.name, true);
    const hasDescendants = files.some(candidate => candidate !== directory && candidate.name.startsWith(`${directoryPath}/`));
    if (!hasDescendants) {
      entries.push({
        name: '.placeholder',
        path: `${directoryPath}/.placeholder`,
        offset: 0,
        size: 0,
        data: new ArrayBuffer(0),
        isDirectory: true,
      });
    }
  }

  validateUniquePaths(entries);
  return entries;
}

/** Create a standard ZIP/PK3 archive, including explicit empty-directory records. */
export async function createZip(entries: PakFileEntry[], compressionLevel = 6): Promise<ArrayBuffer> {
  if (!Number.isInteger(compressionLevel) || compressionLevel < 0 || compressionLevel > 9) {
    throw new Error('ZIP compression level must be an integer from 0 to 9.');
  }

  const files = entries.filter(entry => !entry.isDirectory);
  validateUniquePaths(entries);

  // JSZip creates explicit directory records for parent folders by default.
  // Count those too, because Xash3D stores the central-directory count in 16 bits.
  const directoryPaths = new Set<string>();
  for (const entry of entries) {
    const directoryPath = entry.isDirectory ? entry.path.replace(/\/\.placeholder$/, '') : entry.path;
    const parts = normalizeArchivePath(directoryPath).split('/');
    const folderParts = entry.isDirectory ? parts.length : parts.length - 1;
    for (let i = 1; i <= folderParts; i++) directoryPaths.add(parts.slice(0, i).join('/'));
    if (!entry.isDirectory && entry.data.byteLength > 0xffffffff) {
      throw new Error(`ZIP entry "${entry.path}" exceeds the 32-bit size limit supported by Xash3D FWGS.`);
    }
  }
  if (files.length + directoryPaths.size > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP would contain more than ${MAX_ZIP_ENTRIES} central-directory entries; Xash3D FWGS uses a 16-bit entry count.`);
  }

  const zip = new JSZip();

  for (const entry of entries) {
    if (entry.isDirectory) {
      const directoryPath = entry.path.replace(/\/\.placeholder$/, '');
      if (directoryPath) zip.folder(normalizeArchivePath(directoryPath));
      continue;
    }

    const path = normalizeArchivePath(entry.path);
    zip.file(path, entry.data, {
      compression: compressionLevel > 0 ? 'DEFLATE' : 'STORE',
      compressionOptions: compressionLevel > 0 ? { level: compressionLevel } : undefined,
      createFolders: true,
    });
  }

  const buffer = await zip.generateAsync({ type: 'arraybuffer' });
  if (buffer.byteLength > 0xffffffff) {
    throw new Error('Generated ZIP exceeds the 4 GiB file-size limit supported by Xash3D FWGS.');
  }
  return buffer;
}

/** Build a safe hierarchical tree; null-prototype objects avoid special-key collisions. */
export function buildFileTree(entries: PakFileEntry[]): FileTree {
  const tree: FileTree = Object.create(null);
  if (!Array.isArray(entries)) return tree;

  const sortedEntries = [...entries].sort((a, b) => a.path.localeCompare(b.path));
  for (const entry of sortedEntries) {
    const parts = entry.path.split('/');
    let currentLevel = tree;

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part) continue;
      const isLastPart = i === parts.length - 1;
      const currentPath = parts.slice(0, i + 1).join('/');

      if (!Object.prototype.hasOwnProperty.call(currentLevel, part)) {
        if (isLastPart) {
          if (entry.isDirectory) continue;
          currentLevel[part] = { type: 'file', name: part, path: currentPath, file: entry };
        } else {
          currentLevel[part] = { type: 'folder', name: part, path: currentPath, children: Object.create(null) };
        }
      }

      const node = currentLevel[part];
      if (node.type === 'folder' && node.children) {
        currentLevel = node.children;
      } else if (!isLastPart) {
        console.warn(`Cannot create directory structure. A file exists at path: ${node.path}`);
        break;
      }
    }
  }

  return tree;
}

export async function calculateHash(buffer: ArrayBuffer): Promise<string> {
  const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(hashBuffer), byte => byte.toString(16).padStart(2, '0')).join('');
}
