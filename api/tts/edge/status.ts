import type { IncomingMessage, ServerResponse } from 'node:http';
import { EDGE_STATUS_PAYLOAD } from '../../_lib/edgeTts';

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
