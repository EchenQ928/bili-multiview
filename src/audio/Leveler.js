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

export class Leveler {
  gain = 1;
  recent = [];

  adjust(levels, future, duration, enabled) {
    const start = this.gain;
    const active = ({ peak, rms }) => rms > 0.0018 && peak > 0.006;
    // Do not turn up the noise floor in pauses. Only loud speech blocks set
    // the reference, so a few quiet syllables do not pump the entire mix.
    this.recent.push(levels);
    if (this.recent.length > 28) this.recent.shift();
    const window = [levels, ...future];
    const samples = this.recent
      .concat(future)
      .filter(active)
      .map(v => v.rms)
      .sort((a, b) => a - b);
    const peak = Math.max(...window.map(v => v.peak));
    const reference = samples[Math.floor(samples.length * 0.75)];
    const boost = !enabled
      ? 1
      : !reference
        ? Math.min(start, 1)
        : Math.min(12, Math.max(1, 0.07 / reference));
    const target = enabled && peak ? Math.min(boost, 0.91 / peak) : boost;
    const rising = target > start;
    const speed = !enabled ? 0 : rising ? (this.recent.length < 7 ? 0.32 : 1.65) : 0.14;
    const smoothed = speed ? target + (start - target) * Math.exp(-duration / speed) : target;
    const ceiling = enabled && levels.peak ? 0.95 / levels.peak : !enabled ? 1 : Infinity;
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
