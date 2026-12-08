import { isOggOpus } from "@/lib/ogg-opus";

// ─── What the inbox may SEND as a file ──────────────────────
// Voice notes, photos, PDFs and audio files, recognised by their first bytes
// (never by the name or the type the browser claims), so nothing else can be
// pushed to a customer through the inbox.

/**
 * A Netlify function receives at most ~6 MB, and a file arrives base64-encoded
 * (a third bigger). 3.5 MB leaves room. A minute of voice note is ~0.25 MB.
 */
export const MAX_UPLOAD_BYTES = 3.5 * 1024 * 1024;

export interface Outgoing {
  mime: string;
  waType: "audio" | "image" | "document";
  /** a real WhatsApp voice note (mic icon): Ogg/Opus, mono, recorded here */
  voice: boolean;
  ext: string;
}

const at = (b: Uint8Array, sig: number[], from = 0) => b.length >= from + sig.length && sig.every((x, i) => b[from + i] === x);

/** WhatsApp shows the voice-note play button only for files up to 512 KB. */
export const VOICE_NOTE_MAX_BYTES = 512 * 1024;

/**
 * `size` is the whole file's size: the page only reads the first bytes, so it
 * passes the size separately (the server passes all the bytes).
 */
export function sniffOutgoing(b: Uint8Array, kind: "voice" | "file", size = b.length): Outgoing | null {
  if (isOggOpus(b)) {
    // Meta takes Ogg/Opus with ONE channel only (two channels are refused).
    if (b[27 + b[26] + 9] !== 1) return null;
    return { mime: "audio/ogg", waType: "audio", voice: kind === "voice" && size <= VOICE_NOTE_MAX_BYTES, ext: "ogg" };
  }
  // MP4 audio ("ftyp" box): an iPhone's recording, or an .m4a file.
  if (at(b, [0x66, 0x74, 0x79, 0x70], 4)) {
    const brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
    if (kind === "voice" || /^M4[AB] $/.test(brand)) return { mime: "audio/mp4", waType: "audio", voice: false, ext: "m4a" };
    return null; // a video: not sent from the inbox
  }
  if (kind === "voice") return null;
  if (at(b, [0x25, 0x50, 0x44, 0x46, 0x2d])) return { mime: "application/pdf", waType: "document", voice: false, ext: "pdf" }; // %PDF-
  if (at(b, [0xff, 0xd8, 0xff])) return { mime: "image/jpeg", waType: "image", voice: false, ext: "jpg" };
  if (at(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { mime: "image/png", waType: "image", voice: false, ext: "png" };
  if (at(b, [0x49, 0x44, 0x33])) return { mime: "audio/mpeg", waType: "audio", voice: false, ext: "mp3" }; // ID3 tag
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) {
    // A bare frame: MP3 (layer bits set) or AAC/ADTS (layer bits 00).
    return (b[1] & 0x06) !== 0
      ? { mime: "audio/mpeg", waType: "audio", voice: false, ext: "mp3" }
      : { mime: "audio/aac", waType: "audio", voice: false, ext: "aac" };
  }
  return null;
}

/** The name the customer sees on a PDF: no path, no odd characters, the right ending. */
export function cleanFilename(raw: string, ext: string): string {
  const base = Array.from(String(raw || "").split(/[\\/]/).pop() ?? "")
    .filter((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127 && !'<>:"|?*'.includes(c))
    .join("")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
  if (!base || base.startsWith(".")) return `curio.${ext}`;
  if (new RegExp(`\\.${ext}$`, "i").test(base) || (ext === "jpg" && /\.jpeg$/i.test(base))) return base;
  return `${base.replace(/\.[^.\s]{1,5}$/, "")}.${ext}`;
}

/** How the thread list shows it. */
export function mediaPreview(o: Outgoing, filename: string, caption: string): string {
  if (o.waType === "audio") return o.voice ? "[Voice note]" : "[Audio]";
  if (o.waType === "image") return caption ? `[Photo] ${caption}` : "[Photo]";
  return `[File] ${filename}`;
}
