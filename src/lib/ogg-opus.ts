// ─── Voice notes: WebM (Chrome's recorder) → Ogg Opus ─────────
// WhatsApp only shows a recording as a real voice note (mic icon, waveform)
// when it is an Ogg file with the Opus codec. Chrome's recorder can only
// write Opus inside WebM. The sound itself is the same Opus either way, so
// this just moves the packets from one envelope to the other: no re-encoding,
// no quality loss, no library. Runs in the browser (the inbox page); the
// server only uses isOggOpus() to check what it is given.
//
// WebM side: a flat walk over the EBML elements, stepping INTO the few
// containers that hold what we need (Chrome writes them with "unknown size"
// while recording, so they can't be skipped by size) and over everything
// else. Ogg side: RFC 7845 — an OpusHead page, an OpusTags page, then the
// audio pages, each with a CRC.

const EBML = {
  Segment: 0x18538067,
  Cluster: 0x1f43b675,
  Tracks: 0x1654ae6b,
  TrackEntry: 0xae,
  Audio: 0xe1,
  BlockGroup: 0xa0,
  Block: 0xa1,
  SimpleBlock: 0xa3,
  TrackNumber: 0xd7,
  CodecID: 0x86,
  CodecPrivate: 0x63a2,
  Channels: 0x9f,
  CodecDelay: 0x56aa,
  DiscardPadding: 0x75a2,
} as const;
const CONTAINERS = new Set<number>([EBML.Segment, EBML.Cluster, EBML.Tracks, EBML.TrackEntry, EBML.Audio, EBML.BlockGroup]);

function readId(b: Uint8Array, p: number): { id: number; len: number } | null {
  const first = b[p];
  if (first === undefined) return null;
  const len = first & 0x80 ? 1 : first & 0x40 ? 2 : first & 0x20 ? 3 : first & 0x10 ? 4 : 0;
  if (!len || p + len > b.length) return null;
  let id = 0;
  for (let i = 0; i < len; i++) id = id * 256 + b[p + i];
  return { id, len };
}

/** An EBML variable-length number. size -1 = "unknown" (all value bits set). */
function readVint(b: Uint8Array, p: number): { value: number; len: number } | null {
  const first = b[p];
  if (first === undefined) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && !(first & mask)) {
    len++;
    mask >>= 1;
  }
  if (len > 8 || p + len > b.length) return null;
  let value = first & (mask - 1);
  let allOnes = value === mask - 1;
  for (let i = 1; i < len; i++) {
    value = value * 256 + b[p + i];
    if (b[p + i] !== 0xff) allOnes = false;
  }
  return { value: allOnes ? -1 : value, len };
}

function readUint(d: Uint8Array): number {
  let v = 0;
  for (let i = 0; i < d.length; i++) v = v * 256 + d[i];
  return v;
}
function readInt(d: Uint8Array): number {
  const v = readUint(d);
  return d.length && d[0] & 0x80 ? v - 2 ** (8 * d.length) : v;
}

/** Samples (at 48 kHz) in one Opus packet, from its first byte (RFC 6716 §3.1). */
function opusPacketSamples(pkt: Uint8Array): number {
  if (!pkt.length) return 0;
  const toc = pkt[0];
  const config = toc >> 3;
  const frame =
    config < 12 ? [480, 960, 1920, 2880][config & 3] : config < 16 ? [480, 960][config & 1] : [120, 240, 480, 960][config & 3];
  const code = toc & 3;
  const frames = code === 0 ? 1 : code === 3 ? (pkt.length > 1 ? pkt[1] & 0x3f : 0) : 2;
  return frame * frames;
}

interface Track {
  number?: number;
  codec?: string;
  codecPrivate?: Uint8Array;
  channels?: number;
  codecDelayNs?: number;
}

/**
 * Pull the Opus packets (and the track's setup) out of a WebM recording.
 * endTrim = silence the encoder padded onto the last packet (in samples),
 * which the last Ogg page's position trims off again.
 */
function readWebmOpus(b: Uint8Array): { packets: Uint8Array[]; track: Track; endTrim: number } {
  const tracks: Track[] = [];
  const blocks: { track: number; data: Uint8Array; discardNs?: number }[] = [];
  let p = 0;
  while (p < b.length) {
    const id = readId(b, p);
    if (!id) break;
    const size = readVint(b, p + id.len);
    if (!size) break;
    const start = p + id.len + size.len;
    if (CONTAINERS.has(id.id)) {
      if (id.id === EBML.TrackEntry) tracks.push({});
      p = start; // step inside
      continue;
    }
    if (size.value < 0) throw new Error("unexpected unknown-size element");
    const end = start + size.value;
    if (end > b.length) break; // a cut-off last element: keep what came before
    const d = b.subarray(start, end);
    const cur = tracks[tracks.length - 1];
    switch (id.id) {
      case EBML.TrackNumber:
        if (cur) cur.number = readUint(d);
        break;
      case EBML.CodecID:
        if (cur) cur.codec = new TextDecoder().decode(d).replace(/\0+$/, "");
        break;
      case EBML.CodecPrivate:
        if (cur) cur.codecPrivate = d;
        break;
      case EBML.Channels:
        if (cur) cur.channels = readUint(d);
        break;
      case EBML.CodecDelay:
        if (cur) cur.codecDelayNs = readUint(d);
        break;
      case EBML.SimpleBlock:
      case EBML.Block: {
        const tn = readVint(d, 0);
        if (!tn || d.length < tn.len + 3) break;
        const flags = d[tn.len + 2];
        if ((flags >> 1) & 3) throw new Error("laced blocks are not supported");
        blocks.push({ track: tn.value, data: d.subarray(tn.len + 3) });
        break;
      }
      case EBML.DiscardPadding: // sits next to its Block, inside the same BlockGroup
        if (blocks.length) blocks[blocks.length - 1].discardNs = readInt(d);
        break;
    }
    p = end;
  }
  const track = tracks.find((t) => t.codec === "A_OPUS");
  if (!track) throw new Error("no Opus track in this recording");
  const mine = blocks.filter((x) => x.track === track.number && x.data.length);
  if (!mine.length) throw new Error("the recording is empty");
  const lastPad = mine[mine.length - 1].discardNs ?? 0;
  const endTrim = lastPad > 0 ? Math.round((lastPad * 48000) / 1e9) : 0;
  return { packets: mine.map((x) => x.data), track, endTrim };
}

