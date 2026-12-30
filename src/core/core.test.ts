import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildAudioCacheKey,
  estimateSpeechDurationSec,
  normalizeTextForSpeech,
} from './textNormalizer';
import {
  buildDocumentStructure,
  estimateActiveSentenceInChunk,
  estimateTargetOffsetRatioInChunk,
  getSegmentationConfig,
  resolveChunkIndexForTarget,
  splitChunkAtTarget,
  splitIntoSentences,
  splitOversizedSentence,
} from './textSegmenter';
import {
  calculateRealtimeFactor,
  computeGenerationOrder,
  recommendAdaptiveChunkChars,
} from './priorityQueue';
import {
  concatMp3Bytes,
  concatenatePcmChunks,
  decodeWavToPcmFloat32,
  encodeMp3Bytes,
  encodeMp3BytesAsync,
  encodeWavBytes,
  validatePcmAudio,
  verifyMp3Header,
  verifyWavHeader,
} from './audioEncoder';
import { DEFAULT_VOICE_ID, getAllVoices, getVoiceById, VOICE_CATALOG } from './voiceRegistry';

// Helper to synthesize a clean non-silent 440Hz sine PCM buffer for deterministic encoder tests
function makeSinePcm(durationSec: number, sampleRate = 24000, freq = 440): Float32Array {
  const len = Math.floor(durationSec * sampleRate);
  const pcm = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    pcm[i] = 0.25 * Math.sin((2 * Math.PI * freq * i) / sampleRate);
  }
  return pcm;
}

test('textNormalizer expands academic abbreviations, math symbols, and respects skipReferences', () => {
  const input = 'Prof. Chen et al. [1, 2] showed α ≥ 0.05 in Fig. 3 (e.g., $x^2$).';
  const spoken = normalizeTextForSpeech(input, {
    skipReferences: true,
    expandAbbreviations: true,
    preserveMathContext: true,
    footnoteMode: 'skip',
    cleanPageArtifacts: true,
  });

  assert.match(spoken, /Professor Chen and others/);
  assert.doesNotMatch(spoken, /\[1, 2\]/);
  assert.match(spoken, /alpha/);
  assert.match(spoken, /greater than or equal to/);
  assert.match(spoken, /Figure 3/);
  assert.match(spoken, /for example,/);
  assert.match(spoken, /x squared/);
});

test('buildAudioCacheKey is deterministic and changes when voice, speed, or text changes', () => {
  const base = buildAudioCacheKey({
    normalizedText: 'Hello world.',
    engine: 'edge-read-aloud',
    modelVersion: 'edge-neural-v1',
    voiceId: 'edge_ava',
    speed: 1.0,
  });
  const same = buildAudioCacheKey({
    normalizedText: 'Hello world.',
    engine: 'edge-read-aloud',
    modelVersion: 'edge-neural-v1',
    voiceId: 'edge_ava',
    speed: 1.0,
  });
  const diffVoice = buildAudioCacheKey({
    normalizedText: 'Hello world.',
    engine: 'edge-read-aloud',
    modelVersion: 'edge-neural-v1',
    voiceId: 'edge_andrew',
    speed: 1.0,
  });
  const diffSpeed = buildAudioCacheKey({
    normalizedText: 'Hello world.',
    engine: 'edge-read-aloud',
    modelVersion: 'edge-neural-v1',
    voiceId: 'edge_ava',
    speed: 1.25,
  });

  assert.equal(base, same);
  assert.notEqual(base, diffVoice);
  assert.notEqual(base, diffSpeed);
});

test('splitIntoSentences respects abbreviations and decimal numbers', () => {
  const text = 'Dr. Smith measured 3.14 seconds in the U.S. lab! Did it work? Yes.';
  const sentences = splitIntoSentences(text, 0);
  assert.equal(sentences.length, 3);
  assert.equal(sentences[0].text, 'Dr. Smith measured 3.14 seconds in the U.S. lab!');
  assert.equal(sentences[1].text, 'Did it work?');
  assert.equal(sentences[2].text, 'Yes.');
});

test('splitOversizedSentence breaks long sentences cleanly at clause boundaries without dropping words', () => {
  const longSentence =
    'Progressive synthesis requires careful buffering across browser workers, because uncontrolled concurrent inference exhausts memory; furthermore, chunk concatenation must preserve smooth phoneme transitions, while allowing users to seek freely to any paragraph in a long document.';
  const parts = splitOversizedSentence(longSentence, 120);
  assert.ok(parts.length >= 2);
  for (const p of parts) {
    assert.ok(p.length <= 120);
  }
  const rejoined = parts.join(' ').replace(/\s+/g, ' ');
  assert.equal(rejoined, longSentence);
});

