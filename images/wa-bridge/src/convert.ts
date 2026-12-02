/*
 * Backend-neutral helpers: Evolution jids and the media argument of send routes.
 * Evolution jids: chats "905301234567@s.whatsapp.net", groups "…@g.us", LID "…@lid".
 */

/** Phone, "+90 530…", "…@s.whatsapp.net", "…@c.us", "…@g.us", "…@lid", "…:12@s.whatsapp.net" → Evolution jid. */
export function toEvoJid(input: string): string {
  const s = String(input || '').trim();
  if (!s) return '';
  if (s.includes('@')) return s.replace(/@c\.us$/, '@s.whatsapp.net').replace(/:\d+@/, '@');
  const d = s.replace(/\D/g, '');
  return d ? `${d}@s.whatsapp.net` : '';
}

/** User part of a jid ("905301234567"). */
export function jidUser(jid: string): string {
  return String(jid || '').split('@')[0].split(':')[0];
}

/** True when two jids name the same account (device suffix and @c.us / @s.whatsapp.net ignored). */
export function sameUser(a: string, b: string): boolean {
  return !!a && !!b && jidUser(a) === jidUser(b);
}

/** Classifies a media argument. Local file paths are refused. */
export function mediaKind(media: string): 'url' | 'dataurl' | 'base64' | 'invalid' {
  const s = String(media || '').trim();
  if (/^https?:\/\//i.test(s)) return 'url';
  if (/^data:[\w.+-]+\/[\w.+-]+(;[\w=.-]+)*;base64,/i.test(s)) return 'dataurl';
  if (s.length > 16 && /^[A-Za-z0-9+/=\s]+$/.test(s.slice(0, 4096))) return 'base64';
  return 'invalid';
}

/** Data URL → { mime, base64 }. */
export function splitDataUrl(dataUrl: string): { mime: string; base64: string } {
  const i = dataUrl.indexOf(',');
  return { mime: dataUrl.slice(5, i).split(';')[0] || 'application/octet-stream', base64: dataUrl.slice(i + 1) };
}

const MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  mp4: 'video/mp4',
  '3gp': 'video/3gpp',
  mov: 'video/quicktime',
  ogg: 'audio/ogg; codecs=opus',
  oga: 'audio/ogg; codecs=opus',
  opus: 'audio/ogg; codecs=opus',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  csv: 'text/csv',
  zip: 'application/zip',
};

/** Mime type from a file name or path ("" when unknown). */
export function mimeOf(name: string): string {
  const ext = /\.([A-Za-z0-9]+)$/.exec(String(name || '').split('?')[0])?.[1]?.toLowerCase() || '';
  return MIME[ext] || '';
}

/** File extension for a mime type ("bin" when unknown). */
export function extOf(mime: string): string {
  const m = String(mime || '').split(';')[0].trim().toLowerCase();
  for (const [ext, v] of Object.entries(MIME)) if (v.split(';')[0] === m) return ext === 'jpeg' ? 'jpg' : ext;
  return 'bin';
}

/** RFC 3339 / unix seconds / unix ms → unix seconds (now when missing). */
export function unixSeconds(t: unknown): number {
  if (typeof t === 'number' && t > 0) return t > 1e12 ? Math.floor(t / 1000) : Math.floor(t);
  const n = Number(t);
  if (Number.isFinite(n) && n > 0) return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
  const p = Date.parse(String(t || ''));
  return Number.isFinite(p) ? Math.floor(p / 1000) : Math.floor(Date.now() / 1000);
}
