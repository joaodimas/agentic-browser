import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { prepareUpload } from '../src/uploads.mjs';

test('upload requires the exact checksum and refuses symlinks and non-files', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file_path = path.join(dir, 'fixture.parquet'), data = Buffer.from('synthetic fixture');
  fs.writeFileSync(file_path, data);
  const expected_sha256 = crypto.createHash('sha256').update(data).digest('hex');
  const upload = prepareUpload({ file_path, expected_sha256, filename: '../../summary.parquet' });
  assert.equal(upload.payload.name, 'summary.parquet');
  assert.deepEqual(upload.payload.buffer, data);
  assert.throws(() => prepareUpload({ file_path, expected_sha256: '0'.repeat(64) }), { code: 'UPLOAD_HASH_MISMATCH' });
  assert.throws(() => prepareUpload({ file_path: dir, expected_sha256 }), { code: 'INVALID_UPLOAD' });
  const link = path.join(dir, 'link'); fs.symlinkSync(file_path, link);
  assert.throws(() => prepareUpload({ file_path: link, expected_sha256 }), { code: 'ELOOP' });
  fs.writeFileSync(file_path, 'changed');
  assert.throws(() => prepareUpload({ file_path, expected_sha256 }), { code: 'UPLOAD_HASH_MISMATCH' });
});

test('PDF attachments carry the MIME type required by PDF-only pickers', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-pdf-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file_path = path.join(dir, 'paper.pdf');
  for (const [content, mimeType] of [['%PDF-1.4\nSynthetic fixture', 'application/pdf'], ['not a PDF', 'application/octet-stream']]) {
    fs.writeFileSync(file_path, content);
    const expected_sha256 = crypto.createHash('sha256').update(content).digest('hex');
    assert.equal(prepareUpload({ file_path, expected_sha256 }).payload.mimeType, mimeType);
  }
});
