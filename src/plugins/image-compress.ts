import http from 'node:http';

const DEFAULT_MAX_BASE64_BYTES = 220000;
const DEFAULT_MAX_EDGE = 1440;

export interface CompressPluginImageOptions {
  bridgeUrl?: string | null;
  bridgeToken?: string | null;
  maxBase64Bytes?: number;
  maxEdge?: number;
}

export type CompressedImageBlock =
  | { type: 'image'; data: string; mimeType: string; _note?: string }
  | { type: 'text'; text: string; _note?: undefined };

function postBridgeJson(urlStr: string, token: string, body: unknown, timeoutMs = 10000): Promise<any> {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const raw = JSON.stringify(body);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(raw),
          Authorization: 'Bearer ' + token,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (res.statusCode && res.statusCode >= 400) reject(Error(parsed?.error || `BRIDGE_${res.statusCode}`));
            else if (parsed?.error) reject(Error(parsed.error));
            else resolve(parsed?.result ?? parsed);
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(Error('BRIDGE_TIMEOUT')));
    req.end(raw);
  });
}

// Normalizes an MCP image content block so screenshots returned by Computer Use
// or browser plugins stay safely within Telra's RPC frame limits.
export async function compressPluginImage(
  item: { data?: unknown; mimeType?: unknown } | null | undefined,
  {
    bridgeUrl = null,
    bridgeToken = null,
    maxBase64Bytes = DEFAULT_MAX_BASE64_BYTES,
    maxEdge = DEFAULT_MAX_EDGE,
  }: CompressPluginImageOptions = {},
): Promise<CompressedImageBlock | null> {
  const data = typeof item?.data === 'string' ? item.data.trim() : '';
  const mimeType = typeof item?.mimeType === 'string' && item.mimeType ? item.mimeType : 'image/png';
  if (!data) return null;
  if (data.length <= maxBase64Bytes) {
    return { type: 'image', data, mimeType };
  }
  if (bridgeUrl && bridgeToken && data.length <= 10 * 1024 * 1024) {
    try {
      const res = await postBridgeJson(bridgeUrl, bridgeToken, {
        action: 'compressImage',
        params: { data, mimeType, maxBase64Bytes, maxEdge },
      });
      if (typeof res?.data === 'string' && res.data.length > 0 && res.data.length <= maxBase64Bytes) {
        return {
          type: 'image',
          data: res.data,
          mimeType: res.mimeType || 'image/jpeg',
          _note:
            res.origWidth && res.width && (res.origWidth !== res.width || res.origHeight !== res.height)
              ? `Image compressed from ${res.origWidth}x${res.origHeight} to ${res.width}x${res.height} JPEG`
              : undefined,
        };
      }
    } catch {
      // Fall through to graceful degradation below.
    }
  }
  const kb = Math.round((data.length * 3) / 4 / 1024);
  return {
    type: 'text',
    text: `[Image omitted: ~${kb} KB exceeds the ${Math.round((maxBase64Bytes * 3) / 4 / 1024)} KB remote transport limit. Ask the plugin for a smaller/JPEG screenshot or enable the desktop app bridge for automatic image compression.]`,
  };
}
