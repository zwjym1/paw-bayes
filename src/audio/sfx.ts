/**
 * Web Audio 合成音效：不依赖任何外部音频文件，全部离线合成。
 */
export class Sfx {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  enabled = false;

  private bed: AudioBufferSourceNode | null = null;
  private volume: GainNode | null = null;
  private lastCue = -Infinity;

  confirm(): void {
    const ctx = this.ensure();
    if (!ctx || ctx.currentTime - this.lastCue < .1) return;
    this.lastCue = ctx.currentTime;
    this.tone(ctx, 494, ctx.currentTime, .13, .08, 'sine', 587);
    this.tone(ctx, 740, ctx.currentTime + .055, .21, .046);
  }

  music(on: boolean): void {
    const ctx = this.context();
    if (!ctx) return;
    if (on && !this.bed) {
      const rate = 22050;
      const buffer = ctx.createBuffer(1, rate * 24, rate);
      const data = buffer.getChannelData(0);
      // 四组错落的延音，尾声绕回开头以消除循环接缝。
      [[146.83,220,329.63,369.99],[123.47,185,293.66,440],[98,196,246.94,329.63],[110,164.81,293.66,246.94]].forEach((chord, bar) => {
        chord.forEach((freq, voice) => {
          const start = Math.round((bar * 6 + [0,.35,1.75,3.5][voice]) * rate);
          for (let i = 0; i < rate * 8; i++) {
            const t = i / rate;
            const phase = 2 * Math.PI * freq * t;
            data[(start+i)%data.length] += .12 * Math.sin(Math.PI*t/8)**2 * (Math.sin(phase) + .12*Math.sin(phase*2.002));
          }
        });
      });
      this.volume = ctx.createGain();
      this.volume.gain.value = 0;
      this.volume.connect(ctx.destination);
      this.bed = ctx.createBufferSource();
      this.bed.buffer = buffer;
      this.bed.loop = true;
      this.bed.connect(this.volume);
      this.bed.start();
    }
    this.volume?.gain.setTargetAtTime(on ? .085 : 0, ctx.currentTime, on ? .32 : .07);
  }

  visibility(): void {
    if (document.hidden) void this.ctx?.suspend();
    else void this.ctx?.resume();
  }

  dispose(): void {
    this.bed?.stop();
    void this.ctx?.close();
  }

  private ensure(): AudioContext | null {
    return this.enabled ? this.context() : null;
  }

  private context(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    if (!this.ctx) {
      try {
        this.ctx = new Ctor();
      } catch {
        return null;
      }
      this.master = this.ctx.createGain();
      this.master.gain.value = 0.5;
      this.master.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(enabled ? 0.5 : 0, this.ctx.currentTime, 0.03);
    }
    if (enabled) this.ensure();
  }

  private tone(
    ctx: AudioContext,
    freq: number,
    start: number,
    duration: number,
    gainValue: number,
    type: OscillatorType = 'sine',
    freqEnd?: number,
  ): void {
    if (!this.master) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, start);
    if (freqEnd !== undefined) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(freqEnd, 1), start + duration);
    }
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(Math.max(gainValue, 0.0002), start + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
    osc.connect(gain);
    gain.connect(this.master);
    osc.start(start);
    osc.stop(start + duration + 0.03);
  }

  /** 图钉落点：轻柔的“咚”一声 + 一点空气感。 */
  pinDrop(): void {
    const ctx = this.ensure();
    if (!ctx) return;
    const now = ctx.currentTime;
    this.tone(ctx, 520, now, 0.16, 0.12, 'sine', 300);
    this.tone(ctx, 880, now + 0.01, 0.1, 0.05, 'triangle', 620);
    this.noiseBurst(ctx, now, 0.05, 0.025, 1800);
  }

  /** 扫雷翻格：水波扩散般的气泡声。 */
  flip(): void {
    const ctx = this.ensure();
    if (!ctx) return;
    const now = ctx.currentTime;
    this.tone(ctx, 280, now, 0.26, 0.09, 'sine', 160);
    this.tone(ctx, 620, now + 0.03, 0.2, 0.05, 'sine', 980);
    this.noiseBurst(ctx, now, 0.12, 0.035, 900);
  }

  /** 找到橘猫：轻快和弦 + 极弱拟声猫叫。 */
  found(): void {
    const ctx = this.ensure();
    if (!ctx) return;
    const now = ctx.currentTime;
    const chord = [523.25, 659.25, 783.99, 1046.5];
    chord.forEach((freq, index) => {
      this.tone(ctx, freq, now + index * 0.065, 0.55, 0.085, 'triangle');
      this.tone(ctx, freq * 2, now + index * 0.065, 0.32, 0.025, 'sine');
    });
    // 极弱拟声：短促上扬再下滑的“喵~”
    const meowStart = now + 0.48;
    this.tone(ctx, 660, meowStart, 0.16, 0.028, 'sine', 940);
    this.tone(ctx, 940, meowStart + 0.16, 0.2, 0.022, 'triangle', 620);
    this.tone(ctx, 1320, meowStart + 0.04, 0.24, 0.008, 'sine', 780);
  }

  private noiseBurst(
    ctx: AudioContext,
    start: number,
    duration: number,
    gainValue: number,
    filterFreq: number,
  ): void {
    if (!this.master) return;
    const sampleRate = ctx.sampleRate;
    const length = Math.max(1, Math.floor(sampleRate * duration));
    const buffer = ctx.createBuffer(1, length, sampleRate);
    const data = buffer.getChannelData(0);
    for (let index = 0; index < length; index += 1) {
      const decay = 1 - index / length;
      data[index] = (Math.random() * 2 - 1) * decay * decay;
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(filterFreq, start);
    filter.Q.value = 0.8;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(gainValue, start);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
    source.connect(filter);
    filter.connect(gain);
    gain.connect(this.master);
    source.start(start);
  }
}
