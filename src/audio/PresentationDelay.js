const median = values => [...values].sort((a, b) => a - b)[values.length >> 1];
const clamp = (n, bound) => Math.max(-bound, Math.min(bound, n));

// The media element can consistently present slightly behind its target,
// even with a healthy buffer. Follow *persistent* measured lateness, not a
// single seek or the live player clock while a switch is still in flight.
// This correction is common to the device, including a warm second bus.
export class PresentationDelay {
  ms = 0;
  samples = [];
  last = 0;
  update({ at, skew, av, active = true }) {
    if (!Number.isFinite(at) || at - this.last < 650) return this.ms;
    if (at - this.last > 8500) this.samples.length = 0;
    this.last = at;
    this.samples = this.samples.filter(s => at - s.at < 18000);
    if (
      !active ||
      !Number.isFinite(av) ||
      !Number.isFinite(skew) ||
      Math.abs(av) > 210 ||
      Math.abs(skew) > 185
    )
      return this.ms;
    this.samples.push({ at, skew, residual: av + this.ms - skew });
    if (this.samples.length < 10 || at - this.samples[0].at < 8500) return this.ms;
    const center = median(this.samples.map(s => s.skew));
    const spread = median(this.samples.map(s => Math.abs(s.skew - center)));
    const offset = median(this.samples.map(s => s.residual));
    // Ignore inconsistent clocks and intentional manual trim. Avoid using
    // adjusted AV as a feedback target, or the offset would oscillate.
    if (spread > 45 || Math.abs(offset) > 50) return this.ms;
    const target = Math.abs(center) < 18 ? 0 : clamp(center, 80);
    if (Math.abs(target - this.ms) > 7) this.ms += clamp(target - this.ms, 5);
    return this.ms;
  }
}
