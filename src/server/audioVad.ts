import type { VadStats } from '../types/translator.ts';

export interface VadSegmentationResult {
  isSilent: boolean;
  segments: Buffer[];
  vadStats: VadStats;
}

interface ParsedWav {
  sampleRate: number;
  numChannels: number;
  bitsPerSample: number;
  pcmData: Buffer;
  headerTemplate: Buffer;
  dataSizeOffset: number;
}

// Lightweight RIFF PCM parser so we can inspect amplitudes without shelling out to ffmpeg
function parsePcmWav(buffer: Buffer): ParsedWav | null {
  if (buffer.length < 44) return null;
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }

  let offset = 12;
  let audioFormat = 1;
  let numChannels = 1;
  let sampleRate = 16000;
  let bitsPerSample = 16;
  let dataStart = -1;
  let dataSize = 0;

  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString('ascii', offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const bodyOffset = offset + 8;

    if (chunkId === 'fmt ' && chunkSize >= 16 && bodyOffset + 16 <= buffer.length) {
      audioFormat = buffer.readUInt16LE(bodyOffset);
      numChannels = buffer.readUInt16LE(bodyOffset + 2);
      sampleRate = buffer.readUInt32LE(bodyOffset + 4);
      bitsPerSample = buffer.readUInt16LE(bodyOffset + 14);
    } else if (chunkId === 'data') {
      dataStart = bodyOffset;
      dataSize = Math.min(chunkSize, buffer.length - bodyOffset);
      break;
    }

    offset = bodyOffset + chunkSize + (chunkSize % 2);
  }

  if (audioFormat !== 1 || bitsPerSample !== 16 || dataStart === -1 || dataSize <= 0) {
    return null;
  }

  return {
    sampleRate,
    numChannels,
    bitsPerSample,
    pcmData: buffer.subarray(dataStart, dataStart + dataSize),
    headerTemplate: Buffer.from(buffer.subarray(0, dataStart)),
    dataSizeOffset: dataStart - 4,
  };
}

function buildWavFromPcm(parsed: ParsedWav, pcmSlice: Buffer): Buffer {
  const out = Buffer.allocUnsafe(parsed.headerTemplate.length + pcmSlice.length);
  parsed.headerTemplate.copy(out, 0);
  pcmSlice.copy(out, parsed.headerTemplate.length);
  out.writeUInt32LE(out.length - 8, 4);
  out.writeUInt32LE(pcmSlice.length, parsed.dataSizeOffset);
  return out;
}

