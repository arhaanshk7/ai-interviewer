import "./JarvisCore.css";

function JarvisCore({ isSpeaking = false }) {
  return (
    <div
      className={`jarvis-core ${isSpeaking ? "is-speaking" : "is-idle"}`}
      role="img"
      aria-label={
        isSpeaking
          ? "AI interviewer core, speaking"
          : "AI interviewer core, standing by"
      }
    >
      <div className="jarvis-halo" aria-hidden="true" />

      <div className="jarvis-ticks" aria-hidden="true" />

      <div className="jarvis-ring ring-1" aria-hidden="true" />
      <div className="jarvis-ring ring-2" aria-hidden="true" />
      <div className="jarvis-ring ring-3" aria-hidden="true" />
      <div className="jarvis-ring ring-4" aria-hidden="true" />

      <div className="jarvis-wave wave-1" aria-hidden="true" />
      <div className="jarvis-wave wave-2" aria-hidden="true" />
      <div className="jarvis-wave wave-3" aria-hidden="true" />

      <div className="jarvis-orb" aria-hidden="true" />

      <div className="jarvis-status" aria-hidden="true">
        {isSpeaking ? "AI Speaking" : "AI Standby"}
      </div>
    </div>
  );
}

export default JarvisCore;
