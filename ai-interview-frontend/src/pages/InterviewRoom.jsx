// The interview screen. It is "dumb": it reads values from the hook and shows
// them. All Gemini, audio, and timing logic lives in useGeminiInterview.

import { useEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import JarvisCore from "../JarvisCore";
import useGeminiInterview from "../hooks/useGeminiInterview";
import { SESSION_KEY } from "../config";
import "./InterviewRoom.css";

// Rebuild the session after a page refresh (it was saved by the hook).
function readStoredSession() {
  try {
    return JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null");
  } catch {
    return null;
  }
}

function InterviewRoom() {
  const location = useLocation();
  const navigate = useNavigate();

  const stored = readStoredSession();
  const session = location.state || stored;

  // Only count saved progress if it belongs to THIS session.
  const savedForSession =
    stored && stored.sessionId === session?.sessionId ? stored : null;

  const {
    status,
    resumeText,
    questionCount,
    isAiSpeaking,
    completed,
    connectionError,
    start,
  } = useGeminiInterview(session);

  // When the interview finishes, go back to the dashboard.
  useEffect(() => {
    if (!completed) return;

    const timer = setTimeout(
      () => navigate("/dashboard", { replace: true }),
      2000
    );

    return () => clearTimeout(timer);
  }, [completed, navigate]);

  // No session at all: show a friendly message.
  if (!session) {
    return (
      <div className="interview-room">
        <div className="relative z-10 flex min-h-full items-center justify-center px-5">
          <div className="w-full max-w-sm rounded-2xl border border-cyan-400/15 bg-white/5 p-8 text-center">
            <p className="text-sm font-medium text-cyan-50">
              Interview session not found.
            </p>
            <p className="mt-2 text-xs text-cyan-200/50">
              Please start a new interview from the dashboard.
            </p>
          </div>
        </div>
      </div>
    );
  }

  const interviewActive = status === "Connected";

  const isError = connectionError;

  // What the main button says.
  let buttonLabel = "Start Interview";
  if (savedForSession?.questionCount || savedForSession?.handle)
    buttonLabel = "Reconnect";
  if (isError) buttonLabel = "Reconnect";
  if (status === "Connecting...") buttonLabel = "Starting...";
  if (interviewActive) buttonLabel = "Interview in Progress";
  if (completed) buttonLabel = "Interview Complete";

  const buttonDisabled =
    completed ||
    status === "Connecting..." ||
    interviewActive ||
    !resumeText;

  const showStatus =
    status !== "Not connected" &&
    status !== "Connecting..." &&
    status !== "Connected" &&
    !completed;

  const statusLabel = completed
    ? "Interview Complete"
    : isAiSpeaking
      ? "AI Speaking"
      : status === "Connecting..."
        ? "Connecting"
        : interviewActive
          ? "Listening"
          : "AI Standby";

  const statusDot = isAiSpeaking
    ? "bg-cyan-300 shadow-[0_0_12px_#22d3ee]"
    : interviewActive
      ? "bg-cyan-400/80 shadow-[0_0_8px_rgba(34,211,238,0.6)]"
      : "bg-slate-500";

  const progressPercent = Math.min(100, (questionCount / 10) * 100);

  return (
    <div className="interview-room">
      <div className="relative z-10 mx-auto flex h-full w-full max-w-2xl flex-col items-center justify-start px-5 py-4 text-center sm:justify-center sm:py-5">
        <header>
          <p className="text-[10px] font-medium uppercase tracking-[0.4em] text-cyan-300/55">
            AI Interview System
          </p>

          <h1 className="mt-3 text-2xl font-semibold tracking-tight text-white sm:text-3xl">
            {session.role}
          </h1>
        </header>

        <div className="mt-4 flex items-center gap-2.5 text-[10px] font-medium uppercase tracking-[0.32em] text-cyan-100/70">
          <span className={`h-1.5 w-1.5 rounded-full ${statusDot}`} />
          {statusLabel}
        </div>

        <div className="my-3 w-full max-w-[360px] sm:my-4 sm:max-w-[400px]">
          <JarvisCore isSpeaking={isAiSpeaking} />
        </div>

        <div className="w-full max-w-md">
          <div className="mb-2 flex items-end justify-between text-[10px] uppercase tracking-[0.28em] text-cyan-200/55">
            <span>Question {String(questionCount).padStart(2, "0")} / 10</span>
            <span>
              {completed ? "Complete" : interviewActive ? "Live" : "Ready"}
            </span>
          </div>

          <div className="h-px w-full overflow-hidden bg-cyan-400/10">
            <div
              className="h-px bg-gradient-to-r from-cyan-400/60 to-cyan-200/90 transition-all duration-500"
              style={{ width: `${progressPercent}%` }}
            />
          </div>
        </div>

        <button
          onClick={start}
          disabled={buttonDisabled}
          className="mt-4 sm:mt-6 w-full max-w-md rounded-full border border-cyan-400/20 bg-cyan-400/5 px-6 py-4 text-xs font-semibold uppercase tracking-[0.28em] text-cyan-100 shadow-[0_0_24px_rgba(34,211,238,0.08)] transition duration-300 hover:border-cyan-300/50 hover:bg-cyan-400/10 hover:shadow-[0_0_36px_rgba(34,211,238,0.16)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          {buttonLabel}
        </button>

        {showStatus && (
          <p className="mt-2 text-[11px] tracking-wide text-cyan-200/45">
            {status}
          </p>
        )}
      </div>
    </div>
  );
}

export default InterviewRoom;
