// A rendered "screen" for botmux's terminal views (card screenshot, scrollback,
// Web terminal). The remote CLI runs headless under the Agent SDK, so there is
// no real terminal to mirror: this redraws the turn's progress, tool calls and
// results as a full ANSI viewport, plus an input line for type-ahead.
//
// Each snapshot is a complete viewport (protocol `terminal_screen`), never a
// delta, and it is display-only: turn completion comes from final/failure.

const ESC = '\x1b[';
const STYLE = {
  dim: `${ESC}2m`, bold: `${ESC}1m`, cyan: `${ESC}36m`, red: `${ESC}31m`,
  yellow: `${ESC}33m`, green: `${ESC}32m`, reset: `${ESC}0m`,
};
const MAX_LINES = 2000;
const MAX_INPUT_CHARS = 8000;

/** Terminal cell width of one code point (wide East Asian characters take 2). */
export function cellWidth(cp) {
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (cp >= 0x300 && cp <= 0x36f) return 0; // combining marks
  if ((cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f)
      || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff)
      || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60)
      || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1faff)
      || (cp >= 0x20000 && cp <= 0x3fffd)) return 2;
  return 1;
}

/** Split one logical line into rows of at most `cols` cells. */
export function wrap(line, cols) {
  const rows = [];
  let row = '';
  let width = 0;
  for (const ch of line) {
    const w = cellWidth(ch.codePointAt(0));
    if (width + w > cols && row) {
      rows.push(row);
      row = '';
      width = 0;
    }
    row += ch;
    width += w;
  }
  rows.push(row);
  return rows;
}

function styleFor(line) {
  if (line.startsWith('⏺')) return STYLE.cyan;
  if (line.startsWith('  └')) return line.endsWith('(error)') ? STYLE.red : STYLE.dim;
  if (line.startsWith('↳')) return STYLE.yellow;
  if (line.startsWith('✗')) return STYLE.red;
  if (line.startsWith('✔')) return STYLE.green;
  if (line.startsWith('›')) return STYLE.bold;
  return '';
}

export class Screen {
  constructor({ cols = 120, rows = 40 } = {}) {
    this.cols = cols;
    this.rows = rows;
    this.lines = [];
    this.partial = '';
    this.input = '';
    this.hint = '';
  }

  resize(cols, rows) {
    this.cols = cols;
    this.rows = rows;
  }

  /** Append output text (may contain several lines, or end mid-line). */
  write(text) {
    const parts = `${this.partial}${String(text).replace(/\r\n?/g, '\n')}`.split('\n');
    this.partial = parts.pop();
    // Strip control characters other than tab so output cannot move the cursor.
    for (const part of parts) this.lines.push(part.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ''));
    if (this.lines.length > MAX_LINES) this.lines.splice(0, this.lines.length - MAX_LINES);
  }

  writeLine(text) {
    if (this.partial) this.write('\n');
    this.write(`${text}\n`);
  }

  setHint(text) {
    this.hint = text;
  }

  type(text) {
    this.input = `${this.input}${text}`.slice(0, MAX_INPUT_CHARS);
  }

  backspace() {
    this.input = Array.from(this.input).slice(0, -1).join('');
  }

  takeInput() {
    const line = this.input;
    this.input = '';
    return line;
  }

  render() {
    const cols = Math.max(1, this.cols);
    const bodyRows = Math.max(1, this.rows - 2);
    const logical = this.partial ? [...this.lines, this.partial] : this.lines;
    const out = [];
    // Only the tail can be visible; wrap from the end until the body is full.
    for (let i = logical.length - 1; i >= 0 && out.length < bodyRows; i -= 1) {
      const style = styleFor(logical[i]);
      const rows = wrap(logical[i].replace(/\t/g, '  '), cols);
      for (let j = rows.length - 1; j >= 0 && out.length < bodyRows; j -= 1) {
        out.unshift(style ? `${style}${rows[j]}${STYLE.reset}` : rows[j]);
      }
    }
    while (out.length < bodyRows) out.push('');
    const separator = `${STYLE.dim}${'─'.repeat(cols)}${STYLE.reset}`;
    const prompt = this.input || !this.hint
      ? `› ${this.input}`
      : `› ${STYLE.dim}${this.hint}${STYLE.reset}`;
    // The input line shows its tail when longer than the terminal.
    const promptRows = wrap(prompt, cols);
    return [...out, separator, promptRows[promptRows.length - 1]].join('\n');
  }
}

/**
 * Turn raw terminal input bytes into editing actions. Escape sequences
 * (arrows, function keys, bracketed-paste markers) are skipped; a lone ESC is
 * a stop request.
 */
export function parseInput(data) {
  const actions = [];
  let text = '';
  const flush = () => {
    if (text) actions.push({ type: 'text', text });
    text = '';
  };
  const chars = Array.from(String(data));
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (ch === '\x1b') {
      const next = chars[i + 1];
      if (next === '[' || next === 'O') {
        // CSI / SS3: skip parameters up to the final byte (0x40–0x7e).
        i += 2;
        while (i < chars.length && !/[\x40-\x7e]/.test(chars[i])) i += 1;
        continue;
      }
      flush();
      actions.push({ type: 'stop' });
      continue;
    }
    if (ch === '\x03') { flush(); actions.push({ type: 'stop' }); continue; }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\n' && chars[i - 1] === '\r') continue;
      flush();
      actions.push({ type: 'submit' });
      continue;
    }
    if (ch === '\x7f' || ch === '\b') { flush(); actions.push({ type: 'backspace' }); continue; }
    if (ch.codePointAt(0) < 0x20) continue;
    text += ch;
  }
  flush();
  return actions;
}
