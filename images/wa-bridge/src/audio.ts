/*
 * Audio helpers shared by the backends.
 * - sniffAudio: GOWA only accepts a fixed list of audio types and checks the declared type, so the declared type
 *   (often "application/octet-stream", "audio/ogg; codecs=opus" or empty) is replaced by what the bytes really are.
 * - oggSeconds: GOWA / OpenWA do not report the length of a voice note; WhatsApp voice notes are Ogg Opus, whose
 *   length is in the granule position of the last page.
 */

export interface AudioKind {
  mime: string;
  ext: string;
}

/** What the bytes are, limited to types GOWA accepts. null when unknown or not allowed (e.g. WebM). */
export function sniffAudio(b: Buffer): AudioKind | null {
  if (b.length < 12) return null;
  const s4 = b.toString('latin1', 0, 4);
  if (s4 === 'OggS') return { mime: 'audio/ogg', ext: 'ogg' };
  if (s4 === 'fLaC') return { mime: 'audio/flac', ext: 'flac' };
  if (s4 === 'RIFF' && b.toString('latin1', 8, 12) === 'WAVE') return { mime: 'audio/wav', ext: 'wav' };
  if (s4 === '#!AM') return { mime: 'audio/amr', ext: 'amr' };
  if (b.toString('latin1', 4, 8) === 'ftyp') return { mime: 'audio/m4a', ext: 'm4a' };
  if (s4.startsWith('ID3')) return { mime: 'audio/mpeg', ext: 'mp3' };
  if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return { mime: 'audio/aac', ext: 'aac' }; // ADTS
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return { mime: 'audio/mpeg', ext: 'mp3' }; // MPEG frame sync
  return null;
}

/** Length of an Ogg Opus / Vorbis file in whole seconds (0 when it cannot be read). */
export function oggSeconds(b: Buffer): number {
  if (b.length < 64 || b.toString('latin1', 0, 4) !== 'OggS') return 0;
  const rate = b.includes('OpusHead') ? 48000 : 0;
  let r = rate;
  if (!r) {
    const i = b.indexOf('\x01vorbis', 0, 'latin1');
    if (i < 0 || i + 16 > b.length) return 0;
    r = b.readUInt32LE(i + 12);
  }
  if (!r) return 0;
  // Last page: search backwards for "OggS"; granule position is the 8 bytes at offset 6.
  const at = b.lastIndexOf('OggS', b.length - 4, 'latin1');
  if (at < 0 || at + 14 > b.length) return 0;
  const granule = Number(b.readBigUInt64LE(at + 6));
  if (!Number.isFinite(granule) || granule <= 0) return 0;
  let pre = 0;
  const h = b.indexOf('OpusHead', 0, 'latin1');
  if (h >= 0 && h + 12 <= b.length) pre = b.readUInt16LE(h + 10);
  return Math.max(1, Math.round((granule - pre) / r));
}
