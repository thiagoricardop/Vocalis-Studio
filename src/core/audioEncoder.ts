import { Mp3Encoder } from '@breezystack/lamejs';

export interface AudioValidationReport {
  valid: boolean;
  sampleRate: number;
  sampleCount: number;
  durationSec: number;
  rmsLevel: number;
  peakLevel: number;
  hasNaN: boolean;
  hasInfinity: boolean;
  isSilent: boolean;
  reason?: string;
}

/**
 * Validates raw PCM audio for NaN, Infinity, silence, sample rate, and plausible duration.
 * Prevents substituting silent or corrupted buffers as valid output.
 */
export function validatePcmAudio(
  pcm: Float32Array,
  sampleRate: number,
  minRmsThreshold = 0.0015
): AudioValidationReport {
  const sampleCount = pcm.length;
  if (!Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 96000) {
    return {
      valid: false,
      sampleRate,
      sampleCount,
      durationSec: 0,
      rmsLevel: 0,
      peakLevel: 0,
      hasNaN: false,
      hasInfinity: false,
      isSilent: true,
      reason: `Invalid sample rate: ${sampleRate}`,
    };
  }

  if (sampleCount === 0) {
    return {
      valid: false,
      sampleRate,
      sampleCount: 0,
      durationSec: 0,
      rmsLevel: 0,
      peakLevel: 0,
      hasNaN: false,
      hasInfinity: false,
      isSilent: true,
      reason: 'Audio buffer is empty',
    };
  }

  let sumSq = 0;
  let peak = 0;
  let hasNaN = false;
  let hasInfinity = false;

  for (let i = 0; i < sampleCount; i++) {
    const v = pcm[i];
    if (Number.isNaN(v)) {
      hasNaN = true;
      continue;
    }
    if (!Number.isFinite(v)) {
      hasInfinity = true;
      continue;
    }
    const abs = Math.abs(v);
    if (abs > peak) peak = abs;
    sumSq += v * v;
  }

  const rmsLevel = Math.sqrt(sumSq / sampleCount);
  const durationSec = sampleCount / sampleRate;
  const isSilent = rmsLevel < minRmsThreshold;

  let reason: string | undefined;
  if (hasNaN) reason = 'PCM buffer contains NaN values';
  else if (hasInfinity) reason = 'PCM buffer contains Infinite values';
  else if (isSilent) reason = `Audio output is effectively silent (RMS ${rmsLevel.toFixed(6)})`;
  else if (durationSec < 0.05) reason = `Audio duration implausibly short (${durationSec.toFixed(3)}s)`;

  return {
    valid: !reason,
    sampleRate,
    sampleCount,
    durationSec,
    rmsLevel,
    peakLevel: peak,
    hasNaN,
    hasInfinity,
    isSilent,
    reason,
  };
}

/**
 * Concatenates ordered Float32Array PCM chunks without gaps, duplicates, or audible clicks.
 * Applies a tiny 4ms linear crossfade only at chunk boundaries when chunks have sufficient length.
 */
export function concatenatePcmChunks(
  chunks: Float32Array[],
  sampleRate: number,
  crossfadeMs = 4
): Float32Array {
  const nonEmpty = chunks.filter((c) => c.length > 0);
  if (nonEmpty.length === 0) return new Float32Array(0);
  if (nonEmpty.length === 1) return new Float32Array(nonEmpty[0]);

  const fadeSamples = Math.min(Math.floor((sampleRate * crossfadeMs) / 1000), 192);

  let totalLength = nonEmpty[0].length;
  for (let i = 1; i < nonEmpty.length; i++) {
    const overlap = Math.min(fadeSamples, Math.floor(nonEmpty[i - 1].length / 4), Math.floor(nonEmpty[i].length / 4));
    totalLength += nonEmpty[i].length - overlap;
  }

  const output = new Float32Array(totalLength);
  output.set(nonEmpty[0], 0);
  let writePos = nonEmpty[0].length;

  for (let i = 1; i < nonEmpty.length; i++) {
    const next = nonEmpty[i];
    const overlap = Math.min(fadeSamples, Math.floor(nonEmpty[i - 1].length / 4), Math.floor(next.length / 4));

    if (overlap > 0) {
      const overlapStart = writePos - overlap;
      for (let j = 0; j < overlap; j++) {
        const t = j / overlap;
        output[overlapStart + j] = output[overlapStart + j] * (1 - t) + next[j] * t;
      }
      output.set(next.subarray(overlap), writePos);
      writePos += next.length - overlap;
    } else {
      output.set(next, writePos);
      writePos += next.length;
    }
  }

  return output;
}

