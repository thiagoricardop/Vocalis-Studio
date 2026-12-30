import type { IncomingMessage, ServerResponse } from 'node:http';

const EDGE_VOICES = [
  'en-US-AndrewMultilingualNeural',
  'en-US-AvaMultilingualNeural',
  'en-US-EmmaMultilingualNeural',
  'en-US-BrianMultilingualNeural',
  'en-US-AriaNeural',
  'en-US-GuyNeural',
  'en-US-JennyNeural',
  'en-GB-SoniaNeural',
  'en-GB-RyanNeural',
  'pt-BR-FranciscaNeural',
  'pt-BR-AntonioNeural',
  'pt-BR-ThalitaMultilingualNeural',
  'es-ES-ElviraNeural',
  'es-MX-DaliaNeural',
  'fr-FR-DeniseNeural',
  'de-DE-KatjaNeural',
] as const;

export const EDGE_STATUS_PAYLOAD = {
  available: true,
  engine: 'edge-read-aloud',
  format: 'audio-24khz-96kbitrate-mono-mp3',
  voices: [...EDGE_VOICES],
  sampleRate: 24000,
} as const;

function resolveAllowedCorsOrigin(originHeader: string | string[] | undefined): string | null {
  const rawOrigin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
  if (!rawOrigin) return null;
  const envRaw = process.env.ALLOWED_ORIGINS ?? '';
  if (!envRaw.trim()) return null;
  try {
    const parsed = new URL(rawOrigin.trim());
    const target = parsed.origin.toLowerCase();
    for (const entry of envRaw.split(',')) {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      try {
        if (new URL(trimmed).origin.toLowerCase() === target) {
          return parsed.origin;
        }
      } catch {
        continue;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export default function handler(req: IncomingMessage, res: ServerResponse): void {
  const corsOrigin = resolveAllowedCorsOrigin(req.headers?.origin);
  if (corsOrigin) {
    res.setHeader('Access-Control-Allow-Origin', corsOrigin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  }

  if (req.method === 'OPTIONS') {
    res.statusCode = corsOrigin ? 204 : 403;
    res.end();
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.statusCode = 405;
    res.setHeader('Allow', 'GET, HEAD, OPTIONS');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: 'Method not allowed.' }));
    return;
  }

  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=300');
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(JSON.stringify(EDGE_STATUS_PAYLOAD));
}
