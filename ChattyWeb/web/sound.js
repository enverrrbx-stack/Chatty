// Collects microphone sound into 60 ms pieces at 48,000 samples a second, for
// calls that go through Chatty's server. Runs on the browser's audio thread.

const RATE = 48000;
const SIZE = RATE * 0.06;

registerProcessor("chatty-mic", class extends AudioWorkletProcessor {
  piece = new Float32Array(SIZE);
  filled = 0;
  at = 0; // where the next sample is, counted from the start of the next block
  last = 0;

  process([input]) {
    const block = input[0];
    if (!block) return true;
    const step = sampleRate / RATE;
    while (this.at < block.length) {
      // Blend the two nearest samples when the microphone runs at another rate.
      const i = Math.floor(this.at);
      const before = i ? block[i - 1] : this.last;
      this.piece[this.filled++] = before + (block[i] - before) * (this.at - i);
      if (this.filled === SIZE) {
        this.port.postMessage(this.piece, [this.piece.buffer]);
        this.piece = new Float32Array(SIZE);
        this.filled = 0;
      }
      this.at += step;
    }
    this.at -= block.length;
    this.last = block[block.length - 1];
    return true;
  }
});
