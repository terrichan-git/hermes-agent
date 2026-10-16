#!/usr/bin/env node
import path from 'node:path';
import { createKillLatch } from './kill_latch.js';

const command = process.argv[2];
const filePath = process.env.BRIDGE_KILL_LATCH_PATH || path.resolve('kill.latch');
const latch = createKillLatch(filePath, { enabled: true });
if (command === 'set') latch.latch('local-cli');
else if (command === 'clear') latch.unlatch();
else { console.error('usage: node kill-latch.mjs set|clear'); process.exitCode = 2; }
