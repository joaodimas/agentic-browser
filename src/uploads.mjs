import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fail, safeDownloadName } from './common.mjs';

// The caller must identify the authorized file by its expected checksum.
// Bytes stay inside the broker and move only to the selected file input.
export function prepareUpload({ file_path, expected_sha256, filename }) {
  if (typeof file_path !== 'string' || !path.isAbsolute(file_path) || !/^[a-f0-9]{64}$/.test(expected_sha256 || ''))
    fail('INVALID_UPLOAD', 'Supply an absolute file path and its expected SHA-256.');
  let fd;
  try {
    fd = fs.openSync(file_path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.size > 20 * 1024 * 1024)
      fail('INVALID_UPLOAD', 'Upload must be a user-owned regular file of at most 20 MiB.');
    const buffer = fs.readFileSync(fd), sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    if (sha256 !== expected_sha256) fail('UPLOAD_HASH_MISMATCH', 'File changed or checksum does not match; nothing was uploaded.');
    const name = safeDownloadName(filename || path.basename(file_path));
    const mimeType = name.toLowerCase().endsWith('.pdf') && buffer.subarray(0, 5).toString() === '%PDF-'
      ? 'application/pdf' : 'application/octet-stream';
    return { payload: { name, mimeType, buffer }, bytes: buffer.length, sha256 };
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