test('buildDocumentStructure creates chapters, paragraphs, sentences, small first chunk, and preserves unchanged chunks on edit', () => {
  const raw = `# Chapter 1: Fast Audio

First sentence is short and fast. Second sentence follows right away. Third sentence starts a steady chunk with richer prose for natural prosody.

## Chapter 2: Navigation

Jumping to chapter two must prioritize this paragraph without discarding chapter one audio.`;

  const compactConfig = {
    initialChunkMaxChars: 120,
    steadyChunkMaxChars: 160,
    hardMaxChars: 220,
    flushOnHeadings: true,
    earlyFirstChunkCapSentences: 2,
  };

  const doc1 = buildDocumentStructure({
    id: 'doc_1',
    title: 'Test Paper',
    rawText: raw,
    sourceType: 'markdown',
    config: compactConfig,
  });

  assert.equal(doc1.chapters.length, 2);
  assert.ok(doc1.paragraphs.length >= 4);
  assert.ok(doc1.chunks.length >= 3);
  assert.ok(doc1.chunks[0].normalizedText.length <= 200);

  // Mark all chunks ready as if synthesized
  const synthesizedChunks = doc1.chunks.map((c) => ({
    ...c,
    status: 'ready' as const,
    actualDurationSec: 3.2,
  }));

  // Edit only Chapter 2 paragraph; Chapter 1 chunks must stay 'ready'!
  const editedRaw = raw.replace(
    'Jumping to chapter two must prioritize this paragraph without discarding chapter one audio.',
    'Edited chapter two paragraph invalidates only its own chunk.'
  );

  const doc2 = buildDocumentStructure({
    id: 'doc_1',
    title: 'Test Paper',
    rawText: editedRaw,
    sourceType: 'markdown',
    existingChunks: synthesizedChunks,
    config: compactConfig,
  });

  assert.equal(doc2.chunks[0].status, 'ready');
  assert.equal(doc2.chunks[doc2.chunks.length - 1].status, 'ungenerated');

  // Target resolution maps paragraph & sentence back to exact chunk index
  const lastPara = doc2.paragraphs[doc2.paragraphs.length - 1];
  const targetChunkIdx = resolveChunkIndexForTarget(doc2, { paragraphId: lastPara.id });
  assert.equal(targetChunkIdx, doc2.chunks.length - 1);

  const estSent = estimateActiveSentenceInChunk(doc2, doc2.chunks[0], 0.5);
  assert.ok(estSent !== null);
});

test('priorityQueue reprioritizes from ungenerated playback index without discarding earlier ready chunks', () => {
  const doc = buildDocumentStructure({
    id: 'doc_q',
    title: 'Queue Test',
    rawText: '# Ch 1\n\nPara one text here.\n\nPara two text here.\n\n# Ch 2\n\nPara three text here.\n\nPara four text here.',
    sourceType: 'markdown',
    config: {
      initialChunkMaxChars: 40,
      steadyChunkMaxChars: 50,
      hardMaxChars: 80,
      flushOnHeadings: true,
      earlyFirstChunkCapSentences: 1,
    },
  });

  // Suppose chunk 0 is ready, user jumps to chunk 2 (ungenerated)
  doc.chunks[0].status = 'ready';
  doc.chunks[0].actualDurationSec = 4.0;

  const plan = computeGenerationOrder({
    chunks: doc.chunks,
    playbackIndex: 2,
    bufferTargetSec: 20,
  });

  assert.equal(plan.orderedIndices[0], 2);
  assert.equal(plan.bufferedAheadSec, 0);
  assert.equal(plan.shouldGenerateNext, true);

  // RTF & adaptive chunking checks
  const fastRtf = calculateRealtimeFactor(400, 2.0); // 0.2x
  const slowRtf = calculateRealtimeFactor(3200, 2.0); // 1.6x
  assert.equal(fastRtf, 0.2);
  assert.equal(slowRtf, 1.6);
  assert.ok(recommendAdaptiveChunkChars(fastRtf, 360) > recommendAdaptiveChunkChars(slowRtf, 360));
});

