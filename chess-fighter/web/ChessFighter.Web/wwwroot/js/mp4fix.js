// Turns the fragmented MP4 that a browser's MediaRecorder writes into a normal, progressive MP4.
//
// A MediaRecorder clip is written piece by piece (moof + mdat pairs) and its header (moov) says the duration is 0 because the length was not
// known when the file started. TikTok and some galleries read that header and report "less than a second". This rewrites the file as
// ftyp + moov (with full sample tables and the real duration) + one mdat, keeping every audio and video sample untouched.
window.pcmp4 = (function () {
    function readBoxes(d, start, end) {
        const out = [];
        let o = start;
        while (o + 8 <= end) {
            let size = d.getUint32(o), hs = 8;
            const type = String.fromCharCode(d.getUint8(o + 4), d.getUint8(o + 5), d.getUint8(o + 6), d.getUint8(o + 7));
            if (size === 1) { size = Number(d.getBigUint64(o + 8)); hs = 16; }
            else if (size === 0) size = end - o;
            if (size < hs || o + size > end) break;
            out.push({ type, start: o, size, hs, body: o + hs, end: o + size });
            o += size;
        }
        return out;
    }

    function concat(parts) {
        let n = 0;
        for (const p of parts) n += p.length;
        const out = new Uint8Array(n);
        let o = 0;
        for (const p of parts) { out.set(p, o); o += p.length; }
        return out;
    }
    function u32(v) { const a = new Uint8Array(4); new DataView(a.buffer).setUint32(0, v >>> 0); return a; }
    function i32(v) { const a = new Uint8Array(4); new DataView(a.buffer).setInt32(0, v | 0); return a; }
    function box(type, parts) {
        const body = concat(parts);
        const hdr = new Uint8Array(8);
        new DataView(hdr.buffer).setUint32(0, body.length + 8);
        for (let i = 0; i < 4; i++) hdr[4 + i] = type.charCodeAt(i);
        return concat([hdr, body]);
    }
    function full(type, version, flags, parts) { return box(type, [new Uint8Array([version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255]), ...parts]); }

    // writes a duration into a copy of a mvhd / tkhd / mdhd box, which are laid out differently in version 0 and version 1
    function patchDuration(bytes, b, kind, dur) {
        const copy = bytes.slice(b.start, b.end);
        const d = new DataView(copy.buffer);
        const v = copy[b.hs];
        const off = b.hs + (kind === 'mvhd' ? (v === 1 ? 24 : 16) : kind === 'mdhd' ? (v === 1 ? 24 : 16) : (v === 1 ? 28 : 20));
        if (v === 1) d.setBigUint64(off, BigInt(Math.round(dur))); else d.setUint32(off, Math.round(dur));
        return copy;
    }
    function timescaleOf(bytes, b) {
        const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const v = bytes[b.body];
        return d.getUint32(b.body + (v === 1 ? 20 : 12));
    }

    function defragment(bytes) {
        const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const top = readBoxes(d, 0, bytes.length);
        const ftyp = top.find(b => b.type === 'ftyp'), moov = top.find(b => b.type === 'moov');
        const moofs = top.filter(b => b.type === 'moof'), mdats = top.filter(b => b.type === 'mdat');
        if (!ftyp || !moov || !moofs.length || !mdats.length) return null;          // not a fragmented file: leave it alone
        const moovKids = readBoxes(d, moov.body, moov.end);
        if (!moovKids.find(b => b.type === 'mvex')) return null;

        // per-track defaults (trex) and the original track boxes
        const trex = {};
        for (const t of readBoxes(d, moovKids.find(b => b.type === 'mvex').body, moovKids.find(b => b.type === 'mvex').end)) {
            if (t.type !== 'trex') continue;
            trex[d.getUint32(t.body + 4)] = { dur: d.getUint32(t.body + 12), size: d.getUint32(t.body + 16), flags: d.getUint32(t.body + 20) };
        }
        const tracks = {};
        for (const trak of moovKids.filter(b => b.type === 'trak')) {
            const kids = readBoxes(d, trak.body, trak.end);
            const tkhd = kids.find(b => b.type === 'tkhd');
            const id = d.getUint32(tkhd.body + (bytes[tkhd.body] === 1 ? 20 : 12));
            const mdia = kids.find(b => b.type === 'mdia');
            const mkids = readBoxes(d, mdia.body, mdia.end);
            const minf = mkids.find(b => b.type === 'minf');
            const fkids = readBoxes(d, minf.body, minf.end);
            const stbl = fkids.find(b => b.type === 'stbl');
            const stsd = readBoxes(d, stbl.body, stbl.end).find(b => b.type === 'stsd');
            tracks[id] = { id, trak, kids, tkhd, mdia, mkids, mdhd: mkids.find(b => b.type === 'mdhd'), minf, fkids, stsd, samples: [], chunks: [], isVideo: !!fkids.find(b => b.type === 'vmhd') };
            tracks[id].ts = timescaleOf(bytes, tracks[id].mdhd);
        }

        // walk the fragments and collect every sample and where its bytes were
        for (const moof of moofs) {
            for (const traf of readBoxes(d, moof.body, moof.end).filter(b => b.type === 'traf')) {
                const tk = readBoxes(d, traf.body, traf.end);
                const tfhd = tk.find(b => b.type === 'tfhd');
                const tfFlags = d.getUint32(tfhd.body) & 0xffffff, id = d.getUint32(tfhd.body + 4);
                const T = tracks[id], X = trex[id] || { dur: 0, size: 0, flags: 0 };
                if (!T) continue;
                let p = tfhd.body + 8, base = moof.start, dDur = X.dur, dSize = X.size, dFlags = X.flags;
                if (tfFlags & 1) { base = Number(d.getBigUint64(p)); p += 8; }
                if (tfFlags & 2) p += 4;
                if (tfFlags & 8) { dDur = d.getUint32(p); p += 4; }
                if (tfFlags & 0x10) { dSize = d.getUint32(p); p += 4; }
                if (tfFlags & 0x20) { dFlags = d.getUint32(p); p += 4; }
                let running = -1;
                for (const trun of tk.filter(b => b.type === 'trun')) {
                    const ver = bytes[trun.body], fl = d.getUint32(trun.body) & 0xffffff, n = d.getUint32(trun.body + 4);
                    let q = trun.body + 8, off;
                    if (fl & 1) { off = base + d.getInt32(q); q += 4; } else off = running >= 0 ? running : base;
                    let firstFlags = null;
                    if (fl & 4) { firstFlags = d.getUint32(q); q += 4; }
                    let size = 0;
                    for (let i = 0; i < n; i++) {
                        const s = { dur: dDur, size: dSize, flags: dFlags, cts: 0 };
                        if (fl & 0x100) { s.dur = d.getUint32(q); q += 4; }
                        if (fl & 0x200) { s.size = d.getUint32(q); q += 4; }
                        if (fl & 0x400) { s.flags = d.getUint32(q); q += 4; }
                        if (fl & 0x800) { s.cts = ver === 1 ? d.getInt32(q) : d.getUint32(q); q += 4; }
                        if (i === 0 && firstFlags !== null) s.flags = firstFlags;
                        T.samples.push(s);
                        size += s.size;
                    }
                    if (n > 0) T.chunks.push({ abs: off, count: n });     // an empty fragment would be a zero-sample chunk, which players reject
                    running = off + size;
                }
            }
        }

        // where each original mdat payload lands in the single new mdat
        const cum = []; let total = 0;
        for (const m of mdats) { cum.push(total); total += m.end - m.body; }
        const mapOffset = abs => {
            for (let i = 0; i < mdats.length; i++) if (abs >= mdats[i].body && abs < mdats[i].end) return cum[i] + (abs - mdats[i].body);
            throw new Error('sample outside mdat');
        };

        const movieTs = timescaleOf(bytes, moovKids.find(b => b.type === 'mvhd'));
        let movieDur = 0;
        for (const id in tracks) {
            const T = tracks[id];
            T.dur = T.samples.reduce((a, s) => a + s.dur, 0);
            movieDur = Math.max(movieDur, T.dur * movieTs / T.ts);
        }

        const buildMoov = payloadStart => {
            const parts = [];
            for (const k of moovKids) {
                if (k.type === 'mvex') continue;
                if (k.type === 'mvhd') { parts.push(patchDuration(bytes, k, 'mvhd', movieDur)); continue; }
                if (k.type !== 'trak') { parts.push(bytes.slice(k.start, k.end)); continue; }
                const T = Object.values(tracks).find(t => t.trak === k);
                // sample tables
                const stts = [], ctts = [], stss = [], stsc = [], sizes = [], offs = [];
                let sn = 0, anyCts = false, negCts = false;
                for (const s of T.samples) { if (s.cts) anyCts = true; if (s.cts < 0) negCts = true; }
                for (const s of T.samples) {
                    sn++;
                    if (stts.length && stts[stts.length - 1][1] === s.dur) stts[stts.length - 1][0]++; else stts.push([1, s.dur]);
                    if (anyCts) { if (ctts.length && ctts[ctts.length - 1][1] === s.cts) ctts[ctts.length - 1][0]++; else ctts.push([1, s.cts]); }
                    if (!(s.flags & 0x10000)) stss.push(sn);               // bit 16 of the sample flags marks a non-sync (delta) frame
                    sizes.push(s.size);
                }
                T.chunks.forEach((c, i) => {
                    if (!stsc.length || stsc[stsc.length - 1][1] !== c.count) stsc.push([i + 1, c.count]);
                    offs.push(payloadStart + mapOffset(c.abs));
                });
                const stbl = box('stbl', [
                    bytes.slice(T.stsd.start, T.stsd.end),
                    full('stts', 0, 0, [u32(stts.length), ...stts.map(e => concat([u32(e[0]), u32(e[1])]))]),
                    ...(anyCts ? [full('ctts', negCts ? 1 : 0, 0, [u32(ctts.length), ...ctts.map(e => concat([u32(e[0]), i32(e[1])]))])] : []),
                    ...(T.isVideo && stss.length && stss.length < T.samples.length ? [full('stss', 0, 0, [u32(stss.length), ...stss.map(u32)])] : []),
                    full('stsc', 0, 0, [u32(stsc.length), ...stsc.map(e => concat([u32(e[0]), u32(e[1]), u32(1)]))]),
                    full('stsz', 0, 0, [u32(0), u32(sizes.length), ...sizes.map(u32)]),
                    full('stco', 0, 0, [u32(offs.length), ...offs.map(u32)]),
                ]);
                const minfParts = T.fkids.map(f => f.type === 'stbl' ? stbl : bytes.slice(f.start, f.end));
                const mdiaParts = T.mkids.map(m => m.type === 'minf' ? box('minf', minfParts) : m.type === 'mdhd' ? patchDuration(bytes, m, 'mdhd', T.dur) : bytes.slice(m.start, m.end));
                const trakParts = T.kids.map(t => t.type === 'mdia' ? box('mdia', mdiaParts) : t.type === 'tkhd' ? patchDuration(bytes, t, 'tkhd', T.dur * movieTs / T.ts) : bytes.slice(t.start, t.end));
                parts.push(box('trak', trakParts));
            }
            return box('moov', parts);
        };

        const ftypBytes = bytes.slice(ftyp.start, ftyp.end);
        const probe = buildMoov(0);
        const payloadStart = ftypBytes.length + probe.length + 8;
        if (payloadStart + total > 0xffffffff) return null;                        // would need 64-bit offsets: leave the file as it is
        const moovBytes = buildMoov(payloadStart);
        const mdatHdr = new Uint8Array(8);
        new DataView(mdatHdr.buffer).setUint32(0, total + 8);
        mdatHdr.set([0x6d, 0x64, 0x61, 0x74], 4);
        return concat([ftypBytes, moovBytes, mdatHdr, ...mdats.map(m => bytes.subarray(m.body, m.end))]);
    }

    return { defragment };
})();
if (typeof module !== 'undefined') module.exports = { defragment: window.pcmp4.defragment };
