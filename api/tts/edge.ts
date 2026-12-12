import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  isRateLimitErrorMessage,
  MAX_REQUEST_BODY_BYTES,
  synthesizeEdgeWithRetry,
  validateEdgeSynthesisInput,
} from '../_lib/edgeTts';

type VercelRequest = IncomingMessage & {
  body?: unknown;
};

class PayloadTooLargeError extends Error {}
class InvalidJsonError extends Error {}

async function readJsonBody(req: VercelRequest): Promise<unknown> {
  if (req.body !== undefined) {
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body, 'utf8') > MAX_REQUEST_BODY_BYTES) {
        throw new PayloadTooLargeError('Request payload is too large.');
      }
      try {
        return JSON.parse(req.body);
      } catch {
        throw new InvalidJsonError('Request body must be valid JSON.');
      }
    }
    return req.body;
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_REQUEST_BODY_BYTES) {
      throw new PayloadTooLargeError('Request payload is too large.');
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new InvalidJsonError('Request body must be valid JSON.');
  }
}

function sendJson(res: ServerResponse, status: number, payload: Record<string, unknown>): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

export default async function handler(req: VercelRequest, res: ServerResponse): Promise<void> {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      sendJson(res, 413, { error: err.message });
      return;
    }
    sendJson(res, 400, { error: 'Request body must be valid JSON.' });
    return;
  }

  const validated = validateEdgeSynthesisInput(body);
  if (!validated.ok) {
    sendJson(res, validated.status, { error: validated.error });
    return;
  }

  const startMs = performance.now();
  try {
    const mp3Buffer = await synthesizeEdgeWithRetry({
      text: validated.text,
      voice: validated.voice,
      lang: validated.lang,
      rate: validated.rate,
    });

    const elapsedMs = Math.round(performance.now() - startMs);
    res.statusCode = 200;
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Length', String(mp3Buffer.byteLength));
    res.setHeader('X-Sample-Rate', '24000');
    res.setHeader('X-Generation-Ms', String(elapsedMs));
    res.setHeader('Cache-Control', 'no-store');
    res.end(mp3Buffer);
  } catch (err) {
    const rawMessage = err instanceof Error ? err.message : 'Speech synthesis failed.';
    console.error('[api/tts/edge] synthesis error:', rawMessage);
    const status = isRateLimitErrorMessage(rawMessage) ? 429 : 502;
    if (status === 429) {
      res.setHeader('Retry-After', '2');
    }
    sendJson(res, status, {
      error:
        status === 429
          ? 'Speech service is temporarily busy. Please wait a moment and try again.'
          : 'Unable to synthesize speech right now. Please try again shortly.',
    });
  }
}