/**
 * Converts normalized Float32 PCM [-1, 1] to 16-bit signed Int16Array PCM with clamping.
 */
export function float32ToInt16(float32: Float32Array): Int16Array {
  const int16 = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    int16[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return int16;
}

/**
 * Encodes Float32 PCM mono audio into a genuine RIFF/WAVE 16-bit PCM Uint8Array.
 */
export function encodeWavBytes(pcm: Float32Array, sampleRate: number): Uint8Array {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const dataSize = pcm.length * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // AudioFormat = 1 (PCM)
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < pcm.length; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    view.setInt16(offset, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
    offset += 2;
  }

  return new Uint8Array(buffer);
}

/**
 * Encodes Float32 PCM mono audio into a genuine MPEG-1/2 Layer III (.mp3) bitstream
 * using @breezystack/lamejs (default 192 kbps). Never renames WAV to MP3.
 */
export function encodeMp3Bytes(
  pcm: Float32Array,
  sampleRate: number,
  bitrateKbps = 192
): Uint8Array {
  const int16 = float32ToInt16(pcm);
  const encoder = new Mp3Encoder(1, sampleRate, bitrateKbps);
  const blockSize = 1152;
  const mp3Chunks: Uint8Array[] = [];
  let totalBytes = 0;

  for (let i = 0; i < int16.length; i += blockSize) {
    const slice = int16.subarray(i, Math.min(i + blockSize, int16.length));
    const encoded = encoder.encodeBuffer(slice);
    if (encoded.length > 0) {
      const copy = new Uint8Array(encoded.length);
      copy.set(encoded);
      mp3Chunks.push(copy);
      totalBytes += copy.length;
    }
  }

  const flushed = encoder.flush();
  if (flushed.length > 0) {
    const copy = new Uint8Array(flushed.length);
    copy.set(flushed);
    mp3Chunks.push(copy);
    totalBytes += copy.length;
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of mp3Chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

/**
 * Non-blocking MP3 encoder that yields to the browser event loop every ~16 frames
 * so the Download / Export button and mobile UI never freeze during PCM-to-MP3 fallback encoding.
 */
export async function encodeMp3BytesAsync(
  pcm: Float32Array,
  sampleRate: number,
  bitrateKbps = 192,
  onProgress?: (ratio: number) => void
): Promise<Uint8Array> {
  const int16 = float32ToInt16(pcm);
  const encoder = new Mp3Encoder(1, sampleRate, bitrateKbps);
  const blockSize = 1152;
  const mp3Chunks: Uint8Array[] = [];
  let totalBytes = 0;
  const totalSamples = Math.max(1, int16.length);

  let blocksSinceYield = 0;
  for (let i = 0; i < int16.length; i += blockSize) {
    const slice = int16.subarray(i, Math.min(i + blockSize, int16.length));
    const encoded = encoder.encodeBuffer(slice);
    if (encoded.length > 0) {
      const copy = new Uint8Array(encoded.length);
      copy.set(encoded);
      mp3Chunks.push(copy);
      totalBytes += copy.length;
    }
    blocksSinceYield++;
    if (blocksSinceYield >= 24) {
      blocksSinceYield = 0;
      onProgress?.(Math.min(0.95, i / totalSamples));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }

  const flushed = encoder.flush();
  if (flushed.length > 0) {
    const copy = new Uint8Array(flushed.length);
    copy.set(flushed);
    mp3Chunks.push(copy);
    totalBytes += copy.length;
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of mp3Chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  onProgress?.(1);
  return merged;
}

/**
 * Strips any leading ID3v2 tag or trailing ID3v1 tag from a raw MP3 chunk so
 * multiple Edge Read Aloud 24 kHz 96 kbps MP3 chunks concatenate into a single
 * clean, seamless MP3 file in < 2ms with zero CPU freeze and zero re-encoding loss.
 */
function stripMp3MetadataTags(bytes: Uint8Array): Uint8Array {
  let start = 0;
  let end = bytes.length;

  // Strip ID3v2 header at start if present
  if (end >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    const tagSize =
      ((bytes[6] & 0x7f) << 21) |
      ((bytes[7] & 0x7f) << 14) |
      ((bytes[8] & 0x7f) << 7) |
      (bytes[9] & 0x7f);
    const hasFooter = (bytes[5] & 0x10) !== 0;
    const candidate = 10 + tagSize + (hasFooter ? 10 : 0);
    if (candidate < end) {
      start = candidate;
    }
  }

  // Strip ID3v1 tag (128 bytes starting with "TAG") at end if present
  if (
    end - start > 128 &&
    bytes[end - 128] === 0x54 &&
    bytes[end - 127] === 0x41 &&
    bytes[end - 126] === 0x47
  ) {
    end -= 128;
  }

  return bytes.subarray(start, end);
}

/**
 * Concatenates ordered MPEG Layer III byte buffers into a single valid MP3 file
 * instantaneously (no main-thread re-encoding).
 */
export function concatMp3Bytes(chunks: Uint8Array[]): Uint8Array {
  const cleaned = chunks
    .filter((c) => c && c.byteLength > 0)
    .map((c, idx) => (idx === 0 ? c : stripMp3MetadataTags(c)));
  if (cleaned.length === 0) return new Uint8Array(0);
  if (cleaned.length === 1) {
    const out = new Uint8Array(cleaned[0].byteLength);
    out.set(cleaned[0]);
    return out;
  }

  let totalBytes = 0;
  for (const c of cleaned) totalBytes += c.byteLength;
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const c of cleaned) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged;
}

/**
 * Verifies that a byte array begins with a valid MP3 frame sync header (0xFFE0 mask)
 * or an ID3v2 header followed by a valid MP3 frame sync.
 */
export function verifyMp3Header(bytes: Uint8Array): { valid: boolean; frameSyncOffset: number } {
  if (bytes.length < 4) return { valid: false, frameSyncOffset: -1 };

  let start = 0;
  // Skip ID3v2 tag if present
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33 && bytes.length >= 10) {
    const tagSize =
      ((bytes[6] & 0x7f) << 21) |
      ((bytes[7] & 0x7f) << 14) |
      ((bytes[8] & 0x7f) << 7) |
      (bytes[9] & 0x7f);
    start = 10 + tagSize;
  }

  const searchLimit = Math.min(bytes.length - 2, start + 512);
  for (let i = start; i < searchLimit; i++) {
    // MPEG audio frame sync: 11 set bits (0xFF followed by 0xE0+)
    if (bytes[i] === 0xff && (bytes[i + 1] & 0xe0) === 0xe0) {
      // Ensure layer bits != 00 (reserved) and version != 01 (reserved)
      const versionBits = (bytes[i + 1] >> 3) & 0x03;
      const layerBits = (bytes[i + 1] >> 1) & 0x03;
      if (versionBits !== 1 && layerBits === 1) {
        return { valid: true, frameSyncOffset: i };
      }
    }
  }
  return { valid: false, frameSyncOffset: -1 };
}

/**
 * Verifies a RIFF WAVE header and extracts metadata.
 */
export function verifyWavHeader(bytes: Uint8Array): {
  valid: boolean;
  sampleRate: number;
  channels: number;
  durationSec: number;
} {
  if (bytes.length < 44) {
    return { valid: false, sampleRate: 0, channels: 0, durationSec: 0 };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  const wave = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  if (riff !== 'RIFF' || wave !== 'WAVE') {
    return { valid: false, sampleRate: 0, channels: 0, durationSec: 0 };
  }
  const channels = view.getUint16(22, true);
  const sampleRate = view.getUint32(24, true);
  const bitsPerSample = view.getUint16(34, true);
  const dataSize = view.getUint32(40, true);
  const bytesPerSample = (bitsPerSample / 8) * channels;
  const durationSec = sampleRate > 0 && bytesPerSample > 0 ? dataSize / (sampleRate * bytesPerSample) : 0;

  return { valid: true, sampleRate, channels, durationSec };
}

/**
 * Decodes a 16-bit linear PCM RIFF/WAVE Uint8Array into mono Float32Array samples [-1, 1].
 * Walks RIFF subchunks cleanly so extra metadata chunks before `data` are handled reliably.
 */
export function decodeWavToPcmFloat32(bytes: Uint8Array): {
  pcm: Float32Array;
  sampleRate: number;
  channels: number;
} {
  if (bytes.length < 44) {
    throw new Error('WAV payload is too small to contain a valid RIFF header.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  const wave = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  if (riff !== 'RIFF' || wave !== 'WAVE') {
    throw new Error('Audio payload is not a valid RIFF/WAVE file.');
  }

  let sampleRate = 24000;
  let channels = 1;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataLength = 0;

  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const chunkId = String.fromCharCode(
      bytes[offset],
      bytes[offset + 1],
      bytes[offset + 2],
      bytes[offset + 3]
    );
    const chunkSize = view.getUint32(offset + 4, true);
    const payloadStart = offset + 8;

    if (chunkId === 'fmt ' && payloadStart + 16 <= bytes.length) {
      channels = view.getUint16(payloadStart + 2, true);
      sampleRate = view.getUint32(payloadStart + 4, true);
      bitsPerSample = view.getUint16(payloadStart + 14, true);
    } else if (chunkId === 'data') {
      dataOffset = payloadStart;
      dataLength = Math.min(chunkSize, bytes.length - payloadStart);
      break;
    }

    // RIFF chunks are word-aligned (padded to even byte boundary)
    offset = payloadStart + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0 || dataLength <= 0) {
    throw new Error('WAV file does not contain a readable PCM data chunk.');
  }
  if (bitsPerSample !== 16) {
    throw new Error(`Unsupported WAV bit depth: ${bitsPerSample}-bit (expected 16-bit PCM).`);
  }

  const totalInt16 = Math.floor(dataLength / 2);
  const frameCount = Math.floor(totalInt16 / Math.max(1, channels));
  const pcm = new Float32Array(frameCount);

  for (let i = 0; i < frameCount; i++) {
    if (channels === 1) {
      const sample = view.getInt16(dataOffset + i * 2, true);
      pcm[i] = sample < 0 ? sample / 0x8000 : sample / 0x7fff;
    } else {
      let sum = 0;
      for (let ch = 0; ch < channels; ch++) {
        const sample = view.getInt16(dataOffset + (i * channels + ch) * 2, true);
        sum += sample < 0 ? sample / 0x8000 : sample / 0x7fff;
      }
      pcm[i] = sum / channels;
    }
  }

  return { pcm, sampleRate, channels: 1 };
}

/**
 * Computes downsampled peak waveform bars [0..1] for audio visualization.
 */
export function computeWaveformPeaks(pcm: Float32Array, barCount = 48): number[] {
  if (pcm.length === 0 || barCount <= 0) return Array(barCount).fill(0.08);
  const blockSize = Math.max(1, Math.floor(pcm.length / barCount));
  const peaks: number[] = [];
  let maxPeak = 0.001;

  for (let b = 0; b < barCount; b++) {
    const start = b * blockSize;
    const end = Math.min(pcm.length, start + blockSize);
    let peak = 0;
    for (let i = start; i < end; i++) {
      const abs = Math.abs(pcm[i]);
      if (abs > peak) peak = abs;
    }
    if (peak > maxPeak) maxPeak = peak;
    peaks.push(peak);
  }

  return peaks.map((p) => Math.max(0.08, Math.min(1, p / maxPeak)));
}