test('audioEncoder validates PCM, concatenates smoothly, and produces genuine verified WAV and 192kbps MP3 files', () => {
  const pcm1 = makeSinePcm(0.5, 24000, 440);
  const pcm2 = makeSinePcm(0.5, 24000, 520);

  // Validation catches silence and NaN
  const validReport = validatePcmAudio(pcm1, 24000);
  assert.equal(validReport.valid, true);
  assert.equal(validReport.isSilent, false);

  const silentReport = validatePcmAudio(new Float32Array(2400), 24000);
  assert.equal(silentReport.valid, false);
  assert.equal(silentReport.isSilent, true);

  const nanPcm = new Float32Array(pcm1);
  nanPcm[100] = Number.NaN;
  const nanReport = validatePcmAudio(nanPcm, 24000);
  assert.equal(nanReport.valid, false);
  assert.equal(nanReport.hasNaN, true);

  // Concatenation preserves audio length minus tiny 4ms crossfade
  const merged = concatenatePcmChunks([pcm1, pcm2], 24000, 4);
  assert.ok(merged.length > 23500 && merged.length <= 24000);

  // Genuine WAV export & verification
  const wavBytes = encodeWavBytes(merged, 24000);
  const wavCheck = verifyWavHeader(wavBytes);
  assert.equal(wavCheck.valid, true);
  assert.equal(wavCheck.sampleRate, 24000);
  assert.equal(wavCheck.channels, 1);
  assert.ok(Math.abs(wavCheck.durationSec - merged.length / 24000) < 0.02);

  // Round-trip WAV decode
  const decodedWav = decodeWavToPcmFloat32(wavBytes);
  assert.equal(decodedWav.sampleRate, 24000);
  assert.equal(decodedWav.channels, 1);
  assert.equal(decodedWav.pcm.length, merged.length);
  assert.ok(Math.abs(decodedWav.pcm[500] - merged[500]) < 0.001);

  // Genuine MP3 export (192 kbps) & MPEG Layer III frame sync verification
  const mp3Bytes = encodeMp3Bytes(merged, 24000, 192);
  const mp3Check = verifyMp3Header(mp3Bytes);
  assert.equal(mp3Check.valid, true);
  // Confirm MP3 is NOT a renamed WAV
  const notWav = verifyWavHeader(mp3Bytes);
  assert.equal(notWav.valid, false);
  assert.ok(mp3Bytes.byteLength > 2000 && mp3Bytes.byteLength < wavBytes.byteLength);
});

test('voiceRegistry exposes 16 curated Microsoft Edge Read Aloud neural voices with valid metadata', () => {
  const voices = getAllVoices();
  assert.equal(voices.length, 16);
  assert.equal(VOICE_CATALOG.length, 16);
  assert.ok(getVoiceById(DEFAULT_VOICE_ID));
  for (const v of voices) {
    assert.equal(v.engine, 'edge-read-aloud');
    assert.ok(Boolean(v.edgeVoiceName));
    assert.ok(v.description.length > 0);
  }
  assert.ok(estimateSpeechDurationSec('One two three four five six seven eight.') > 1);

  const edgeSeg = getSegmentationConfig({
    academicOptions: {
      skipReferences: true,
      expandAbbreviations: true,
      preserveMathContext: true,
      footnoteMode: 'skip',
      cleanPageArtifacts: true,
    },
  });
  assert.equal(edgeSeg.initialChunkMaxChars, 550);
  assert.equal(edgeSeg.steadyChunkMaxChars, 1200);
});

test('Edge Read Aloud chunking packs a 3,000-character document into 3-4 efficient timeout-safe requests', () => {
  const para =
    'Artificial intelligence speech synthesis transforms long technical articles, essays, and ebooks into natural spoken narration while preserving cadence, emphasis, and readability across every paragraph. ';
  // 15 paragraphs (~2,925 chars total)
  const longText = Array.from({ length: 15 }, (_, i) => `Paragraph ${i + 1}. ${para}`).join('\n\n');
  assert.ok(longText.length >= 2800 && longText.length <= 3400);

  const doc = buildDocumentStructure({
    id: 'doc_edge',
    title: 'Edge Doc',
    rawText: longText,
    sourceType: 'text',
    config: getSegmentationConfig({
      academicOptions: {
        skipReferences: true,
        expandAbbreviations: true,
        preserveMathContext: true,
        footnoteMode: 'skip',
        cleanPageArtifacts: true,
      },
    }),
  });

  // First chunk <= 550 chars for fast start, remaining packed into ~1,200 char steady chunks
  assert.ok(doc.chunks.length <= 4, `Expected <=4 Edge chunks, got ${doc.chunks.length}`);
  assert.ok(doc.chunks[0].normalizedText.length <= 600);
});

test('Play from here splits ungenerated multi-paragraph chunks cleanly and estimates exact cached offsets', () => {
  const raw = [
    'First paragraph opens the essay cleanly.',
    'Second paragraph develops the main argument with supporting facts.',
    'Third paragraph is where the user clicks Play from here.',
    'Fourth paragraph wraps up the section nicely.',
  ].join('\n\n');

  const doc = buildDocumentStructure({
    id: 'doc_pfh',
    title: 'Play From Here Test',
    rawText: raw,
    sourceType: 'text',
    config: getSegmentationConfig({
      academicOptions: {
        skipReferences: true,
        expandAbbreviations: true,
        preserveMathContext: true,
        footnoteMode: 'skip',
        cleanPageArtifacts: true,
      },
    }),
  });

  // All 4 short paragraphs pack into 1 Edge chunk initially
  assert.equal(doc.chunks.length, 1);
  const para3 = doc.paragraphs[2];
  assert.ok(para3);

  // If chunk is already cached, offset ratio jumps directly to paragraph 3 (0 network calls)
  const ratioPara1 = estimateTargetOffsetRatioInChunk(doc, doc.chunks[0], {
    paragraphId: doc.paragraphs[0].id,
  });
  const ratioPara3 = estimateTargetOffsetRatioInChunk(doc, doc.chunks[0], {
    paragraphId: para3.id,
  });
  assert.equal(ratioPara1, 0);
  assert.ok(ratioPara3 > 0.35 && ratioPara3 < 0.75, `Unexpected ratio ${ratioPara3}`);

  // If chunk is NOT yet generated, splitting anchors playback on the exact first word of paragraph 3
  const split = splitChunkAtTarget(doc, 0, { paragraphId: para3.id });
  assert.equal(split.didSplit, true);
  assert.equal(split.targetChunkIndex, 1);
  assert.equal(split.doc.chunks.length, 2);
  assert.ok(split.doc.chunks[1].text.startsWith('Third paragraph is where the user clicks Play from here.'));
  assert.ok(split.doc.chunks[0].text.startsWith('First paragraph opens'));
});

