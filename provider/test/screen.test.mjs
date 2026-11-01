import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Screen, cellWidth, parseInput, wrap } from '../src/screen.mjs';

const plain = text => text.replace(/\x1b\[[0-9;]*m/g, '');

test('wide characters take two cells when wrapping', () => {
  assert.equal(cellWidth('中'.codePointAt(0)), 2);
  assert.equal(cellWidth('a'.codePointAt(0)), 1);
  assert.deepEqual(wrap('中文abc', 4), ['中文', 'abc']);
  assert.deepEqual(wrap('', 4), ['']);
});

test('render is always exactly rows lines and shows the tail of the output', () => {
  const screen = new Screen({ cols: 20, rows: 5 });
  for (let i = 1; i <= 10; i += 1) screen.writeLine(`line ${i}`);
  const rows = plain(screen.render()).split('\n');
  assert.equal(rows.length, 5);
  assert.deepEqual(rows.slice(0, 3), ['line 8', 'line 9', 'line 10']);
  assert.equal(rows[3], '─'.repeat(20));
  assert.equal(rows[4], '› ');
});

test('output cannot inject cursor movement; a partial line is shown as it streams', () => {
  const screen = new Screen({ cols: 40, rows: 4 });
  screen.write('ok\x1b[2J\x07 done\npartial');
  assert.deepEqual(plain(screen.render()).split('\n').slice(0, 2), ['ok[2J done', 'partial']);
});

test('the input line edits, then is taken on submit; the hint shows only when it is empty', () => {
  const screen = new Screen({ cols: 40, rows: 3 });
  screen.setHint('type here');
  assert.match(plain(screen.render()), /› type here$/);
  screen.type('改一下');
  screen.backspace();
  assert.match(plain(screen.render()), /› 改一$/);
  assert.equal(screen.takeInput(), '改一');
  assert.equal(screen.input, '');
});

test('raw input bytes become editing actions; escape sequences are skipped', () => {
  assert.deepEqual(parseInput('ab\x7fc\r'), [
    { type: 'text', text: 'ab' }, { type: 'backspace' }, { type: 'text', text: 'c' }, { type: 'submit' }]);
  assert.deepEqual(parseInput('\x1b[A\x1bOP'), []);
  assert.deepEqual(parseInput('\x1b'), [{ type: 'stop' }]);
  assert.deepEqual(parseInput('x\x03'), [{ type: 'text', text: 'x' }, { type: 'stop' }]);
  assert.deepEqual(parseInput('\x1b[200~粘贴\x1b[201~'), [{ type: 'text', text: '粘贴' }]);
  assert.deepEqual(parseInput('a\r\nb'), [{ type: 'text', text: 'a' }, { type: 'submit' }, { type: 'text', text: 'b' }]);
});