// Frame-level VAD for 3s-30s recordings: estimates ambient noise floor, trims dead air,
// and splits >16s clips at natural pauses so segments transcribe concurrently.
export function analyzeAndSegmentAudio(buffer: Buffer): VadSegmentationResult {
  const parsed = parsePcmWav(buffer);
  if (!parsed) {
    // compressed uploads (webm/mp3) go through as one chunk
    return {
      isSilent: buffer.length < 800,
      segments: [buffer],
      vadStats: {
        analyzedByBackendVad: false,
        inputDurationSec: 0,
        activeSpeechSec: 0,
        silenceTrimmedSec: 0,
        segmentCount: 1,
      },
    };
  }

  const bytesPerSample = (parsed.bitsPerSample / 8) * parsed.numChannels;
  const totalSamples = Math.floor(parsed.pcmData.length / bytesPerSample);
  const inputDurationSec = Number((totalSamples / parsed.sampleRate).toFixed(2));

  if (totalSamples < parsed.sampleRate * 0.25) {
    return {
      isSilent: true,
      segments: [],
      vadStats: {
        analyzedByBackendVad: true,
        inputDurationSec,
        activeSpeechSec: 0,
        silenceTrimmedSec: inputDurationSec,
        segmentCount: 0,
      },
    };
  }

  const frameSamples = Math.max(160, Math.floor(parsed.sampleRate * 0.02)); // 20ms frames
  const frameBytes = frameSamples * bytesPerSample;
  const frameRms: number[] = [];

  for (let byteOffset = 0; byteOffset + frameBytes <= parsed.pcmData.length; byteOffset += frameBytes) {
    let sumSq = 0;
    let count = 0;
    for (let s = 0; s < frameSamples; s += 1) {
      const samplePos = byteOffset + s * bytesPerSample;
      const sample = parsed.pcmData.readInt16LE(samplePos) / 32768;
      sumSq += sample * sample;
      count += 1;
    }
    frameRms.push(Math.sqrt(sumSq / Math.max(1, count)));
  }

  if (frameRms.length === 0) {
    return {
      isSilent: true,
      segments: [],
      vadStats: {
        analyzedByBackendVad: true,
        inputDurationSec,
        activeSpeechSec: 0,
        silenceTrimmedSec: inputDurationSec,
        segmentCount: 0,
      },
    };
  }

  // 15th percentile RMS gives a decent noise floor estimate
  const sortedRms = [...frameRms].sort((a, b) => a - b);
  const noiseFloor = sortedRms[Math.floor(sortedRms.length * 0.15)] || 0;
  const peakRms = sortedRms[sortedRms.length - 1] || 0;
  const speechThreshold = Math.max(0.0045, Math.min(0.035, noiseFloor * 2.2 + 0.003));

  const activeFlags = frameRms.map((r) => r >= speechThreshold);
  const rawActiveFrames = activeFlags.filter(Boolean).length;

  if (peakRms < 0.003 || rawActiveFrames < 3) {
    return {
      isSilent: true,
      segments: [],
      vadStats: {
        analyzedByBackendVad: true,
        inputDurationSec,
        activeSpeechSec: 0,
        silenceTrimmedSec: inputDurationSec,
        segmentCount: 0,
      },
    };
  }

  // bridge short pauses (<= 350ms / 17 frames) so phrases don't get chopped
  const bridgeGapFrames = 17;
  const smoothed = [...activeFlags];
  let lastActive = -1;
  for (let i = 0; i < smoothed.length; i += 1) {
    if (smoothed[i]) {
      if (lastActive !== -1 && i - lastActive <= bridgeGapFrames) {
        for (let k = lastActive + 1; k < i; k += 1) smoothed[k] = true;
      }
      lastActive = i;
    }
  }

  // add 240ms padding around active regions
  const padFrames = 12;
  const rawRegions: Array<{ start: number; end: number }> = [];
  let regionStart = -1;

  for (let i = 0; i < smoothed.length; i += 1) {
    if (smoothed[i] && regionStart === -1) {
      regionStart = Math.max(0, i - padFrames);
    } else if (!smoothed[i] && regionStart !== -1) {
      rawRegions.push({ start: regionStart, end: Math.min(smoothed.length, i + padFrames) });
      regionStart = -1;
    }
  }
  if (regionStart !== -1) {
    rawRegions.push({ start: regionStart, end: smoothed.length });
  }

  // keep long (>16s) utterances split on >= 750ms pauses
  const mergeGapFrames = inputDurationSec > 16 ? 38 : smoothed.length;
  const mergedRegions: Array<{ start: number; end: number }> = [];

  for (const r of rawRegions) {
    const prev = mergedRegions[mergedRegions.length - 1];
    if (prev && r.start - prev.end <= mergeGapFrames) {
      prev.end = r.end;
    } else {
      mergedRegions.push({ ...r });
    }
  }

  // if a single block still exceeds 16s, cut at its quietest valley
  const maxFramesPerSegment = 800; // 16s
  const finalRegions: Array<{ start: number; end: number }> = [];
  for (const r of mergedRegions) {
    if (r.end - r.start <= maxFramesPerSegment) {
      finalRegions.push(r);
    } else {
      let cur = r.start;
      while (r.end - cur > maxFramesPerSegment) {
        const searchFrom = cur + 400; // >= 8s
        const searchTo = Math.min(r.end - 100, cur + maxFramesPerSegment);
        let minIdx = searchTo;
        let minVal = Infinity;
        for (let f = searchFrom; f <= searchTo; f += 1) {
          if (frameRms[f] < minVal) {
            minVal = frameRms[f];
            minIdx = f;
          }
        }
        finalRegions.push({ start: cur, end: minIdx });
        cur = minIdx;
      }
      if (cur < r.end) {
        finalRegions.push({ start: cur, end: r.end });
      }
    }
  }

  const segments: Buffer[] = [];
  let activeFramesTotal = 0;

  for (const reg of finalRegions) {
    const startByte = reg.start * frameBytes;
    const endByte = Math.min(parsed.pcmData.length, reg.end * frameBytes);
    if (endByte > startByte) {
      segments.push(buildWavFromPcm(parsed, parsed.pcmData.subarray(startByte, endByte)));
      activeFramesTotal += reg.end - reg.start;
    }
  }

  const activeSpeechSec = Number((activeFramesTotal * 0.02).toFixed(2));
  const silenceTrimmedSec = Number(Math.max(0, inputDurationSec - activeSpeechSec).toFixed(2));

  return {
    isSilent: segments.length === 0,
    segments,
    vadStats: {
      analyzedByBackendVad: true,
      inputDurationSec,
      activeSpeechSec,
      silenceTrimmedSec,
      segmentCount: segments.length,
    },
  };
}