test('priorityQueue pauses generation when maxLookaheadSec is satisfied and resumes as playback advances', () => {
  const raw = Array.from(
    { length: 8 },
    (_, i) => `Section ${i + 1}. This is a substantial paragraph with enough words to last several seconds.`
  ).join('\n\n');
  const doc = buildDocumentStructure({
    id: 'doc_jit',
    title: 'JIT Test',
    rawText: raw,
    sourceType: 'text',
  });

  doc.chunks[0].status = 'ready';
  doc.chunks[0].actualDurationSec = 45;

  // At offset 0s, 45s buffered ahead >= 35s cap -> should NOT generate next yet
  const pausedPlan = computeGenerationOrder({
    chunks: doc.chunks,
    playbackIndex: 0,
    playbackOffsetInChunkSec: 0,
    bufferTargetSec: 25,
    maxLookaheadSec: 35,
  });
  assert.equal(pausedPlan.shouldGenerateNext, false);
  assert.ok(pausedPlan.orderedIndices.length > 0);

  // At offset 20s, only 25s buffered ahead < 35s cap -> resumes generating next chunk just-in-time!
  const resumePlan = computeGenerationOrder({
    chunks: doc.chunks,
    playbackIndex: 0,
    playbackOffsetInChunkSec: 20,
    bufferTargetSec: 25,
    maxLookaheadSec: 35,
  });
  assert.equal(resumePlan.shouldGenerateNext, true);
  assert.equal(resumePlan.orderedIndices[0], 1);
});

test('Edge TTS API validation enforces allowlisted voices, length limits, and safe speed formatting', async () => {
  const {
    formatEdgeRate,
    MAX_TEXT_CHARS,
    validateEdgeSynthesisInput,
  } = await import('../../api/tts/edge');

  assert.equal(formatEdgeRate(1.0), '+0%');
  assert.equal(formatEdgeRate(1.25), '+25%');
  assert.equal(formatEdgeRate(0.75), '-25%');
  assert.equal(formatEdgeRate(99), '+100%');
  assert.equal(formatEdgeRate(0.1), '-50%');

  const valid = validateEdgeSynthesisInput({
    text: 'Hello\u0000 world.\nNew line.',
    voice: 'en-US-AvaMultilingualNeural',
    speed: 1.1,
  });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.text, 'Hello world.\nNew line.');
    assert.equal(valid.lang, 'en-US');
    assert.equal(valid.rate, '+10%');
  }

  const empty = validateEdgeSynthesisInput({ text: '   ' });
  assert.equal(empty.ok, false);

  const badVoice = validateEdgeSynthesisInput({ text: 'Hello', voice: '../etc/passwd' });
  assert.equal(badVoice.ok, false);

  const tooLong = validateEdgeSynthesisInput({ text: 'a'.repeat(MAX_TEXT_CHARS + 1) });
  assert.equal(tooLong.ok, false);
});

test('Vercel serverless API handlers enforce HTTP methods and return valid status payload', async () => {
  const statusHandler = (await import('../../api/tts/edge/status')).default;
  const edgeHandler = (await import('../../api/tts/edge')).default;

  const makeMockRes = () => {
    const headers: Record<string, string> = {};
    let body = '';
    return {
      statusCode: 200,
      setHeader(k: string, v: string) {
        headers[k.toLowerCase()] = String(v);
      },
      end(chunk?: string | Buffer) {
        if (chunk) body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
      },
      getHeaders: () => headers,
      getBody: () => body,
    };
  };

  // Status GET succeeds
  const resGet = makeMockRes();
  statusHandler({ method: 'GET' } as never, resGet as never);
  assert.equal(resGet.statusCode, 200);
  const parsed = JSON.parse(resGet.getBody());
  assert.equal(parsed.available, true);
  assert.equal(parsed.engine, 'edge-read-aloud');
  assert.equal(parsed.voices.length, 16);

  // Status POST rejected with 405
  const resBadStatus = makeMockRes();
  statusHandler({ method: 'POST' } as never, resBadStatus as never);
  assert.equal(resBadStatus.statusCode, 405);

  // Synthesis GET rejected with 405
  const resBadEdge = makeMockRes();
  await edgeHandler({ method: 'GET' } as never, resBadEdge as never);
  assert.equal(resBadEdge.statusCode, 405);

  // Synthesis POST with invalid voice rejected with 400
  const resBadVoice = makeMockRes();
  await edgeHandler(
    { method: 'POST', body: { text: 'Hello', voice: 'unknown-voice' } } as never,
    resBadVoice as never
  );
  assert.equal(resBadVoice.statusCode, 400);
});

