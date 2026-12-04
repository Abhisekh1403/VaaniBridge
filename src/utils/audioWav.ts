function encodeMonoWav16Bit(samples: Float32Array, sampleRate: number): Blob {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const dataSize = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt chunk length
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

async function isCompactMono16kWav(blob: Blob): Promise<boolean> {
  if (blob.size < 44 || blob.size >= 1_500_000) return false;
  try {
    const head = new DataView(await blob.slice(0, 44).arrayBuffer());
    const riff =
      head.getUint8(0) === 0x52 &&
      head.getUint8(1) === 0x49 &&
      head.getUint8(2) === 0x46 &&
      head.getUint8(3) === 0x46;
    const wave =
      head.getUint8(8) === 0x57 &&
      head.getUint8(9) === 0x41 &&
      head.getUint8(10) === 0x56 &&
      head.getUint8(11) === 0x45;
    if (!riff || !wave) return false;
    const format = head.getUint16(20, true);
    const channels = head.getUint16(22, true);
    const sampleRate = head.getUint32(24, true);
    const bits = head.getUint16(34, true);
    return format === 1 && channels === 1 && bits === 16 && sampleRate <= 24000;
  } catch {
    return false;
  }
}

// Decode browser mic audio (webm/mp4) and resample to 16kHz mono PCM WAV for backend VAD
export async function convertBlobToWav16k(
  blob: Blob,
  sourceMimeType: string
): Promise<{ blob: Blob; mimeType: string }> {
  const lowerMime = (sourceMimeType || blob.type || '').toLowerCase();
  if (lowerMime.includes('wav') && (await isCompactMono16kWav(blob))) {
    return { blob, mimeType: 'audio/wav' };
  }

  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx || typeof OfflineAudioContext === 'undefined') {
    return { blob, mimeType: sourceMimeType || 'audio/webm' };
  }

  let decodeCtx: AudioContext | null = null;
  try {
    const arrayBuffer = await blob.arrayBuffer();
    decodeCtx = new AudioCtx();
    const decoded = await decodeCtx.decodeAudioData(arrayBuffer);

    const targetRate = 16000;
    const targetLength = Math.max(1, Math.ceil(decoded.duration * targetRate));
    const offline = new OfflineAudioContext(1, targetLength, targetRate);

    // Mix down to mono cleanly
    const monoBuffer = offline.createBuffer(1, decoded.length, decoded.sampleRate);
    const monoChannel = monoBuffer.getChannelData(0);
    const channelCount = decoded.numberOfChannels;
    for (let ch = 0; ch < channelCount; ch += 1) {
      const chData = decoded.getChannelData(ch);
      for (let i = 0; i < decoded.length; i += 1) {
        monoChannel[i] += chData[i] / channelCount;
      }
    }

    const srcNode = offline.createBufferSource();
    srcNode.buffer = monoBuffer;
    srcNode.connect(offline.destination);
    srcNode.start(0);

    const rendered = await offline.startRendering();
    const wavBlob = encodeMonoWav16Bit(rendered.getChannelData(0), targetRate);
    return { blob: wavBlob, mimeType: 'audio/wav' };
  } catch {
    return { blob, mimeType: sourceMimeType || 'audio/webm' };
  } finally {
    if (decodeCtx && decodeCtx.state !== 'closed') {
      decodeCtx.close().catch(() => {});
    }
  }
}
