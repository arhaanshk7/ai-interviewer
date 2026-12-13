// Audio engine: microphone capture (send to Gemini) and playback (hear Gemini).
// Pure audio only. It does not decide when to speak — that logic lives elsewhere.

// Two contexts: one records at 16kHz, one plays at 24kHz (Gemini's rates).
let captureContext = null;
let playbackContext = null;

// Microphone pieces.
let micStream = null;
let micSource = null;
let workletNode = null;
let mutedGain = null;

// Playback queue.
let nextPlayTime = 0;
let audioSources = [];

// Convert a chunk of raw audio samples into base64 PCM (Gemini's input format).
export function floatToBase64PCM(chunk) {
  const buffer = new ArrayBuffer(chunk.length * 2);
  const view = new DataView(buffer);

  for (let i = 0; i < chunk.length; i++) {
    const sample = Math.max(-1, Math.min(1, chunk[i]));
    view.setInt16(i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }

  const bytes = new Uint8Array(buffer);
  let binary = "";

  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }

  return btoa(binary);
}

// Turn base64 PCM from Gemini back into signed 16-bit samples.
function base64ToInt16(base64) {
  const binary = atob(base64);
  const samples = new Int16Array(binary.length / 2);

  for (let i = 0; i < samples.length; i++) {
    const low = binary.charCodeAt(i * 2);
    const high = binary.charCodeAt(i * 2 + 1);
    let value = (high << 8) | low;

    if (value >= 32768) value -= 65536;

    samples[i] = value;
  }

  return samples;
}

// Create the recording context once, and load the mic worklet.
async function ensureCaptureContext() {
  if (captureContext) return captureContext;

  captureContext = new AudioContext({
    sampleRate: 16000,
    latencyHint: "interactive",
  });
  await captureContext.resume();
  await captureContext.audioWorklet.addModule("/audio-processor.js");

  return captureContext;
}

// Create the playback context once.
async function ensurePlaybackContext() {
  if (playbackContext) return playbackContext;

  playbackContext = new AudioContext({
    sampleRate: 24000,
    latencyHint: "interactive",
  });
  await playbackContext.resume();

  return playbackContext;
}

// Open the mic and send every audio chunk to onChunk.
export async function startMicrophone(onChunk) {
  await ensureCaptureContext();

  micStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
      sampleRate: 16000,
    },
  });

  micSource = captureContext.createMediaStreamSource(micStream);
  workletNode = new AudioWorkletNode(captureContext, "mic-processor");

  workletNode.port.onmessage = (event) => onChunk(event.data);

  // A silent gain keeps the audio graph running without playing the mic aloud.
  mutedGain = captureContext.createGain();
  mutedGain.gain.value = 0;

  micSource.connect(workletNode);
  workletNode.connect(mutedGain);
  mutedGain.connect(captureContext.destination);
}

// Stop the mic and release its resources.
function stopMicrophone() {
  if (workletNode) workletNode.port.onmessage = null;
  if (micStream) micStream.getTracks().forEach((track) => track.stop());
  if (micSource) micSource.disconnect();
  if (workletNode) workletNode.disconnect();
  if (mutedGain) mutedGain.disconnect();

  micStream = null;
  micSource = null;
  workletNode = null;
  mutedGain = null;
}

// Play one base64 audio chunk. onEnd runs when the queue becomes empty.
export async function playAudio(base64, onEnd) {
  await ensurePlaybackContext();

  const samples = base64ToInt16(base64);
  const buffer = playbackContext.createBuffer(1, samples.length, 24000);
  const channel = buffer.getChannelData(0);

  for (let i = 0; i < samples.length; i++) {
    channel[i] = samples[i] / 32768;
  }

  const source = playbackContext.createBufferSource();
  source.buffer = buffer;
  source.connect(playbackContext.destination);

  // Schedule right after the previous chunk so audio stays seamless.
  const startTime = Math.max(playbackContext.currentTime, nextPlayTime);
  source.start(startTime);
  nextPlayTime = startTime + buffer.duration;

  audioSources.push(source);

  source.onended = () => {
    const index = audioSources.indexOf(source);
    if (index !== -1) audioSources.splice(index, 1);
    if (audioSources.length === 0 && onEnd) onEnd();
  };
}

// Is any audio currently queued or playing?
export function isPlaying() {
  return audioSources.length > 0;
}

// Stop everything that is playing or queued.
export function stopPlayback() {
  for (const source of audioSources) source.stop();

  audioSources = [];
  nextPlayTime = 0;
}

// Fully shut down both contexts (call on unmount / disconnect).
export function closeAudio() {
  stopMicrophone();
  stopPlayback();

  if (captureContext && captureContext.state !== "closed") captureContext.close();
  if (playbackContext && playbackContext.state !== "closed") playbackContext.close();

  captureContext = null;
  playbackContext = null;
}