test('iOS audio session helpers detect Apple touch devices, interrupted states, and build valid silent WAV', async () => {
  const {
    buildSilentWavBytes,
    isAppleTouchDevice,
    shouldResumeAudioContextState,
  } = await import('../engines/iosAudioSession');

  // iPhone 15 Pro Safari UA
  assert.equal(
    isAppleTouchDevice(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      'iPhone',
      5
    ),
    true
  );
  // iPadOS desktop-class Safari (reports Macintosh + touch points)
  assert.equal(
    isAppleTouchDevice(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
      'MacIntel',
      5
    ),
    true
  );
  // Android Chrome & Desktop Chrome should not trigger iOS keep-alive path
  assert.equal(
    isAppleTouchDevice(
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
      'Linux armv8l',
      5
    ),
    false
  );
  assert.equal(
    isAppleTouchDevice(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
      'MacIntel',
      0
    ),
    false
  );

  // iOS Safari non-standard "interrupted" state must trigger resume
  assert.equal(shouldResumeAudioContextState('suspended'), true);
  assert.equal(shouldResumeAudioContextState('interrupted'), true);
  assert.equal(shouldResumeAudioContextState('running'), false);
  assert.equal(shouldResumeAudioContextState('closed'), false);

  // Silent WAV keep-alive buffer must be a genuine RIFF/WAVE file with all-zero PCM samples
  const silentWav = buildSilentWavBytes(0.5, 8000);
  const header = verifyWavHeader(silentWav);
  assert.equal(header.valid, true);
  assert.equal(header.sampleRate, 8000);
  assert.equal(header.channels, 1);
  assert.ok(Math.abs(header.durationSec - 0.5) < 0.01);
  const decoded = decodeWavToPcmFloat32(silentWav);
  assert.equal(decoded.pcm.length, 4000);
  let maxAbs = 0;
  for (let i = 0; i < decoded.pcm.length; i++) {
    const a = Math.abs(decoded.pcm[i]);
    if (a > maxAbs) maxAbs = a;
  }
  assert.equal(maxAbs, 0);
});

test('Markdown headings (#, ##) create clean chapters and **bold** / *italic* / code never leak into speech', async () => {
  const { stripMarkdownFormatting } = await import('./textNormalizer');

  // Verify inline stripping preserves snake_case and arithmetic while stripping Markdown syntax
  assert.equal(
    stripMarkdownFormatting('Use `vehicle_ecu_ctrl` with **POSIX** and *real-time* math 2 * 3 = 6.'),
    'Use vehicle_ecu_ctrl with POSIX and real-time math 2 * 3 = 6.'
  );
  assert.equal(
    stripMarkdownFormatting('See [PACCAR Careers](https://paccar.com/jobs) for details.'),
    'See PACCAR Careers for details.'
  );

  const paccarDoc = `# PACCAR — VEHICLE SOFTWARE INTEGRATION ENGINEER
# COMPLETE AUDIOBOOK INTERVIEW MASTERCLASS

## 1. ABOUT ME — TELL ME ABOUT YOURSELF

**Question: Tell me about yourself.**

My name is Thiago, I'm 27, and I moved to Santa Cruz about three months ago.

---

## 2. WHY PACCAR AND WHY THIS POSITION?

**Question: Why do you want to work at PACCAR?**

I like that it's a hands-on position where I can work with actual vehicle systems.`;

  const doc = buildDocumentStructure({
    id: 'doc_paccar',
    title: 'Untitled Document',
    rawText: paccarDoc,
    sourceType: 'text',
  });

  // 3 clean navigable chapters (two consecutive H1 cover lines stay grouped in ch_0)
  assert.equal(doc.chapters.length, 3);
  assert.equal(doc.chapters[0].title, 'PACCAR — VEHICLE SOFTWARE INTEGRATION ENGINEER');
  assert.equal(doc.chapters[1].title, '1. ABOUT ME — TELL ME ABOUT YOURSELF');
  assert.equal(doc.chapters[2].title, '2. WHY PACCAR AND WHY THIS POSITION?');

  // No #, ##, **, or --- anywhere in paragraphs, sentences, or speech chunks
  for (const p of doc.paragraphs) {
    assert.equal(p.text.includes('#'), false, `Unexpected # in paragraph: ${p.text}`);
    assert.equal(p.text.includes('**'), false, `Unexpected ** in paragraph: ${p.text}`);
    assert.equal(p.text.includes('---'), false, `Unexpected --- in paragraph: ${p.text}`);
  }
  for (const c of doc.chunks) {
    assert.equal(c.normalizedText.includes('#'), false, `Unexpected # in chunk: ${c.normalizedText}`);
    assert.equal(c.normalizedText.includes('**'), false, `Unexpected ** in chunk: ${c.normalizedText}`);
  }

  assert.ok(doc.paragraphs.some((p) => p.text === 'Question: Tell me about yourself.'));
  assert.ok(doc.paragraphs.some((p) => p.text === 'Question: Why do you want to work at PACCAR?'));
});

