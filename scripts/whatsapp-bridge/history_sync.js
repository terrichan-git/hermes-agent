const sleepDefault = ms => new Promise(resolve => setTimeout(resolve, ms));

function timestamp(message) { return message?.messageTimestamp ?? message?.timestamp; }

export function eventFromUpdate({ key, update }) {
  if (update?.messageStubType != null || update?.message === null) {
    return { key, kind: 'delete', timestamp: update?.messageTimestamp, payload: update };
  }
  if (update?.message?.protocolMessage?.editedMessage || update?.message?.editedMessage) {
    return { key, kind: 'edit', timestamp: update?.messageTimestamp, payload: update.message };
  }
  if (update?.reaction || update?.message?.reactionMessage) {
    return { key, kind: 'reaction', timestamp: update?.messageTimestamp, payload: update.reaction || update.message };
  }
  return null;
}

export function createHistorySync({ store, getSock, isBlocked = () => false, maxPages = 20,
  paceMs = 250, sleep = sleepDefault, log = () => {} }) {
  let running = false;
  let stopped = false;

  function ingestHistory(batch = {}) {
    if (stopped || isBlocked()) return { written: 0, refused: { blocked: 1 } };
    for (const chat of batch.chats || []) {
      const chatId = chat.id || chat.jid;
      if (chatId) store.upsertChat({ chatId, name: chat.name || chat.subject,
        parentCommunityId: chat.parentCommunityId || chat.linkedParent || null });
    }
    return store.recordMessages((batch.messages || []).map(message => ({
      key: message.key, message: message.message, timestamp: timestamp(message),
    })));
  }

  function ingestUpdates(updates) {
    for (const update of updates || []) {
      const event = eventFromUpdate(update);
      if (event) store.recordEvent(event);
    }
  }

  async function backfill(chatId, { pages = maxPages } = {}) {
    if (running) return { started: false, reason: 'already_running' };
    if (isBlocked()) return { started: false, reason: 'latched' };
    const sock = getSock();
    if (!sock?.fetchMessageHistory) {
      store.setCoverage(chatId, 'unsupported', 'fetchMessageHistory unavailable');
      return { started: false, reason: 'unsupported' };
    }
    running = true;
    stopped = false;
    store.setCoverage(chatId, 'syncing');
    let oldest = null;
    try {
      for (let page = 0; page < Math.min(maxPages, Math.max(1, pages)); page += 1) {
        if (stopped || isBlocked()) {
          store.setCoverage(chatId, 'partial', 'stopped by kill latch');
          return { started: true, pages: page, stopped: true };
        }
        const result = await sock.fetchMessageHistory(chatId, 50, oldest);
        const messages = result?.messages || result || [];
        if (!Array.isArray(messages) || messages.length === 0) {
          const channel = chatId.endsWith('@newsletter');
          store.markUnsupported(chatId, channel ? 'channel_history_empty' : 'history_exhausted');
          store.setCoverage(chatId, channel ? 'partial' : 'caught_up');
          return { started: true, pages: page + 1, empty: true };
        }
        ingestHistory({ messages });
        oldest = messages.reduce((min, item) => {
          const ts = Number(timestamp(item)) || 0;
          return !min || ts < Number(timestamp(min)) ? item : min;
        }, null)?.key;
        if (page + 1 < pages) await sleep(paceMs * (page + 1));
      }
      store.setCoverage(chatId, 'partial', 'page limit reached');
      return { started: true, pages: Math.min(maxPages, pages), partial: true };
    } catch (err) {
      store.setCoverage(chatId, 'failed', err?.message || 'history fetch failed');
      log(err);
      return { started: true, failed: true };
    } finally { running = false; }
  }

  return { ingestHistory, ingestUpdates, backfill, stop() { stopped = true; }, isRunning: () => running };
}
