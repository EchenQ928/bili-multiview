// Work only on decoded coach samples. Both channels share one envelope.
// Use the already-buffered next 400 ms for peak control with zero extra delay.
function measureFrame(frame) {
  if (frame.levels) return frame.levels;
  let peak = 0,
    energy = 0;
  for (const sample of frame.samples) {
    peak = Math.max(peak, Math.abs(sample));
    energy += sample * sample;
  }
  return (frame.levels = { peak: peak / 32768, rms: Math.sqrt(energy / frame.samples.length) / 32768 });
}

// Use active speech as the reference level. Ignore steady noise,
// leave ordinary dialogue alone and allow already loud rooms to turn down.
function conversationGain(samples, fallback = 1, limit = 12) {
  const active = samples
    .filter(({ rms, peak }) => rms > 0.004 && peak > Math.max(0.012, rms * 1.35))
    .map(({ rms }) => rms)
    .sort((a, b) => a - b);
  if (!active.length) return Math.min(fallback, 1);
  const level = active[Math.floor(active.length * 0.68)];
  if (level > 0.15) return Math.max(0.48, (0.15 / level) ** 0.78);
  if (level >= 0.078) return 1;
  return Math.min(limit, 0.078 / level);
}

function peakGuard(peak, rms) {
  return Math.min(0.89 / Math.max(0.00001, peak), (0.18 / Math.max(0.00001, rms)) ** 0.78);
}

export class Leveler {
  gain = 1;
  recent = [];

  adjust(levels, future, duration, enabled) {
    const start = this.gain;
    // Do not turn up the noise floor in pauses. Only loud speech blocks set
    // the reference, so a few quiet syllables do not pump the entire mix.
    this.recent.push(levels);
    if (this.recent.length > 28) this.recent.shift();
    const window = [levels, ...future];
    const boost = enabled ? conversationGain(this.recent.concat(future), start) : 1;
    const target = enabled ? Math.min(boost, ...window.map(v => peakGuard(v.peak, v.rms))) : 1;
    const rising = target > start;
    const speed = !enabled ? 0 : rising ? (this.recent.length < 7 ? 0.32 : 1.65) : 0.14;
    const smoothed = speed ? target + (start - target) * Math.exp(-duration / speed) : target;
    const ceiling = enabled ? peakGuard(levels.peak, levels.rms) : 1;
    this.gain = Math.min(ceiling, smoothed);
    return { from: Math.min(start, ceiling), to: this.gain };
  }

  copy(frame, queued, left, right, enabled) {
    const levels = measureFrame(frame);
    const future = enabled ? queued.slice(0, 4).map(measureFrame) : [];
    const { from, to } = this.adjust(levels, future, frame.duration, enabled);
    const step = (to - from) / left.length;
    let peak = 0;
    for (let i = 0; i < left.length; i++) {
      const gain = (from + step * (i + 1)) / 32768;
      left[i] = frame.samples[2 * i] * gain;
      right[i] = frame.samples[2 * i + 1] * gain;
      peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
    }
    return peak;
  }

  get db() {
    return Math.round(20 * Math.log10(this.gain));
  }
}