test('Edge TTS server helpers sanitize invisible/surrogate characters, split long turns cleanly, and classify timeouts', async () => {
  const {
    EDGE_MAX_TURN_CHARS,
    isAbortError,
    isTimeoutErrorMessage,
    sanitizeEdgeText,
    splitTextForEdgeTurn,
  } = await import('../../api/tts/edge');

  // Invisible zero-width characters, BOM, and unpaired surrogates are stripped while preserving emoji pairs
  assert.equal(sanitizeEdgeText('\uFEFFHello\u200B \uD800world\u200D 🚀'), 'Hello world 🚀');
  assert.equal(sanitizeEdgeText('\u200B\u200C\u200D'), '');

  // Long multi-sentence text splits cleanly into compact turns <= EDGE_MAX_TURN_CHARS
  const longPassage = Array.from(
    { length: 24 },
    (_, i) => `Sentence ${i + 1} explains how vehicle ECUs communicate reliably over CAN bus networks.`
  ).join(' ');
  const turns = splitTextForEdgeTurn(longPassage, EDGE_MAX_TURN_CHARS);
  assert.ok(turns.length >= 2);
  for (const turn of turns) {
    assert.ok(turn.length <= EDGE_MAX_TURN_CHARS, `Turn exceeded max: ${turn.length}`);
    assert.ok(turn.endsWith('.'), `Expected sentence boundary split, got: ${turn.slice(-20)}`);
  }
  assert.equal(turns.join(' '), longPassage);

  // Timeout & abort classifiers
  assert.equal(isTimeoutErrorMessage('Timed out waiting for Edge TTS'), true);
  assert.equal(isTimeoutErrorMessage('Timed out while connecting to Edge TTS'), true);
  assert.equal(isTimeoutErrorMessage('WebSocket closed before turn.end'), false);
  assert.equal(isAbortError(new DOMException('cancelled', 'AbortError')), true);
  assert.equal(isAbortError(new Error('other')), false);
});

test('Markdown headings (#, ##1, ###1.1, ####1.1.1, fullwidth ＃, NBSP/ZWSP) organize into nested chapters & subsections with zero automatic bookmarks', () => {
  const iosPastedDoc = `\uFEFF\u200B# PACCAR — VEHICLE SOFTWARE INTEGRATION ENGINEER
＃ COMPLETE AUDIOBOOK INTERVIEW MASTERCLASS

##1. ABOUT ME — TELL ME ABOUT YOURSELF

**Question: Tell me about yourself.**

My name is Thiago, I'm 27, and I moved to Santa Cruz about three months ago.

###1.1 Academic Background

I completed Electrical Engineering in Brazil and Automotive Software Development with Stellantis.

####1.1.1 Embedded Vehicle Controller Project

We built a C-based vehicle controller using POSIX communication on a Raspberry Pi test rig.

##\u00A02. WHY PACCAR AND WHY THIS POSITION?

**Question: Why do you want to work at PACCAR?**

I like that it's a hands-on position where I can work with actual vehicle systems.`;

  const doc = buildDocumentStructure({
    id: 'doc_nested_chapters',
    title: 'PACCAR Prep',
    rawText: iosPastedDoc,
    sourceType: 'text',
  });

  // Chapters & subsections must preserve exact hierarchy levels (#, ##, ###, ####)
  assert.equal(doc.chapters.length, 5);
  assert.deepEqual(
    doc.chapters.map((c) => ({ title: c.title, level: c.level })),
    [
      { title: 'PACCAR — VEHICLE SOFTWARE INTEGRATION ENGINEER', level: 1 },
      { title: '1. ABOUT ME — TELL ME ABOUT YOURSELF', level: 2 },
      { title: '1.1 Academic Background', level: 3 },
      { title: '1.1.1 Embedded Vehicle Controller Project', level: 4 },
      { title: '2. WHY PACCAR AND WHY THIS POSITION?', level: 2 },
    ]
  );

  // Zero automatic bookmarks — bookmarks are strictly user-created!
  assert.equal(doc.bookmarks.length, 0);

  // No #, ＃, or ** symbols leak into chapter titles, paragraphs, or speech chunks
  for (const ch of doc.chapters) {
    assert.equal(ch.title.includes('#'), false, `Chapter leaked #: ${ch.title}`);
    assert.equal(ch.title.includes('＃'), false, `Chapter leaked ＃: ${ch.title}`);
  }
  for (const p of doc.paragraphs) {
    assert.equal(p.text.includes('#'), false, `Paragraph leaked #: ${p.text}`);
    assert.equal(p.text.includes('**'), false, `Paragraph leaked **: ${p.text}`);
  }

  // Rebuilding strips any legacy auto: true bookmarks while preserving manual user bookmarks
  const lastPara = doc.paragraphs[doc.paragraphs.length - 1];
  const manualBookmark = {
    id: 'bm_manual_1',
    label: 'My custom note',
    chunkIndex: 0,
    paragraphId: lastPara.id,
    sentenceId: lastPara.sentenceIds[0] ?? '',
    createdAt: Date.now(),
  };
  const legacyAutoBookmark = {
    id: 'bm_auto_0',
    label: 'Old auto bookmark',
    chunkIndex: 0,
    paragraphId: lastPara.id,
    sentenceId: lastPara.sentenceIds[0] ?? '',
    createdAt: Date.now(),
    auto: true,
  };
  const rebuilt = buildDocumentStructure({
    id: 'doc_nested_chapters',
    title: 'PACCAR Prep',
    rawText: iosPastedDoc,
    sourceType: 'text',
    bookmarks: [manualBookmark, legacyAutoBookmark as never],
  });

  assert.equal(rebuilt.bookmarks.length, 1);
  assert.equal(rebuilt.bookmarks[0].id, 'bm_manual_1');
});

