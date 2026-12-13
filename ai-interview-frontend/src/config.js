// All tunable values live here, so we change them in one place only.

// ---- Backend ----
export const BACKEND_URL = "http://localhost:8000";

// ---- Gemini Live ----
export const MODEL = "gemini-4-live";
export const VOICE = "Charon";
export const API_VERSION = "v1beta";

// ---- Interview rules ----
export const TOTAL_QUESTIONS = 10;
export const RESUME_QUESTIONS = 6; // Q1-6 use resume, the rest use the role

// ---- Voice activity detection (handled by Gemini's native VAD) ----
export const SILENCE_TIMEOUT_MS = 15000;
export const START_OF_SPEECH_SENSITIVITY = "START_SENSITIVITY_LOW"; // ignore speaker echo
export const END_OF_SPEECH_SENSITIVITY = "END_SENSITIVITY_HIGH"; // reply quickly after answer
export const SILENCE_DURATION_MS = 1200; // let the candidate pause to breathe mid-answer

// ---- Browser storage ----
export const SESSION_KEY = "interviewSession";
