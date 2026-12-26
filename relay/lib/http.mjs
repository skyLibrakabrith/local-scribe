/**
 * 极简 HTTP 工具：静态文件服务、JSON 响应、路由匹配。零依赖。
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';

export const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

export function sendJson(res, status, body) {
  const buf = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': buf.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(buf);
}

export function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  const buf = Buffer.from(text, 'utf8');
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': buf.length,
    'cache-control': 'no-store',
  });
  res.end(buf);
}

export async function readJsonBody(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('body_too_large');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('invalid_json');
  }
}

/** 静态文件响应（带目录穿越防护） */
export function serveStatic(res, rootDir, relPath) {
  const safeRel = normalize(relPath).replace(/^([/\\])+/, '');
  const target = join(rootDir, safeRel);
  if (!target.startsWith(rootDir + sep) && target !== rootDir) {
    sendText(res, 403, 'forbidden');
    return true;
  }
  if (!existsSync(target)) return false;
  const st = statSync(target);
  if (st.isDirectory()) {
    const index = join(target, 'index.html');
    if (!existsSync(index)) return false;
    return streamFile(res, index);
  }
  return streamFile(res, target);
}

function streamFile(res, file) {
  const type = MIME[extname(file).toLowerCase()] ?? 'application/octet-stream';
  res.writeHead(200, {
    'content-type': type,
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
  });
  createReadStream(file).pipe(res);
  return true;
}

/** 从 URL 中解析 query */
export function queryParams(url) {
  const i = url.indexOf('?');
  if (i === -1) return new URLSearchParams();
  return new URLSearchParams(url.slice(i + 1));
}

/** 匹配形如 /api/rooms/:id/history 的路径，返回参数对象或 null */
export function matchPath(pattern, pathname) {
  const p = pattern.split('/').filter(Boolean);
  const s = pathname.split('/').filter(Boolean);
  if (p.length !== s.length) return null;
  const params = {};
  for (let i = 0; i < p.length; i += 1) {
    if (p[i].startsWith(':')) params[p[i].slice(1)] = decodeURIComponent(s[i]);
    else if (p[i] !== s[i]) return null;
  }
  return params;
}
