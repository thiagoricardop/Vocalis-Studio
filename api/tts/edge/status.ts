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

export default function handler(req: IncomingMessage, res: ServerResponse): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.statusCode = 405;
    res.setHeader('Allow', 'GET, HEAD');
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