test('concatMp3Bytes strips embedded ID3 tags cleanly and encodeMp3BytesAsync encodes without blocking', async () => {
  const mp3A = encodeMp3Bytes(makeSinePcm(0.4, 24000, 440), 24000, 128);
  const mp3B = encodeMp3Bytes(makeSinePcm(0.4, 24000, 520), 24000, 128);

  // Prefix mp3B with a synthetic 10-byte ID3v2 header + 16-byte payload + trailing 128-byte ID3v1 tag
  const id3v2 = new Uint8Array(26);
  id3v2[0] = 0x49; // 'I'
  id3v2[1] = 0x44; // 'D'
  id3v2[2] = 0x33; // '3'
  id3v2[3] = 3;
  id3v2[9] = 16; // syncsafe payload size = 16
  const id3v1 = new Uint8Array(128);
  id3v1[0] = 0x54; // 'T'
  id3v1[1] = 0x41; // 'A'
  id3v1[2] = 0x47; // 'G'
  const taggedB = new Uint8Array(id3v2.length + mp3B.length + id3v1.length);
  taggedB.set(id3v2, 0);
  taggedB.set(mp3B, id3v2.length);
  taggedB.set(id3v1, id3v2.length + mp3B.length);

  const combined = concatMp3Bytes([mp3A, taggedB]);
  assert.equal(verifyMp3Header(combined).valid, true);
  // Stripping the synthetic ID3v2 (26B) + ID3v1 (128B) leaves exact frame payload sum
  assert.equal(combined.byteLength, mp3A.byteLength + mp3B.byteLength);

  // Async non-blocking encoder reports progress and produces verified MP3
  const progressEvents: number[] = [];
  const asyncMp3 = await encodeMp3BytesAsync(makeSinePcm(0.6, 24000, 440), 24000, 128, (p) => {
    progressEvents.push(p);
  });
  assert.equal(verifyMp3Header(asyncMp3).valid, true);
  assert.ok(progressEvents.length >= 1);
  assert.equal(progressEvents[progressEvents.length - 1], 1);
});

test('iOS keep-alive WAV uses ultra-quiet non-zero dither and auto-download is skipped on Apple touch devices', async () => {
  const { buildKeepAliveWavBytes } = await import('../engines/iosAudioSession');
  const { shouldAutoTriggerAnchorDownload } = await import('../utils/download');

  const keepAlive = buildKeepAliveWavBytes(2.0, 8000);
  const header = verifyWavHeader(keepAlive);
  assert.equal(header.valid, true);
  assert.equal(header.sampleRate, 8000);
  assert.ok(Math.abs(header.durationSec - 2.0) < 0.02);

  const decoded = decodeWavToPcmFloat32(keepAlive);
  let maxAbs = 0;
  for (let i = 0; i < decoded.pcm.length; i++) {
    const a = Math.abs(decoded.pcm[i]);
    if (a > maxAbs) maxAbs = a;
  }
  // Must be non-zero (1-LSB dither so iOS CoreAudio doesn't suspend) yet completely inaudible (< -80 dBFS)
  assert.ok(maxAbs > 0 && maxAbs < 0.0001, `Unexpected keep-alive peak amplitude: ${maxAbs}`);

  // iPhone / iPad must skip automatic a.click() so iOS Safari doesn't hijack the tab into QuickTime
  assert.equal(
    shouldAutoTriggerAnchorDownload(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      'iPhone',
      5
    ),
    false
  );
  assert.equal(
    shouldAutoTriggerAnchorDownload(
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
      'Linux armv8l',
      5
    ),
    true
  );
  assert.equal(
    shouldAutoTriggerAnchorDownload(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
      'MacIntel',
      0
    ),
    true
  );
});

