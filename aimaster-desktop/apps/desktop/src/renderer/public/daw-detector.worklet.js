// The level detector every dynamics device in this app is built from, as one
// processor instead of fourteen nodes.
//
// ── Why this exists ─────────────────────────────────────────────────────────
//
// `plugin-kit.ts` builds the detector out of native nodes: a `WaveShaper`
// holding |x|, two cascades of identical one-poles, and the sum/difference/
// magnitude trio that makes max(a, b) out of arithmetic.  That is the right
// way to write it — every piece is a documented measurement — and it is
// fourteen nodes per detector, with eight of the ten most expensive devices in
// the engine building one or two each.
//
// Measured in Electron's Chromium 120, rendering 4 s of audio through N
// detectors (median of 5, net of an empty render, ms per detector):
//
//     detectors                     1       4      16
//     native nodes               77.2    81.4    79.6
//     lags only in a worklet     20.7    19.6    26.6
//     the whole thing here       16.4    13.1    12.0
//
// Replacing only the cascades leaves two worklet nodes and ten native ones per
// detector, and gets WORSE as the count rises.  Folding the whole detector into
// one processor gets better: 6.6× cheaper at sixteen, which is the count a
// session that stutters actually has.
//
// ── What it must match ──────────────────────────────────────────────────────
//
// The node version is still there and is still the reference.  This file is
// only allowed to exist because the two agree, and a selftest renders a step
// through both and compares them.  The one deliberate difference: the node
// version takes the |a − b| inside max(a, b) from a 32,769-point `WaveShaper`
// curve, which interpolates between its points; `Math.abs` here does not.  So
// this one is the MORE accurate of the two, and the tolerance in that test is
// the shaper's interpolation error rather than a fudge factor.
//
// ── The arithmetic, which is not this file's to choose ──────────────────────
//
//   envelope:  (fast + slow + |fast − slow|) · π/4
//   smoother:  one cascade · π/2
//
// THE ÷2 IN max(a, b) IS ALREADY IN THE π/4, and getting that wrong is how
// this file first failed its own equivalence test — by exactly a factor of
// two.  max(a, b) = (a + b + |a − b|) / 2, the calibration is π/2, and the
// node version folds both into one gain of π/4 rather than halving twice.
//
// THE INPUT IS ALREADY RECTIFIED.  Both `envelopeFollower` and `smoother` are
// fed from the caller's own rectifier — the gate writes
// `input.connect(rect).connect(env.input)` — and neither rectifies again.  So
// this does not either.  Taking |x| here would be a no-op on a signal that is
// already non-negative and would quietly change the contract for any caller
// that is not, which is the kind of difference that does not show up until
// somebody feeds it something else.
//
// The π/4 and π/2 are the calibration a rectified sine needs to read its own
// level: a full-wave rectifier reports 2A/π, and a detector that reports that
// is wrong about every threshold built on it.  Both constants live in
// `plugin-kit.ts` next to the measurements that set them; they are repeated
// here because a worklet cannot import, and the selftest compares the two
// outputs rather than the two constants.

/**
 * One cascade of `poles` identical one-poles.
 *
 * In place, so the state survives between blocks — the whole point of a
 * detector is that it remembers.
 */
function cascade(z, poles, a, x) {
  let u = x;
  for (let p = 0; p < poles; p++) {
    z[p] += a * (u - z[p]);
    u = z[p];
  }
  return u;
}

class DetectorProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions ?? {};
    /** 'envelope' (two lags and a maximum) or 'smoother' (one lag). */
    this.mode = o.mode === 'smoother' ? 'smoother' : 'envelope';
    this.poles = Math.max(1, Math.round(o.poles ?? 6));
    this.aFast = o.aFast ?? 0;
    this.aSlow = o.aSlow ?? 0;
    this.scale = o.scale ?? 1;
    this.fast = new Float64Array(this.poles);
    this.slow = new Float64Array(this.poles);
    // The time constants change while a device is held — a release knob under
    // a sustained note — so they arrive by message rather than at construction
    // only.  The STATE is deliberately kept: rebuilding it would drop the
    // envelope to zero and re-open a gate on a note that has already stopped,
    // which is the bug the node version's rebuild-the-lag approach had to
    // accept and this one does not.
    this.port.onmessage = (event) => {
      const next = event.data ?? {};
      if (typeof next.aFast === 'number') this.aFast = next.aFast;
      if (typeof next.aSlow === 'number') this.aSlow = next.aSlow;
    };
  }

  process(inputs, outputs) {
    const out = outputs[0];
    if (!out || !out[0]) return true;
    const y = out[0];
    const input = inputs[0];
    const x = input && input[0] ? input[0] : null;
    const poles = this.poles;
    const fast = this.fast;
    const slow = this.slow;
    const aFast = this.aFast;
    const scale = this.scale;

    if (this.mode === 'smoother') {
      for (let i = 0; i < y.length; i++) {
        y[i] = cascade(fast, poles, aFast, x ? x[i] : 0) * scale;
      }
      // Never return false: a detector that stops because its input went quiet
      // comes back from zero on the next note, which reads as the device
      // failing to open.
      return true;
    }

    const aSlow = this.aSlow;
    for (let i = 0; i < y.length; i++) {
      const v = x ? x[i] : 0;
      const a = cascade(fast, poles, aFast, v);
      const b = cascade(slow, poles, aSlow, v);
      y[i] = (a + b + Math.abs(a - b)) * scale;
    }
    return true;
  }
}

registerProcessor('daw-detector', DetectorProcessor);
