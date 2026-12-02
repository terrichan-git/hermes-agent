/**
 * Bridge HTTP surface: Host check, routes and the auth guards on each route.
 *
 * Extracted from bridge.js so the route table can be exercised without starting a
 * WhatsApp socket. Everything that depends on live bridge state comes in through
 * `deps`; behaviour with auth off matches the pre-extraction handlers.
 *
 * Endpoints (matches gateway/platforms/whatsapp.py expectations):
 *   GET  /messages       - Long-poll for new incoming messages
 *   POST /send           - Send a message { chatId, message, replyTo?, mentions? }
 *   POST /edit           - Edit a sent message { chatId, messageId, message }
 *   POST /send-media     - Send media natively { chatId, filePath, mediaType?, caption?, fileName?, mentions? }
 *   POST /send-location  - Send location pin { chatId, latitude, longitude, name?, address? }
 *   POST /typing         - Send typing indicator { chatId }
 *   GET  /chat/:id       - Get chat info
 *   GET  /health         - Health check
 */

import express from 'express';
import path from 'path';
import { existsSync, readFileSync, unlinkSync } from 'fs';
import { randomBytes } from 'crypto';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import {
  addMentions,
  buildLocationPayload,
  buildPollPayload,
  buildTextSendPayload,
  inboundReadReceiptKeys,
  inferMediaType,
  mediaPayloadForFile,
} from './bridge_helpers.js';

/**
 * @param {object} deps
 * @param {() => object|null} deps.getSock
 * @param {() => string} deps.getConnectionState
 * @param {Array} deps.messageQueue
 * @param {object} deps.messageStore
 * @param {Function} deps.sendWithTimeout
 * @param {Function} deps.trackSentMessageId
 * @param {Function} deps.rememberSentMessage
 * @param {Function} deps.formatOutgoingMessage
 * @param {Function} deps.splitLongMessage
 * @param {Function} deps.sleep
 * @param {number} deps.chunkDelayMs
 * @param {boolean} deps.sendReadReceipts
 * @param {string} deps.scriptHash
 * @param {{guard: Function, writeGuards: Function[]}} deps.auth
 */
