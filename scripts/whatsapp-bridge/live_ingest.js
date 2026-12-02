/**
 * Live inbound archive write (vault#658 1:1 read-only ingest).
 *
 * Records one Baileys message through the archive store. The store applies
 * the scope filter, so this module has no chat-kind branch and never touches
 * the socket (no receipts, presence, or sends). A write error is swallowed;
 * the log callback receives only err.code.
 */

export function archiveLiveMessage(archive, msg, log = () => {}) {
  try {
    return archive.recordMessages([{
      key: msg.key,
      message: msg.message,
      timestamp: msg.messageTimestamp,
    }]);
  } catch (err) {
    log((err && err.code) || 'error');
  }
}
