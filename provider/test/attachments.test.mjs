import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CONTAINER_ATTACHMENTS_ROOT, extractAttachments } from '../src/attachments.mjs';

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'att-'));
  const root = join(base, 'attachments');
  const dir = join(root, 'cli_app', 'om_1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'shot one.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(dir, 'report&v2.pdf'), 'pdf');
  const outside = join(base, 'secret.txt');
  writeFileSync(outside, 'do not upload');
  symlinkSync(outside, join(dir, 'link.txt'));
  return { root, dir, outside };
}

const block = paths => `<attachments hint="x">\n${paths.map((p, i) => `  <image n="${i + 1}" path="${p}" mime_type="image/png" />`).join('\n')}\n</attachments>\n<user_message>看图</user_message>`;

test('ships files under the attachments root and rewrites their paths', () => {
  const { root, dir } = fixture();
  const content = block([join(dir, 'shot one.png'), join(dir, 'report&amp;v2.pdf')]);
  const out = extractAttachments(content, { turnId: 'om_1', root });
  assert.deepEqual(out.attachments.map(a => a.name), ['01-shot_one.png', '02-report_v2.pdf']);
  assert.equal(Buffer.from(out.attachments[0].dataBase64, 'base64').length, 4);
  assert.ok(out.content.includes(`path="${CONTAINER_ATTACHMENTS_ROOT}/om_1/01-shot_one.png"`));
  assert.ok(!out.content.includes(dir));
  assert.match(out.content, /<user_message>看图<\/user_message>/);
  assert.deepEqual(out.skipped, []);
});

test('never reads files outside the root, including through symlinks', () => {
  const { root, dir, outside } = fixture();
  const out = extractAttachments(block([outside, join(dir, 'link.txt'), join(dir, 'missing.png')]), { turnId: 't', root });
  assert.deepEqual(out.attachments, []);
  assert.equal(out.skipped.length, 3);
  assert.ok(out.content.includes(`path="${outside}"`), 'unshipped paths are left untouched');
});

test('content without attachments passes through unchanged', () => {
  const out = extractAttachments('<user_message>hi</user_message>', { turnId: 't', root: '/nonexistent' });
  assert.equal(out.content, '<user_message>hi</user_message>');
  assert.deepEqual(out.attachments, []);
});