test('API origin guard blocks unauthorized cross-origin calls while permitting same-origin and ALLOWED_ORIGINS relays', async () => {
  const { checkRequestOrigin, createSlidingWindowRateLimiter, getClientIp } = await import(
    '../../api/tts/edge'
  );

  // Same-origin browser POST allowed
  assert.equal(
    checkRequestOrigin({
      host: 'vocalis.example.com',
      origin: 'https://vocalis.example.com',
    }).allowed,
    true
  );

  // Unauthorized cross-origin POST blocked
  const blocked = checkRequestOrigin({
    host: 'vocalis.example.com',
    origin: 'https://evil-scraper.example.net',
  });
  assert.equal(blocked.allowed, false);

  // Explicitly allowlisted personal relay origin allowed with matching CORS origin
  const relayAllowed = checkRequestOrigin(
    {
      host: 'my-relay.vercel.app',
      origin: 'https://vocalis.example.com',
    },
    'https://vocalis.example.com, https://other.example.org'
  );
  assert.equal(relayAllowed.allowed, true);
  assert.equal(relayAllowed.corsOrigin, 'https://vocalis.example.com');

  // Cross-site fetch without Origin header blocked via Sec-Fetch-Site
  assert.equal(
    checkRequestOrigin({
      host: 'vocalis.example.com',
      'sec-fetch-site': 'cross-site',
    }).allowed,
    false
  );

  // Client IP extraction prefers first forwarded IP
  assert.equal(
    getClientIp({ 'x-forwarded-for': '203.0.113.5, 10.0.0.1' }, '127.0.0.1'),
    '203.0.113.5'
  );

  // Per-IP sliding-window rate limiter enforces request and character budgets and resets after window
  const limiter = createSlidingWindowRateLimiter({
    windowMs: 1000,
    maxRequests: 2,
    maxChars: 500,
  });
  const t0 = 10_000;
  assert.equal(limiter.consume('1.2.3.4', 200, t0).allowed, true);
  assert.equal(limiter.consume('1.2.3.4', 200, t0 + 100).allowed, true);
  // 3rd request within window is blocked
  const denied = limiter.consume('1.2.3.4', 50, t0 + 200);
  assert.equal(denied.allowed, false);
  assert.ok(denied.retryAfterSec >= 1);
  // Different IP is unaffected
  assert.equal(limiter.consume('5.6.7.8', 200, t0 + 200).allowed, true);
  // After window expires, first IP is allowed again
  assert.equal(limiter.consume('1.2.3.4', 200, t0 + 1200).allowed, true);
});

test('Support URL validator rejects unsafe schemes, defaults to Vocalis Buy Me a Coffee, and sample document builds clean nested sections', async () => {
  const { DEFAULT_SUPPORT_URL, getSupportConfig, parseSafeSupportUrl } = await import(
    '../utils/support'
  );
  const { SAMPLE_DOCUMENT } = await import('./sampleDocument');

  assert.equal(parseSafeSupportUrl('https://buymeacoffee.com/vocalisstudio'), 'https://buymeacoffee.com/vocalisstudio');
  assert.equal(parseSafeSupportUrl('http://buymeacoffee.com/vocalisstudio'), null);
  assert.equal(parseSafeSupportUrl('javascript:alert(1)'), null);

  assert.equal(DEFAULT_SUPPORT_URL, 'https://buymeacoffee.com/vocalisstudio');
  const defaultSupport = getSupportConfig({});
  assert.deepEqual(defaultSupport, {
    url: 'https://buymeacoffee.com/vocalisstudio',
    label: 'Buy Me a Coffee',
  });
  assert.equal(getSupportConfig({ VITE_SUPPORT_URL: 'none' }), null);
  assert.deepEqual(
    getSupportConfig({
      VITE_SUPPORT_URL: 'https://ko-fi.com/vocalisstudio',
      VITE_SUPPORT_LABEL: 'Support Vocalis',
    }),
    { url: 'https://ko-fi.com/vocalisstudio', label: 'Support Vocalis' }
  );

  const sampleDoc = buildDocumentStructure({
    id: 'doc_sample_test',
    title: SAMPLE_DOCUMENT.title,
    rawText: SAMPLE_DOCUMENT.rawText,
    sourceType: SAMPLE_DOCUMENT.sourceType,
  });
  assert.equal(sampleDoc.chapters.length, 4);
  assert.equal(sampleDoc.bookmarks.length, 0);
  assert.ok(sampleDoc.chapters.some((c) => c.level === 3));
});


