# Vocalis Studio

**Neural Text-to-Speech and Document Listening Studio**

Vocalis Studio turns articles, books, research papers, and notes into natural neural audio powered by **Microsoft Edge Read Aloud**. No accounts or API keys are required.

## Features

- **Progressive Listening & Reader**: Sentence-aware chunking starts playback quickly while buffering upcoming segments in the background. Hover any paragraph to **Play from here**, click sentences to select, or highlight any text to read a passage on demand.
- **16 Neural Voices Across 7 Locales**: Multilingual American, British, Brazilian Portuguese, Spanish, French, and German voices with instant previews and favorites.
- **3-Voice Comparison Lab**: Audition three voices side by side on the same passage with interactive waveforms, seamless A/B/C position switching, ratings, notes, and individual or ZIP downloads.
- **Multi-Format Document Import**: Parse PDF, EPUB, DOCX, Markdown, HTML, and TXT files directly in the browser with automatic chapter detection and academic text normalization.
- **MP3 & WAV Audio Export**: Export complete documents, individual chapters, segments, or chapter ZIP bundles in MP3 (128–320 kbps) or 16-bit WAV, reusing locally cached segments.
- **Browser-Local Persistence**: Documents, bookmarks, preferences, and synthesized audio segments are cached locally in IndexedDB.

## Local Development

Requires **Node.js 20+**.

```bash
npm install
npm run dev
```

Open `http://localhost:3000`.

### Scripts

- `npm run dev` — Start the local Vite + Express development server on port 3000
- `npm run build` — Build the production frontend into `dist/`
- `npm run lint` — Run TypeScript type checking (`tsc --noEmit`)
- `npm test` — Run unit tests

## Deploying to Vercel

This repository is pre-configured for zero-config deployment on **Vercel** using `vercel.json` and Node.js Serverless Functions in `api/`:

- `api/tts/edge/status.ts` → `GET /api/tts/edge/status`
- `api/tts/edge.ts` → `POST /api/tts/edge`

### Steps

1. Push this repository to GitHub.
2. In the [Vercel Dashboard](https://vercel.com/new), click **Add New… → Project** and import your GitHub repository.
3. Leave the default settings (`Framework Preset: Vite`, `Build Command: npm run build`, `Output Directory: dist`). No environment variables are required.
4. Click **Deploy**.
