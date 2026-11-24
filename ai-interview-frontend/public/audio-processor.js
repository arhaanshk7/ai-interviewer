class MicProcessor extends globalThis.AudioWorkletProcessor {
  constructor() {
    super();
    this.chunkSize = 1600;
    this.chunk = new Float32Array(this.chunkSize);
    this.offset = 0;
  }

  process(inputs) {
    const input = inputs[0]?.[0];

    if (!input) return true;

    for (let i = 0; i < input.length; i++) {
      this.chunk[this.offset] = input[i];
      this.offset += 1;

      if (this.offset === this.chunkSize) {
        this.port.postMessage(this.chunk);
        this.chunk = new Float32Array(this.chunkSize);
        this.offset = 0;
      }
    }

    return true;
  }
}

globalThis.registerProcessor("mic-processor", MicProcessor);
