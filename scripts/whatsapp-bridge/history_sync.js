/**
 * History sync and on-demand backfill (vault#658 phase 2). Wired only when
 * BRIDGE_HISTORY_SYNC_ENABLED and the archive are both on.
 *
 * Baileys 7.0.0-rc13 contract (checked against node_modules):
 *   sock.fetchMessageHistory(count, oldestMsgKey, oldestMsgTimestampMs) -> Promise<requestId>
 *   It sends a peer-data-operation request to the account's own primary phone. The
 *   messages do NOT come back from the call: they arrive later as a
 *   'messaging-history.set' event (syncType ON_DEMAND = 6) carrying
 *   peerDataRequestSessionId. ingestHistory() is the single entry point for every
 *   history batch, so live, initial and on-demand batches share one scoped,
 *   idempotent write path, and on-demand batches also resolve the waiting worker.
 *
 * One worker at a time, bounded pages, paced, with exponential backoff on
 * timeouts. A timeout is recorded as partial, never as exhaustion. The store
 * re-applies the scope filter on every write, so DMs are refused here too.
 */

const sleepDefault = ms => new Promise(resolve => setTimeout(resolve, ms));

export const HISTORY_SYNC_TYPE_ON_DEMAND = 6; // proto.HistorySync.HistorySyncType.ON_DEMAND
const STUB_REVOKE = 1; // proto.WebMessageInfo.StubType.REVOKE

