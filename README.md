# Amer Karim — Video Library

Search inside the spoken words of your videos.

- Upload a video (or audio) file: the browser extracts the audio and the server transcribes it.
- Or paste a direct link to a video/audio file and the provider fetches it.
- Every transcript is searchable with timestamps; click a line to jump to that moment.
- Everything you add stays in this browser (IndexedDB). Nothing is uploaded anywhere except the audio that goes for transcription.

Server: `/api/transcribe` proxies speech-to-text and keeps the API key server-side (`GROQ_API_KEY`).
