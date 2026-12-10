import {
  loadAudioTranscript, loadYouTubeTranscript, type LoadedDocument, type OmegaSpeechProvider, type WebPageFetch
} from "@omega/core";

/** Load a video's English captions as one document per minute, each line prefixed with its time. */
export async function loadVideo(urlOrId: string, fetch: WebPageFetch = globalThis.fetch): Promise<LoadedDocument[]> {
  return loadYouTubeTranscript(urlOrId, { fetch, languages: ["en"], chunkSeconds: 60, timeoutMs: 10_000 }); // (1)
}

/** Transcribe a recording through your speech provider; segment timestamps are kept when the provider returns them. */
export async function loadRecording(bytes: Uint8Array, speech: OmegaSpeechProvider): Promise<LoadedDocument[]> {
  return loadAudioTranscript(bytes, { speech, filename: "standup.mp3", language: "en", source: "standup" }); // (1)
}

/** Print one line per document: its source, then the first line of its text. */
export async function main(video: string, speech: OmegaSpeechProvider, bytes: Uint8Array, fetch?: WebPageFetch) {
  const docs = [...await loadVideo(video, fetch), ...await loadRecording(bytes, speech)];
  for (const doc of docs) console.log(`${String(doc.metadata.source)}: ${doc.pageContent.split("\n")[0]}`);
  return docs;
}