function toSeconds(value) {
  const n = typeof value === 'object' && value !== null && typeof value.toNumber === 'function'
    ? value.toNumber() : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function timestampOf(message) { return toSeconds(message?.messageTimestamp ?? message?.timestamp); }

/** Group metadata (groups.upsert / groups.update) to an archive chat record. */
export function chatFromGroupMetadata(metadata = {}) {
  const chatId = metadata.id || metadata.jid;
  if (!chatId) return null;
  let kind;
  if (metadata.isCommunity) kind = 'community';
  else if (metadata.isCommunityAnnounce) kind = 'community_announce';
  return {
    chatId,
    name: metadata.subject ?? null,
    parentCommunityId: metadata.linkedParent || metadata.parentCommunityId || null,
    kind,
  };
}

/** A messages.update entry to an archive event, or null when it is not an edit or delete. */
export function eventFromUpdate({ key, update } = {}) {
  if (!update) return null;
  if (update.message === null || update.messageStubType === STUB_REVOKE) {
    return { key, kind: 'delete', timestamp: update.messageTimestamp, payload: { messageStubType: update.messageStubType ?? null } };
  }
  if (update.message?.editedMessage || update.message?.protocolMessage?.editedMessage) {
    return { key, kind: 'edit', timestamp: update.messageTimestamp, payload: update.message };
  }
  if (update.reaction || update.message?.reactionMessage) {
    return { key, kind: 'reaction', timestamp: update.messageTimestamp, payload: update.reaction || update.message.reactionMessage };
  }
  return null;
}

/**
 * A messages.reaction entry to an archive event. Baileys emits
 * [{ key: <target message key>, reaction: { text, senderTimestampMs, key: <reactor key> } }].
 */
export function eventFromReaction({ key, reaction } = {}) {
  if (!key || !reaction) return null;
  const ms = toSeconds(reaction.senderTimestampMs);
  return { key, kind: 'reaction', timestamp: ms ? Math.floor(ms / 1000) : 0, payload: reaction };
}

export function createHistorySync({
  store, getSock, isBlocked = () => false,
  maxPages = 20, pageSize = 50, paceMs = 2000, responseTimeoutMs = 60000,
  retries = 2, maxBackoffMs = 60000, sleep = sleepDefault, log = () => {},
}) {
  let running = false;
  let stopped = false;
  let pending = null; // { requestId, chatId, resolve, timer }

  function settlePending(batch) {
    if (!pending) return;
    const sameRequest = batch.peerDataRequestSessionId && batch.peerDataRequestSessionId === pending.requestId;
    // Fallback: rc13 does not document that the phone echoes our request id, so an
    // ON_DEMAND batch with no session id is matched to the single outstanding request.
    const untaggedOnDemand = !batch.peerDataRequestSessionId && batch.syncType === HISTORY_SYNC_TYPE_ON_DEMAND;
    if (!sameRequest && !untaggedOnDemand) return;
    const { resolve, timer, chatId } = pending;
    pending = null;
    clearTimeout(timer);
    resolve((batch.messages || []).filter(m => m?.key?.remoteJid === chatId));
  }

  function ingestHistory(batch = {}) {
    if (isBlocked()) return { written: 0, refused: { blocked: 1 } };
    for (const chat of batch.chats || []) {
      const chatId = chat.id || chat.jid;
      if (chatId) store.upsertChat({ chatId, name: chat.name ?? chat.subject ?? null,
        parentCommunityId: chat.parentCommunityId || chat.linkedParent || null });
    }
    const result = store.recordMessages((batch.messages || []).map(message => ({
      key: message.key, message: message.message, timestamp: message.messageTimestamp ?? message.timestamp,
    })));
    settlePending(batch);
    return result;
  }

  function ingestUpdates(updates) {
    if (isBlocked()) return;
    for (const update of updates || []) {
      const event = eventFromUpdate(update);
      if (event) store.recordEvent(event);
    }
  }

  function ingestReactions(reactions) {
    if (isBlocked()) return;
    for (const entry of reactions || []) {
      const event = eventFromReaction(entry);
      if (event) store.recordEvent(event);
    }
  }

  function ingestGroups(groups) {
    if (isBlocked()) return;
    for (const metadata of groups || []) {
      const chat = chatFromGroupMetadata(metadata);
      if (chat) store.upsertChat(chat);
    }
  }

  function awaitResponse(requestId, chatId) {
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        if (pending?.requestId === requestId) pending = null;
        resolve(null);
      }, responseTimeoutMs);
      timer.unref?.();
      pending = { requestId, chatId, resolve, timer };
    });
  }

  async function requestPage(sock, chatId, anchor) {
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (stopped || isBlocked()) return { stopped: true };
      const requestId = await sock.fetchMessageHistory(pageSize, anchor.key, anchor.timestamp * 1000);
      const messages = await awaitResponse(requestId, chatId);
      if (messages) return { messages };
      if (stopped || isBlocked()) return { stopped: true };
      if (attempt < retries) await sleep(Math.min(maxBackoffMs, paceMs * 2 ** (attempt + 1)));
    }
    return { timedOut: true };
  }

  async function backfill(chatId, { pages = maxPages } = {}) {
    if (running) return { started: false, reason: 'already_running' };
    if (isBlocked()) return { started: false, reason: 'latched' };
    if (!store.isInScope(chatId)) return { started: false, reason: 'out_of_scope' };
    const sock = getSock();
    if (typeof sock?.fetchMessageHistory !== 'function') {
      store.setCoverage(chatId, 'unsupported', 'fetchMessageHistory unavailable');
      return { started: false, reason: 'unsupported' };
    }
    let anchor = store.oldestMessage(chatId);
    if (!anchor) {
      // On-demand history pages backwards from a known message; with none archived yet
      // there is nothing to anchor on until initial sync or a live message arrives.
      store.setCoverage(chatId, 'partial', 'no archived message to anchor backfill');
      return { started: false, reason: 'no_anchor' };
    }
    const pageLimit = Math.min(maxPages, Math.max(1, Number(pages) || 1));
    running = true;
    stopped = false;
    store.setCoverage(chatId, 'syncing');
    try {
      for (let page = 0; page < pageLimit; page += 1) {
        if (page > 0) await sleep(paceMs);
        const result = await requestPage(sock, chatId, anchor);
        if (result.stopped) {
          store.setCoverage(chatId, 'partial', 'stopped by kill latch or operator');
          return { started: true, pages: page, stopped: true };
        }
        if (result.timedOut) {
          store.setCoverage(chatId, 'partial', 'history request timed out');
          return { started: true, pages: page + 1, timedOut: true };
        }
        const older = result.messages.filter(m => timestampOf(m) > 0 && timestampOf(m) <= anchor.timestamp
          && m.key?.id !== anchor.key.id);
        if (older.length === 0) {
          if (chatId.endsWith('@newsletter')) {
            // Empty channel history is evidence of a limit, not proof the channel is complete.
            store.markUnsupported(chatId, 'channel_history_empty');
            store.setCoverage(chatId, 'partial', 'channel history returned no older messages');
          } else {
            store.setCoverage(chatId, 'caught_up');
          }
          return { started: true, pages: page + 1, exhausted: true };
        }
        anchor = store.oldestMessage(chatId) || anchor;
      }
      store.setCoverage(chatId, 'partial', 'page limit reached; resume continues from the oldest archived message');
      return { started: true, pages: pageLimit, partial: true };
    } catch (err) {
      store.setCoverage(chatId, 'failed', 'history fetch failed');
      log(err);
      return { started: true, failed: true };
    } finally {
      if (pending) { clearTimeout(pending.timer); pending = null; }
      running = false;
    }
  }

  function stop() {
    stopped = true;
    if (pending) { const { resolve, timer } = pending; pending = null; clearTimeout(timer); resolve(null); }
  }

  return { ingestHistory, ingestUpdates, ingestReactions, ingestGroups, backfill, stop,
    isRunning: () => running };
}