export function createBridgeApp(deps) {
  const {
    getSock,
    getConnectionState,
    messageQueue,
    messageStore,
    sendWithTimeout,
    trackSentMessageId,
    rememberSentMessage,
    formatOutgoingMessage,
    splitLongMessage,
    sleep,
    chunkDelayMs,
    sendReadReceipts,
    scriptHash,
    auth,
    archive = null,
    v1Enabled = false,
    historySync = null,
    killLatch = null,
  } = deps;

  const latchGuard = (req, res, next) => killLatch?.isLatched()
    ? res.status(503).json({ error: 'kill_latched' }) : next();
  // With the latch feature off the write routes keep exactly the phase-1 guard chain.
  const writeGuards = killLatch?.enabled ? [...auth.writeGuards, latchGuard] : auth.writeGuards;

  const app = express();
  app.use(express.json());

  // Host-header validation — defends against DNS rebinding.
  // The bridge binds loopback-only (127.0.0.1) but a victim browser on
  // the same machine could be tricked into fetching from an attacker
  // hostname that TTL-flips to 127.0.0.1. Reject any request whose Host
  // header doesn't resolve to a loopback alias.
  // See GHSA-ppp5-vxwm-4cf7.
  const _ACCEPTED_HOST_VALUES = new Set([
    'localhost',
    '127.0.0.1',
    '[::1]',
    '::1',
  ]);

  app.use((req, res, next) => {
    const raw = (req.headers.host || '').trim();
    if (!raw) {
      return res.status(400).json({ error: 'Missing Host header' });
    }
    // Strip port suffix: "localhost:3000" → "localhost"
    const hostOnly = (raw.includes(':')
      ? raw.substring(0, raw.lastIndexOf(':'))
      : raw
    ).replace(/^\[|\]$/g, '').toLowerCase();
    if (!_ACCEPTED_HOST_VALUES.has(hostOnly)) {
      return res.status(400).json({
        error: 'Invalid Host header. Bridge accepts loopback hosts only.',
      });
    }
    next();
  });

  // Poll for new messages (long-poll style)
  app.get('/messages', auth.guard('read'), (req, res) => {
    const msgs = messageQueue.splice(0, messageQueue.length);
    res.json(msgs);
  });

  // Send a message
  app.post('/send', writeGuards, async (req, res) => {
    const sock = getSock();
    if (!sock || getConnectionState() !== 'connected') {
      return res.status(503).json({ error: 'Not connected to WhatsApp' });
    }

    const { chatId, message, replyTo, mentions } = req.body;
    if (!chatId || !message) {
      return res.status(400).json({ error: 'chatId and message are required' });
    }

    try {
      const chunks = splitLongMessage(formatOutgoingMessage(message));
      const messageIds = [];
      for (let i = 0; i < chunks.length; i += 1) {
        const { content: payload, options } = buildTextSendPayload(chunks[i], {
          chatId,
          replyTo: i === 0 ? replyTo : undefined,
          mentions: i === 0 ? mentions : undefined,
          messageStore,
        });
        const sent = await sendWithTimeout(chatId, payload, options);
        trackSentMessageId(sent);
        messageStore.remember(sent);
        if (sent?.key?.id) messageIds.push(sent.key.id);
        if (chunks.length > 1 && i < chunks.length - 1) {
          await sleep(chunkDelayMs);
        }
      }

      res.json({
        success: true,
        messageId: messageIds[messageIds.length - 1],
        messageIds,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Edit a previously sent message
  app.post('/edit', writeGuards, async (req, res) => {
    const sock = getSock();
    if (!sock || getConnectionState() !== 'connected') {
      return res.status(503).json({ error: 'Not connected to WhatsApp' });
    }

    const { chatId, messageId, message } = req.body;
    if (!chatId || !messageId || !message) {
      return res.status(400).json({ error: 'chatId, messageId, and message are required' });
    }

    try {
      const key = { id: messageId, fromMe: true, remoteJid: chatId };
      const chunks = splitLongMessage(formatOutgoingMessage(message));
      const messageIds = [];

      await sendWithTimeout(chatId, { text: chunks[0], edit: key });
      if (chunks.length > 1) {
        for (let i = 1; i < chunks.length; i += 1) {
          const sent = await sendWithTimeout(chatId, { text: chunks[i] });
          trackSentMessageId(sent);
          if (sent?.key?.id) messageIds.push(sent.key.id);
          if (i < chunks.length - 1) {
            await sleep(chunkDelayMs);
          }
        }
      }

      res.json({ success: true, messageIds });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Send media (image, video, document) natively
  app.post('/send-media', writeGuards, async (req, res) => {
    const sock = getSock();
    if (!sock || getConnectionState() !== 'connected') {
      return res.status(503).json({ error: 'Not connected to WhatsApp' });
    }

    const { chatId, filePath, mediaType, caption, fileName, mentions } = req.body;
    if (!chatId || !filePath) {
      return res.status(400).json({ error: 'chatId and filePath are required' });
    }

    try {
      if (!existsSync(filePath)) {
        return res.status(404).json({ error: `File not found: ${filePath}` });
      }

      const buffer = readFileSync(filePath);
      const ext = filePath.toLowerCase().split('.').pop();
      const type = mediaType || inferMediaType(ext);
      let msgPayload;

      switch (type) {
        case 'image':
          if (ext === 'gif') {
            // WhatsApp's native animated-GIF UX is an MP4 video payload with
            // gifPlayback=true. Convert when ffmpeg is available; otherwise fall
            // back to a truthful image/gif send instead of mislabeling GIF bytes
            // as video/mp4.
            let tmpGifMp4 = null;
            try {
              tmpGifMp4 = path.join(tmpdir(), `hermes_gif_${randomBytes(6).toString('hex')}.mp4`);
              execFileSync(
                'ffmpeg',
                ['-y', '-i', filePath, '-movflags', 'faststart', '-pix_fmt', 'yuv420p', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', tmpGifMp4],
                { timeout: 30000, stdio: 'pipe' }
              );
              msgPayload = {
                video: readFileSync(tmpGifMp4),
                caption: caption || undefined,
                mimetype: 'video/mp4',
                gifPlayback: true,
              };
            } catch (gifErr) {
              console.warn('[bridge] gif conversion failed, sending as image/gif:', gifErr.message);
              msgPayload = mediaPayloadForFile({ buffer, filePath, mediaType: type, caption, fileName });
            } finally {
              try { if (tmpGifMp4 && existsSync(tmpGifMp4)) unlinkSync(tmpGifMp4); } catch (_) {}
            }
          } else {
            msgPayload = mediaPayloadForFile({ buffer, filePath, mediaType: type, caption, fileName });
          }
          break;
        case 'video':
          msgPayload = mediaPayloadForFile({ buffer, filePath, mediaType: type, caption, fileName });
          break;
        case 'audio': {
          // WhatsApp only renders a native voice bubble (ptt) when the file is ogg/opus.
          // If the caller passes mp3, wav, m4a etc. (e.g. from Edge TTS / NeuTTS),
          // silently convert to ogg/opus via ffmpeg so ptt is always honoured.
          let audioBuffer = buffer;
          let audioExt = ext;
          const needsConversion = !['ogg', 'opus'].includes(ext);
          let tmpPath = null;
          if (needsConversion) {
            tmpPath = path.join(tmpdir(), `hermes_voice_${randomBytes(6).toString('hex')}.ogg`);
            try {
              execFileSync(
                'ffmpeg',
                ['-y', '-i', filePath, '-ar', '48000', '-ac', '1', '-c:a', 'libopus', tmpPath],
                { timeout: 30000, stdio: 'pipe' }
              );
              audioBuffer = readFileSync(tmpPath);
              audioExt = 'ogg';
            } catch (convErr) {
              // ffmpeg not available or conversion failed — fall back to original format
              console.warn('[bridge] ffmpeg conversion failed, sending as file attachment:', convErr.message);
            } finally {
              try { if (tmpPath && existsSync(tmpPath)) unlinkSync(tmpPath); } catch (_) {}
            }
          }
          const audioMime = (audioExt === 'ogg' || audioExt === 'opus') ? 'audio/ogg; codecs=opus' : 'audio/mpeg';
          msgPayload = { audio: audioBuffer, mimetype: audioMime, ptt: audioExt === 'ogg' || audioExt === 'opus' };
          break;
        }
        case 'document':
        default:
          msgPayload = mediaPayloadForFile({ buffer, filePath, mediaType: 'document', caption, fileName });
          break;
      }

      msgPayload = addMentions(msgPayload, mentions);

      const sent = await sendWithTimeout(chatId, msgPayload);
      trackSentMessageId(sent);
      messageStore.remember(sent);
      res.json({ success: true, messageId: sent?.key?.id });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Send poll primitive. Approval UX is intentionally not wired here; gateway
  // approvals need text fallback and explicit confirmation semantics above this
  // low-level transport helper.
  app.post('/send-poll', writeGuards, async (req, res) => {
    const sock = getSock();
    if (!sock || getConnectionState() !== 'connected') {
      return res.status(503).json({ error: 'Not connected to WhatsApp' });
    }

    const { chatId, question, options, selectableCount } = req.body;
    if (!chatId || !question || !Array.isArray(options)) {
      return res.status(400).json({ error: 'chatId, question, and options are required' });
    }

    try {
      const payload = buildPollPayload({ question, options, selectableCount });
      const sent = await sendWithTimeout(chatId, payload);
      trackSentMessageId(sent);
      rememberSentMessage(sent, payload);
      res.json({ success: true, messageId: sent?.key?.id });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Send native WhatsApp location pin
  app.post('/send-location', writeGuards, async (req, res) => {
    const sock = getSock();
    if (!sock || getConnectionState() !== 'connected') {
      return res.status(503).json({ error: 'Not connected to WhatsApp' });
    }

    const { chatId, latitude, longitude, name, address } = req.body;
    if (!chatId || latitude === undefined || longitude === undefined) {
      return res.status(400).json({ error: 'chatId, latitude, and longitude are required' });
    }

    try {
      const payload = buildLocationPayload({ latitude, longitude, name, address });
      const sent = await sendWithTimeout(chatId, payload);
      trackSentMessageId(sent);
      messageStore.remember(sent);
      res.json({ success: true, messageId: sent?.key?.id });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Typing indicator
  app.post('/typing', writeGuards, async (req, res) => {
    const sock = getSock();
    if (!sock || getConnectionState() !== 'connected') {
      return res.status(503).json({ error: 'Not connected' });
    }

    const { chatId } = req.body;
    if (!chatId) return res.status(400).json({ error: 'chatId required' });

    try {
      await sock.sendPresenceUpdate('composing', chatId);
      res.json({ success: true });
    } catch (err) {
      res.json({ success: false });
    }
  });

  // Mark an inbound message as read only after the Python adapter has accepted
  // it through the authoritative DM/group/mention intake policy.
  app.post('/read', writeGuards, async (req, res) => {
    const sock = getSock();
    if (!sock || getConnectionState() !== 'connected') {
      return res.status(503).json({ error: 'Not connected' });
    }

    const receiptKeys = inboundReadReceiptKeys({
      key: req.body?.key,
      enabled: sendReadReceipts,
    });
    if (receiptKeys.length === 0) {
      return res.json({ success: true, marked: false });
    }

    try {
      await sock.readMessages(receiptKeys);
      return res.json({ success: true, marked: true });
    } catch (err) {
      console.warn('[bridge] failed to send read receipt:', err.message);
      return res.status(500).json({ error: 'Failed to send read receipt' });
    }
  });

  // Chat info
  app.get('/chat/:id', auth.guard('read'), async (req, res) => {
    const sock = getSock();
    const chatId = req.params.id;
    const isGroup = chatId.endsWith('@g.us');

    if (isGroup && sock) {
      try {
        const metadata = await sock.groupMetadata(chatId);
        return res.json({
          name: metadata.subject,
          isGroup: true,
          participants: metadata.participants.map(p => p.id),
        });
      } catch {
        // Fall through to default
      }
    }

    res.json({
      name: chatId.replace(/@.*/, ''),
      isGroup,
      participants: [],
    });
  });

  // Health check
  app.get('/health', auth.guard('read'), (req, res) => {
    res.json({
      status: getConnectionState(),
      queueLength: messageQueue.length,
      uptime: process.uptime(),
      scriptHash,
      sendReadReceipts,
      capabilities: { outboundMentions: true },
    });
  });

  // Defence in depth: bridge.js refuses to start with /v1 on and auth off, and the
  // app refuses to serve /v1 that way too. With /v1 off, no /v1 route exists (404).
  if (v1Enabled && !auth.enabled) {
    app.use('/v1', (req, res) => res.status(403).json({ error: 'v1_requires_auth' }));
  } else if (v1Enabled) {
    // Read-only history routes. None of them calls the socket: no read receipts,
    // presence, reactions or view counts are sent from /v1.
    const needArchive = (req, res, next) => archive ? next() : res.status(409).json({ error: 'archive_disabled' });
    app.get('/v1/chats', auth.guard('read'), needArchive, (req, res) => {
      const type = req.query.type;
      if (type && !['group', 'channel', 'community', 'direct'].includes(type)) {
        return res.status(400).json({ error: 'invalid_chat_type' });
      }
      return res.json({ chats: archive?.listChats({ type }) || [] });
    });
    app.get('/v1/messages', auth.guard('read'), needArchive, (req, res) => {
      if (!req.query.chat_id) return res.status(400).json({ error: 'chat_id_required' });
      const page = archive?.listMessages(req.query.chat_id, req.query);
      if (page === null) return res.status(403).json({ error: 'out_of_scope' });
      if (page?.error) return res.status(400).json(page);
      return res.json(page || { messages: [], nextCursor: null });
    });
    app.get('/v1/search', auth.guard('read'), needArchive, (req, res) => {
      if (!req.query.q) return res.status(400).json({ error: 'q_required' });
      const page = archive?.searchMessages(req.query.q, { chatId: req.query.chat_id,
        cursor: req.query.cursor, limit: req.query.limit });
      if (page === null) return res.status(403).json({ error: 'out_of_scope' });
      if (page?.error) return res.status(400).json(page);
      return res.json(page || { messages: [], nextCursor: null });
    });
    app.get('/v1/sync/status', auth.guard('read'), (req, res) => res.json({
      connectionState: getConnectionState(), latched: !!killLatch?.isLatched(),
      running: !!historySync?.isRunning(), chats: archive?.syncStatus() || [],
    }));
    app.post('/v1/sync/backfill', auth.guard('operator'), latchGuard, needArchive, async (req, res) => {
      if (!req.body?.chat_id) return res.status(400).json({ error: 'chat_id_required' });
      if (!archive?.isInScope(req.body.chat_id)) return res.status(403).json({ error: 'out_of_scope' });
      if (!historySync) return res.status(409).json({ error: 'history_sync_disabled' });
      // Preflight in backfill() is synchronous, so once it is running the worker has
      // started; answer 202 at once instead of holding the request for the whole walk.
      const work = historySync.backfill(req.body.chat_id, { pages: req.body.pages });
      if (historySync.isRunning()) {
        work.catch(() => {});
        return res.status(202).json({ started: true, chatId: req.body.chat_id });
      }
      const result = await work;
      if (result.reason === 'latched') return res.status(503).json({ error: 'kill_latched' });
      return res.status(result.started ? 202 : 409).json(result);
    });
    app.post('/v1/operator/kill', auth.guard('operator'), (req, res) => {
      if (!killLatch?.enabled) return res.status(404).json({ error: 'kill_latch_disabled' });
      killLatch.latch(req.body?.reason || 'operator-api');
      historySync?.stop();
      const socket = getSock();
      try { socket?.end?.(new Error('operator kill latch')); } catch {}
      return res.json(killLatch.status());
    });
    app.post('/v1/operator/unlatch', auth.guard('operator'), (req, res) => {
      if (!killLatch?.enabled) return res.status(404).json({ error: 'kill_latch_disabled' });
      killLatch.unlatch();
      return res.json({ latched: false });
    });
  }

  return app;
}
