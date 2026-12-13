import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const envPath = path.join(import.meta.dirname, '.env');
if (fs.existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

const serverUrl = (process.env.SERVER_URL ?? '').trim().replace(/\/+$/, '');
const apiKey = (process.env.API_KEY ?? '').trim();
const agyBin = (process.env.AGY_BIN ?? '').trim() || 'agy';
const deviceName = (process.env.DEVICE_NAME ?? '').trim() || os.hostname();

if (!serverUrl || !apiKey) {
  console.error(`[${new Date().toISOString()}] ERROR: SERVER_URL and API_KEY must be set in agent/.env`);
  process.exit(1);
}

let rawUsage = '';
try {
  const isWinBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(agyBin);
  if (isWinBatch && /["&|<>^%\r\n]/.test(agyBin)) {
    throw new Error('AGY_BIN contains unsupported shell characters');
  }
  const [cmd, args] = isWinBatch
    ? [
        process.env.ComSpec || 'cmd.exe',
        ['/d', '/s', '/c', `""${agyBin}" -p /usage --output-format json --print-timeout 15s"`],
      ]
    : [agyBin, ['-p', '/usage', '--output-format', 'json', '--print-timeout', '15s']];
  rawUsage = execFileSync(cmd, args, {
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
    windowsVerbatimArguments: isWinBatch,
  }).trim();
  JSON.parse(rawUsage);
} catch (err) {
  console.error(`[${new Date().toISOString()}] ERROR running agy CLI:`, err.message);
  process.exit(1);
}

try {
  const res = await fetch(`${serverUrl}/api/ingest`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': apiKey,
      'X-Device-Name': encodeURIComponent(deviceName),
    },
    body: rawUsage,
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  if (!res.ok) {
    console.error(`[${new Date().toISOString()}] ERROR ${res.status}: ${text}`);
    process.exit(1);
  }
  const data = JSON.parse(text);
  console.log(
    `[${new Date().toISOString()}] OK (${data.status}) [${deviceName}]: ${data.accountName ?? data.pendingId ?? 'ingested'}`,
  );
} catch (err) {
  console.error(`[${new Date().toISOString()}] ERROR posting to server:`, err.message);
  process.exit(1);
}
