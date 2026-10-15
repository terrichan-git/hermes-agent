/**
 * Archive scope filter.
 *
 * Decides, from the chat JID alone, whether a message may be persisted,
 * logged or served by the archive. It runs BEFORE any of those, and the
 * archive store repeats the check so an unfiltered caller cannot bypass it.
 *
 * Phase 1 admits groups (@g.us), newsletters/channels (@newsletter) and
 * community / announcement chats. Everything else is refused: direct
 * messages (@s.whatsapp.net, @lid), self-chat, status, broadcast lists and
 * unknown server types. Matching is strict and case-sensitive: a JID that
 * looks like an allowed one but carries extra separators, a device suffix,
 * or different case is treated as unknown rather than normalised into scope.
 */

const GROUP_LOCAL = /^[0-9]+(?:-[0-9]+)?$/;
const NEWSLETTER_LOCAL = /^[0-9]+$/;
// Control characters, whitespace and separators other than the single '@'.
const FORBIDDEN_CHARS = /[\s\u0000-\u001f\u007f]/;
const MAX_JID_LENGTH = 128;

const DM_SERVERS = new Set(['s.whatsapp.net', 'lid', 'c.us', 'hosted', 'hosted.lid']);
const KNOWN_GROUP_KINDS = new Set(['community', 'community_announce']);

function refuse(reason) {
  return { inScope: false, kind: null, reason };
}

// The user part of a JID without device suffix or server, e.g. "1234:5@lid" -> "1234".
function userPart(jid) {
  return String(jid).split('@', 1)[0].split(':', 1)[0];
}

/**
 * Classify a chat JID.
 *
 * @param {string} jid  Chat JID as delivered by Baileys (key.remoteJid).
 * @param {object} [opts]
 * @param {string[]} [opts.selfIds]   The bridge's own JIDs (phone and LID), used to
 *                                    name self-chat explicitly in the refusal reason.
 * @param {Map<string,string>} [opts.knownKinds]  Known chat kinds from the chats table,
 *                                    e.g. 'community' or 'community_announce' for @g.us ids.
 * @returns {{inScope: boolean, kind: string|null, reason: string}}
 */
export function classifyChatJid(jid, { selfIds = [], knownKinds = null } = {}) {
  if (typeof jid !== 'string' || jid.length === 0 || jid.length > MAX_JID_LENGTH) {
    return refuse('malformed');
  }
  if (FORBIDDEN_CHARS.test(jid) || jid.split('@').length !== 2) {
    return refuse('malformed');
  }

  const at = jid.indexOf('@');
  const local = jid.slice(0, at);
  const server = jid.slice(at + 1);

  if (jid === 'status@broadcast') return refuse('status_broadcast');
  if (server === 'broadcast') return refuse('broadcast_list');

  if (server === 'g.us') {
    if (!GROUP_LOCAL.test(local)) return refuse('unknown_type');
    const known = knownKinds?.get(jid);
    const kind = KNOWN_GROUP_KINDS.has(known) ? known : 'group';
    return { inScope: true, kind, reason: 'group' };
  }

  if (server === 'newsletter') {
    if (!NEWSLETTER_LOCAL.test(local)) return refuse('unknown_type');
    return { inScope: true, kind: 'channel', reason: 'channel' };
  }

  if (DM_SERVERS.has(server)) {
    const chatUser = userPart(jid);
    const self = selfIds.some(id => typeof id === 'string' && id && userPart(id) === chatUser);
    return refuse(self ? 'self_chat' : 'direct_message');
  }

  return refuse('unknown_type');
}

export function isInArchiveScope(jid, opts) {
  return classifyChatJid(jid, opts).inScope;
}
