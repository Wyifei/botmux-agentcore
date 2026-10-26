// Ship the turn's Lark attachments to the container.
//
// botmux renders attachments into the turn content as
//   <attachments hint="…">
//     <image n="1" path="/…/data/attachments/<app>/<messageId>/a.png" mime_type="image/png" />
//   </attachments>
// Those paths only exist on the botmux host. The provider reads the files,
// sends them with start_turn (the container writes them under
// /mnt/workspace/.botmux/attachments/<turnId>/) and rewrites each path to its
// container location so Claude can open it.
//
// Only files inside the botmux attachments root are ever read, so turn
// content cannot make the provider upload arbitrary host files.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, sep } from 'node:path';

export const CONTAINER_ATTACHMENTS_ROOT = '/mnt/workspace/.botmux/attachments';
const MAX_TOTAL_BYTES = 20 * 1024 * 1024; // the container's limit
const PATH_ATTR_RE = /(<(?:image|file)\b[^>]*?\bpath=")([^"]*)(")/g;

export function defaultAttachmentsRoot(env = process.env) {
  return env.AGENTCORE_ATTACHMENTS_ROOT || join(homedir(), '.botmux', 'data', 'attachments');
}

const xmlUnescape = s => s
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const xmlEscape = s => s
  .replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Container file name: unique within the turn, limited to [A-Za-z0-9._-]. */
function containerName(index, hostPath) {
  const base = basename(hostPath).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '') || 'attachment';
  return `${String(index + 1).padStart(2, '0')}-${base}`.slice(0, 128);
}

function insideRoot(path, root) {
  try {
    const real = realpathSync(path);
    const realRoot = realpathSync(root);
    return real.startsWith(realRoot + sep) ? real : null;
  } catch {
    return null;
  }
}

/**
 * @returns {{ content: string, attachments: {name: string, dataBase64: string}[], skipped: string[] }}
 */
export function extractAttachments(content, { turnId, root = defaultAttachmentsRoot() }) {
  const attachments = [];
  const skipped = [];
  let total = 0;
  const rewritten = String(content).replace(PATH_ATTR_RE, (whole, head, rawPath, tail) => {
    const hostPath = xmlUnescape(rawPath);
    const real = insideRoot(hostPath, root);
    if (!real || !statSync(real).isFile()) {
      skipped.push(hostPath);
      return whole;
    }
    const size = statSync(real).size;
    if (total + size > MAX_TOTAL_BYTES) {
      skipped.push(hostPath);
      return whole;
    }
    total += size;
    const name = containerName(attachments.length, real);
    attachments.push({ name, dataBase64: readFileSync(real).toString('base64') });
    return `${head}${xmlEscape(`${CONTAINER_ATTACHMENTS_ROOT}/${turnId}/${name}`)}${tail}`;
  });
  return { content: rewritten, attachments, skipped };
}