// ── Ogg ──
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    t[i] = r >>> 0;
  }
  return t;
})();
function oggCrc(page: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < page.length; i++) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ page[i]) & 0xff]) >>> 0;
  return crc;
}

function oggPage(packets: Uint8Array[], granule: number, serial: number, seq: number, flags: number): Uint8Array {
  const lacing: number[] = [];
  for (const pk of packets) {
    let n = pk.length;
    while (n >= 255) {
      lacing.push(255);
      n -= 255;
    }
    lacing.push(n);
  }
  if (lacing.length > 255) throw new Error("ogg page too full");
  const bodyLen = packets.reduce((s, pk) => s + pk.length, 0);
  const page = new Uint8Array(27 + lacing.length + bodyLen);
  const v = new DataView(page.buffer);
  page.set([0x4f, 0x67, 0x67, 0x53], 0); // "OggS"
  page[4] = 0; // version
  page[5] = flags; // 0x02 first page, 0x04 last page
  v.setUint32(6, granule % 0x100000000, true);
  v.setUint32(10, Math.floor(granule / 0x100000000), true);
  v.setUint32(14, serial, true);
  v.setUint32(18, seq, true);
  // 22..25: CRC, filled in last
  page[26] = lacing.length;
  page.set(lacing, 27);
  let at = 27 + lacing.length;
  for (const pk of packets) {
    page.set(pk, at);
    at += pk.length;
  }
  v.setUint32(22, oggCrc(page), true);
  return page;
}

const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

function opusHead(track: Track): Uint8Array {
  const cp = track.codecPrivate;
  if (cp && cp.length >= 19 && new TextDecoder().decode(cp.subarray(0, 8)) === "OpusHead") return cp;
  // Rarely missing: rebuild it (RFC 7845 §5.1). 312 samples = libopus' usual pre-skip.
  const head = new Uint8Array(19);
  const v = new DataView(head.buffer);
  head.set(ascii("OpusHead"), 0);
  head[8] = 1;
  head[9] = Math.min(2, Math.max(1, track.channels || 1));
  const preSkip = track.codecDelayNs ? Math.round((track.codecDelayNs * 48000) / 1e9) : 312;
  v.setUint16(10, preSkip, true);
  v.setUint32(12, 48000, true);
  v.setInt16(16, 0, true);
  head[18] = 0;
  return head;
}

function opusTags(): Uint8Array {
  const vendor = ascii("curio-inbox");
  const t = new Uint8Array(8 + 4 + vendor.length + 4);
  const v = new DataView(t.buffer);
  t.set(ascii("OpusTags"), 0);
  v.setUint32(8, vendor.length, true);
  t.set(vendor, 12);
  v.setUint32(12 + vendor.length, 0, true);
  return t;
}

/** Chrome's WebM/Opus recording → an Ogg Opus file WhatsApp plays as a voice note. Throws if it can't. */
export function webmOpusToOgg(webm: Uint8Array): Uint8Array {
  const { packets, track, endTrim } = readWebmOpus(webm);
  const serial = (Math.random() * 0xffffffff) >>> 0;
  const pages: Uint8Array[] = [oggPage([opusHead(track)], 0, serial, 0, 0x02), oggPage([opusTags()], 0, serial, 1, 0)];
  let granule = 0;
  let seq = 2;
  // About 1 s of audio per page (short pages keep seeking easy), and never
  // more than the 255 size bytes one page can describe.
  const lacingOf = (pk: Uint8Array) => Math.floor(pk.length / 255) + 1;
  let i = 0;
  while (i < packets.length) {
    const group: Uint8Array[] = [];
    let lacing = 0;
    while (i < packets.length && group.length < 50 && lacing + lacingOf(packets[i]) <= 255) {
      lacing += lacingOf(packets[i]);
      granule += opusPacketSamples(packets[i]);
      group.push(packets[i++]);
    }
    if (!group.length) throw new Error("an Opus packet too big for one page");
    const last = i >= packets.length;
    // The last page's position may stop short of its packets' end: that is
    // how Ogg trims the encoder's padding (never back past the page before).
    const pos = last ? Math.max(granule - endTrim, granule - opusPacketSamples(group[group.length - 1])) : granule;
    pages.push(oggPage(group, pos, serial, seq++, last ? 0x04 : 0));
  }
  const total = pages.reduce((s, pg) => s + pg.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const pg of pages) {
    out.set(pg, at);
    at += pg.length;
  }
  return out;
}

/** Is this an Ogg file whose first packet is an OpusHead? (What WhatsApp needs for a voice note.) */
export function isOggOpus(b: Uint8Array): boolean {
  if (b.length < 28 + 8 || b[0] !== 0x4f || b[1] !== 0x67 || b[2] !== 0x67 || b[3] !== 0x53) return false;
  const start = 27 + b[26];
  if (start + 8 > b.length) return false;
  return new TextDecoder().decode(b.subarray(start, start + 8)) === "OpusHead";
}
