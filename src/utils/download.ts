import { isAppleTouchDevice } from '../engines/iosAudioSession';

export interface ReadyDownloadFile {
  url: string;
  filename: string;
  mime: string;
  sizeBytes: number;
  blob: Blob;
}

/**
 * Safely wraps a Uint8Array or Blob into a downloadable object URL without
 * byteOffset slicing bugs. Caller owns revoking `url` when replacing or dismissing.
 */
export function createDownloadableFile(
  bytesOrBlob: Uint8Array | Blob,
  mime: string,
  filename: string
): ReadyDownloadFile {
  let blob: Blob;
  if (bytesOrBlob instanceof Blob) {
    blob = bytesOrBlob.type ? bytesOrBlob : new Blob([bytesOrBlob], { type: mime });
  } else {
    const copy = new Uint8Array(bytesOrBlob.byteLength);
    copy.set(bytesOrBlob);
    blob = new Blob([copy], { type: mime });
  }
  const url = URL.createObjectURL(blob);
  return {
    url,
    filename,
    mime,
    sizeBytes: blob.size,
    blob,
  };
}

/**
 * Triggers a cross-platform browser download using a DOM-attached <a> element.
 * Appending to document.body is required for iOS Safari and Firefox.
 * Does NOT revoke the blob URL prematurely so iOS Safari's download prompt
 * stays valid even if the user confirms several seconds later.
 */
export function triggerAnchorDownload(file: ReadyDownloadFile): void {
  if (typeof document === 'undefined') return;
  const a = document.createElement('a');
  a.href = file.url;
  a.download = file.filename;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    setTimeout(() => {
      a.remove();
    }, 1000);
  }
}

/**
 * Checks whether the current browser supports sharing this audio/zip file via
 * the native OS Share Sheet (e.g. "Save to Files" / AirDrop on iPhone 15 Pro).
 */
export function canShareDownloadFile(file: ReadyDownloadFile): boolean {
  if (typeof navigator === 'undefined' || typeof File === 'undefined') return false;
  if (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') {
    return false;
  }
  try {
    const shareFile = new File([file.blob], file.filename, { type: file.mime });
    return navigator.canShare({ files: [shareFile] });
  } catch {
    return false;
  }
}

/**
 * Invokes the native OS Share Sheet (iPhone "Save to Files", AirDrop, Messages, etc.).
 * Returns true if shared, false if cancelled or unsupported.
 */
export async function shareDownloadFile(file: ReadyDownloadFile): Promise<boolean> {
  if (!canShareDownloadFile(file)) return false;
  try {
    const shareFile = new File([file.blob], file.filename, { type: file.mime });
    await navigator.share({
      files: [shareFile],
      title: file.filename,
    });
    return true;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return false;
    }
    return false;
  }
}

export function shouldHighlightManualSaveBar(): boolean {
  return isAppleTouchDevice();
}

/**
 * Desktop browsers and Android Chrome handle programmatic anchor downloads cleanly.
 * On iPhone/iPad Safari, programmatic `a.click()` on an audio blob after async
 * synthesis is either blocked or hijacks the tab into QuickTime; presenting the
 * fresh-gesture "Save to Files / Share" & "Download" bar gives a reliable 1-tap save.
 */
export function shouldAutoTriggerAnchorDownload(
  userAgent?: string,
  platform?: string,
  maxTouchPoints?: number
): boolean {
  return !isAppleTouchDevice(userAgent, platform, maxTouchPoints);
}
