'use strict';
function atempoChain(f) {
  const parts = [];
  let x = f;
  while (x > 2.0) { parts.push(2.0); x /= 2.0; }
  while (x < 0.5) { parts.push(0.5); x /= 0.5; }
  if (Math.abs(x - 1) > 1e-6) parts.push(x);
  return parts.map((p) => `atempo=${p.toFixed(6)}`);
}

const r6 = (n) => Number(n).toFixed(6);

// Build filtergraph for a list of [start,end] segments (sorted, not overlapping) plus effects.
// The input is split once at every cut (asegment), so the cost does not grow with the number of cuts.
function buildFilter(segments, fx, srcRate, hasRubberband) {
  const fade = Math.max(0, (fx.smoothMs || 0) / 1000);
  const times = [];
  const pieces = [];   // index into segments, or -1 for a removed part
  let cur = 0;
  segments.forEach(([s, e], i) => {
    if (r6(s) !== r6(cur)) { times.push(r6(s)); pieces.push(-1); }
    times.push(r6(e)); pieces.push(i);
    cur = e;
  });
  pieces.push(-1);     // whatever is left after the last segment
  const parts = [`[0:a]asegment=timestamps=${times.join('|')}${pieces.map((_, n) => `[p${n}]`).join('')}`];
  const labels = [];
  pieces.forEach((i, n) => {
    if (i < 0) { parts.push(`[p${n}]anullsink`); return; }
    const len = segments[i][1] - segments[i][0];
    let f = `[p${n}]asetpts=PTS-STARTPTS`;
    if (fade > 0 && len > fade * 3) {
      f += `,afade=t=in:st=0:d=${r6(fade)},afade=t=out:st=${r6(len - fade)}:d=${r6(fade)}`;
    }
    parts.push(`${f}[s${i}]`);
    labels.push(`[s${i}]`);
  });
  parts.push(`${labels.join('')}concat=n=${segments.length}:v=0:a=1[c]`);

  const chain = [];
  const speed = fx.speed || 1;
  const pitch = fx.pitch || 0;
  const ratio = Math.pow(2, pitch / 12);
  const keptLen = segments.reduce((a, [s, e]) => a + (e - s), 0);
  const outLen = keptLen / speed;

  if (fx.denoise) {
    // nr = how many dB of noise to remove; tn=1 tracks the real noise floor
    // (starting estimate -20 dB adapts down to quiet noise as well)
    const nr = Math.max(1, Math.min(97, Number(fx.denoiseAmount) || 12));
    chain.push(`afftdn=nr=${nr}:nf=-20:tn=1`);
  }
  if (fx.highpass) chain.push('highpass=f=80');
  if (fx.reverse) chain.push('areverse');

  if (Math.abs(pitch) > 1e-6) {
    if (hasRubberband) {
      let rb = `rubberband=tempo=${r6(speed)}:pitch=${r6(ratio)}:pitchq=quality`;
      if (fx.formant) rb += ':formant=preserved';
      chain.push(rb);
    } else {
      const sr = srcRate || 44100;
      chain.push(`asetrate=${Math.round(sr * ratio)}`, `aresample=${sr}`);
      chain.push(...atempoChain(speed / ratio));
    }
  } else if (Math.abs(speed - 1) > 1e-6) {
    chain.push(...atempoChain(speed));
  }

  if (fx.bass) chain.push(`bass=g=${Number(fx.bass).toFixed(1)}`);
  if (fx.treble) chain.push(`treble=g=${Number(fx.treble).toFixed(1)}`);
  if (fx.compressor) chain.push('acompressor=threshold=-18dB:ratio=3:attack=10:release=200:makeup=2');
  if (fx.volume) chain.push(`volume=${Number(fx.volume).toFixed(1)}dB`);
  if (fx.normalize) chain.push(`loudnorm=I=${fx.normalizeTarget || -16}:TP=-1.5:LRA=11`, `aresample=${srcRate || 44100}`);
  if (fx.fadeIn > 0) chain.push(`afade=t=in:st=0:d=${r6(Math.min(fx.fadeIn, outLen))}`);
  if (fx.fadeOut > 0) {
    const d = Math.min(fx.fadeOut, outLen);
    chain.push(`afade=t=out:st=${r6(Math.max(0, outLen - d))}:d=${r6(d)}`);
  }
  if (fx.limiter) chain.push('alimiter=limit=0.97');
  if (!chain.length) chain.push('anull');
  parts.push(`[c]${chain.join(',')}[out]`);
  return { graph: parts.join(';'), outLen };
}

function codecArgs(fmt, opts) {
  const br = `${opts.bitrate || 192}k`;
  switch (fmt) {
    case 'mp3': return ['-c:a', 'libmp3lame', '-b:a', br];
    case 'wav': return ['-c:a', opts.wavDepth === 24 ? 'pcm_s24le' : 'pcm_s16le'];
    case 'flac': return ['-c:a', 'flac'];
    case 'ogg': return ['-c:a', 'libvorbis', '-b:a', br];
    case 'm4a': return ['-c:a', 'aac', '-b:a', br];
    case 'opus': return ['-c:a', 'libopus', '-b:a', br];
    default: return [];
  }
}


module.exports = { buildFilter, codecArgs, atempoChain };
