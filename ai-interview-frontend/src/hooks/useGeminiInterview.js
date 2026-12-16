import { useEffect, useRef, useState } from "react";
import { GoogleGenAI } from "@google/genai";
import {
  BACKEND_URL,
  MODEL,
  VOICE,
  API_VERSION,
  TOTAL_QUESTIONS,
  RESUME_QUESTIONS,
  SESSION_KEY,
  SILENCE_TIMEOUT_MS,
  START_OF_SPEECH_SENSITIVITY,
  END_OF_SPEECH_SENSITIVITY,
  SILENCE_DURATION_MS,
} from "../config";
import {
  startMicrophone,
  playAudio,
  stopPlayback,
  isPlaying,
  floatToBase64PCM,
  closeAudio,
} from "../lib/audio";

const TOOLS = {
  functionDeclarations: [
    {
      name: "record_question",
      behavior: "NON_BLOCKING",
      description:
        "Call this right before asking any interview question, including follow-ups. Pass the question number and the exact text you will speak.",
      parameters: {
        type: "OBJECT",
        properties: {
          question_number: {
            type: "INTEGER",
            description: "The question number, 1 to 10.",
          },
          question_text: {
            type: "STRING",
            description: "The exact question text you are about to speak.",
          },
        },
      },
    },
    {
      name: "end_interview",
      behavior: "NON_BLOCKING",
      description:
        "Call this only after the final closing statement. Never before question 10.",
      parameters: { type: "OBJECT", properties: {} },
    },
  ],
};

function buildInstruction(role, resume) {
  return `You are a professional human technical interviewer conducting a live voice interview.
Job role: ${role}
Candidate's resume:
${resume}
Rules:
- Begin speaking with question 1 directly. You may add a short one-sentence greeting in the SAME turn (greet the candidate by name if the resume includes it, and mention you are Jarvis, their AI interviewer), but never make a separate greeting-only turn and never wait for the candidate before asking question 1.
- Ask exactly 10 questions in total. Follow-ups also count.
- Call record_question immediately before speaking EVERY question. Pass question_number (1-10) and question_text (the exact words you will speak). Every question counts toward the limit.
- Never ask the same question twice, and never repeat or rephrase a question unless the candidate asks you to repeat it.
- Questions 1-6 must come from specific resume details. Questions 7-10 must be about the role and technical fundamentals.
- Ask only ONE question per turn.
- If the candidate asks you to repeat, repeat the same question exactly. Do not call record_question.
- After each answer, briefly evaluate it: "correct", "partially correct", or "not correct" with one short reason. No numeric scores.
- Whenever you call record_question, you MUST immediately speak the evaluation and that exact question out loud in the very same turn—never end a turn silently after calling record_question.
- If the candidate is silent, the app sends you a silence notice. Do not call it wrong; say you are moving on and ask a NEW question.
- After question 10 is answered, evaluate it, give a short closing statement ending with "This concludes our interview.", then call end_interview.`;
}

function questionGuidance(number, category, afterSilence) {
  if (number === TOTAL_QUESTIONS) {
    return `This is question ${number} of ${TOTAL_QUESTIONS}. Ask it now. After the answer, briefly evaluate it, give a short closing statement ending with "This concludes our interview.", then call end_interview.`;
  }

  if (afterSilence) {
    return `The candidate did not answer the previous question, so do not call it wrong. Briefly say you are moving on, then ask question ${number} of ${TOTAL_QUESTIONS} about a different point. Category: ${category}. Do not repeat any earlier question.`;
  }

  if (number === 1) {
    return `Ask question 1 of ${TOTAL_QUESTIONS}. Category: ${category}. Ask exactly one question, then wait.`;
  }

  return `Before asking, briefly evaluate the previous answer (correct, partially correct, or not correct with one short reason). Then ask question ${number} of ${TOTAL_QUESTIONS}. Category: ${category}. Ask exactly one question, then wait.`;
}

function wordOverlap(a, b) {
  const toSet = (text) => new Set((text.toLowerCase().match(/[a-z0-9]+/g) || []));
  const setA = toSet(a);
  const setB = toSet(b);

  if (!setA.size || !setB.size) return 0;

  let common = 0;
  for (const word of setA) if (setB.has(word)) common += 1;

  return common / (setA.size + setB.size - common);
}

function questionWasSpoken(transcript, questionText) {
  if (!transcript) return false;
  if (!questionText) return /\?/.test(transcript) && transcript.trim().length > 20;

  const toTokens = (text) => (text.toLowerCase().match(/[a-z0-9]+/g) || []);
  const qTokens = toTokens(questionText);
  const tSet = new Set(toTokens(transcript));
  if (!qTokens.length) return false;

  let hits = 0;
  for (const token of qTokens) if (tSet.has(token)) hits += 1;
  return hits / qTokens.length >= 0.55;
}

function makeToolResponse(call, payload, scheduling = "SILENT") {
  return {
    id: call.id,
    name: call.name,
    response: payload,
    scheduling,
  };
}

function friendlyCloseMessage(code) {
  if (code === 1008) return "Session expired. Please reconnect.";
  if (code === 1011) return "Server error. Please reconnect.";
  if (code === 1007) return "Connection rejected. Please reconnect.";
  return "Connection lost. Please reconnect.";
}

function readSaved(sessionId) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null");
    return saved && saved.sessionId === sessionId ? saved : null;
  } catch {
    return null;
  }
}

function useGeminiInterview(session) {
  const [saved] = useState(() => readSaved(session?.sessionId));

  const [status, setStatus] = useState("Not connected");
  const [resumeText, setResumeText] = useState("");
  const [questionCount, setQuestionCount] = useState(saved?.questionCount || 0);
  const [isAiSpeaking, setIsAiSpeaking] = useState(false);
  const [completed, setCompleted] = useState(false);
  const [connectionError, setConnectionError] = useState(false);

  const sessionRef = useRef(null);
  const countRef = useRef(saved?.questionCount || 0);
  const handleRef = useRef(saved?.handle || null);
  const connectIdRef = useRef(0);
  const isConnectingRef = useRef(false);
  const playbackEndedAtRef = useRef(0);
  const loudChunksRef = useRef(0);

  const flow = useRef({
    turnId: 0,
    questionOpen: false,
    awaitingQuestionAudio: false,
    questionAudioStarted: false,
    questionSpoken: false,
    lastQuestionAnswered: false,
    repeatRequested: false,
    silencePromptPending: false,
    silenceNudgeQuestion: null,
    endRequested: false,
    finished: false,
    silenceTimer: null,
    audioWatchdog: null,
    audioNudgeCount: 0,
    currentQuestionText: "",
    outputTranscript: "",
  }).current;

  function persist() {
    if (!session) return;

    sessionStorage.setItem(
      SESSION_KEY,
      JSON.stringify({
        sessionId: session.sessionId,
        sessionToken: session.sessionToken,
        role: session.role,
        questionCount: countRef.current,
        handle: handleRef.current,
      })
    );
  }

  useEffect(() => {
    if (!session?.sessionId) return;

    let cancelled = false;

    (async () => {
      try {
        const res = await fetch(`${BACKEND_URL}/interview/${session.sessionId}`);
        if (!res.ok) throw new Error("Could not load session");
        const data = await res.json();
        if (!cancelled) setResumeText(data.resumeText);
      } catch {
        if (!cancelled) setStatus("Could not load resume.");
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [session?.sessionId]);

  useEffect(() => {
    return () => {
      clearAudioWatchdog();
      clearSilenceTimer();
      const live = sessionRef.current;
      sessionRef.current = null;
      if (live) live.close();
      closeAudio();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function clearSilenceTimer() {
    if (flow.silenceTimer) {
      clearTimeout(flow.silenceTimer);
      flow.silenceTimer = null;
    }
  }

  function clearAudioWatchdog() {
    if (flow.audioWatchdog) {
      clearTimeout(flow.audioWatchdog);
      flow.audioWatchdog = null;
    }
  }

  function invalidateTurn() {
    flow.turnId += 1;
    clearSilenceTimer();
  }

  function markLastAnsweredIfDone() {
    if (countRef.current >= TOTAL_QUESTIONS) flow.lastQuestionAnswered = true;
  }

  function startSilenceTimer(turn) {
    clearSilenceTimer();

    if (flow.endRequested || flow.finished || flow.silencePromptPending) return;
    if (!flow.questionOpen || flow.awaitingQuestionAudio) return;
    if (isPlaying()) return;

    flow.silenceTimer = setTimeout(() => {
      flow.silenceTimer = null;

      const live = sessionRef.current;
      if (turn !== flow.turnId || !live) return;
      if (flow.finished || flow.endRequested || flow.silencePromptPending) return;
      if (!flow.questionOpen || flow.awaitingQuestionAudio || isPlaying()) return;

      flow.questionOpen = false;
      flow.repeatRequested = false;
      markLastAnsweredIfDone();
      flow.silencePromptPending = true;

      const allDone = countRef.current >= TOTAL_QUESTIONS;

      if (!allDone) flow.silenceNudgeQuestion = countRef.current + 1;

      const message = allDone
        ? "The candidate has been silent for 15 seconds. Treat this as no answer. All 10 questions are done, so give a short polite closing statement ending with the exact sentence: 'This concludes our interview.' Then call the end_interview tool."
        : "The candidate has been silent for 15 seconds and gave no answer. Do NOT repeat or rephrase the question you just asked. Briefly say 'Okay, let's move on', call record_question, then ask a completely NEW question about a different point.";

      try {
        live.sendRealtimeInput({ text: message });
      } catch {
        flow.silencePromptPending = false;
      }
    }, SILENCE_TIMEOUT_MS);
  }

  function nudgeSilentQuestion(number) {
    const live = sessionRef.current;
    if (!live || flow.finished || flow.endRequested) return false;
    if (!flow.awaitingQuestionAudio || countRef.current !== number) return false;
    if (flow.audioNudgeCount >= 2) return false;

    flow.audioNudgeCount += 1;
    try {
      live.sendRealtimeInput({
        text:
          "You recorded the question silently without speaking. Ask question " +
          number +
          " out loud now. Do not call record_question again.",
      });
      return true;
    } catch (error) {
      console.warn("Silent question nudge failed:", error);
      return false;
    }
  }

  function nudgeIncompleteQuestion(number) {
    const live = sessionRef.current;
    if (!live || flow.finished || flow.endRequested) return false;
    if (!flow.awaitingQuestionAudio || countRef.current !== number) return false;
    if (flow.audioNudgeCount >= 2) return false;

    flow.audioNudgeCount += 1;
    const questionText = flow.currentQuestionText || `question ${number}`;
    try {
      live.sendRealtimeInput({
        text:
          "You stopped mid-way and did not finish asking the question. Ask question " +
          number +
          " now: " +
          questionText +
          " Do not evaluate the candidate, do not repeat the intro, and do not call record_question again.",
      });
      return true;
    } catch (error) {
      console.warn("Incomplete question nudge failed:", error);
      return false;
    }
  }

  function armAudioWatchdog(number) {
    clearAudioWatchdog();
    flow.audioWatchdog = setTimeout(() => {
      flow.audioWatchdog = null;
      if (!flow.awaitingQuestionAudio || countRef.current !== number) return;
      if (flow.questionAudioStarted && !flow.questionSpoken) {
        nudgeIncompleteQuestion(number);
      } else {
        nudgeSilentQuestion(number);
      }
      if (flow.awaitingQuestionAudio && !flow.finished && !flow.endRequested) {
        armAudioWatchdog(number);
      }
    }, 2500);
  }

  function playbackEnded() {
    playbackEndedAtRef.current = Date.now();
    setIsAiSpeaking(false);

    if (!flow.endRequested && !flow.finished && !isPlaying()) {
      startSilenceTimer(flow.turnId);
    }
  }

  function markQuestionSpoken() {
    if (!flow.awaitingQuestionAudio || flow.questionSpoken) return;
    flow.questionSpoken = true;
    flow.awaitingQuestionAudio = false;
    flow.audioNudgeCount = 0;
    clearAudioWatchdog();
  }

  function scheduleFinish() {
    let attempts = 0;

    const check = () => {
      if (flow.finished) return;
      const busy = isPlaying() || flow.awaitingQuestionAudio;
      if (busy && attempts < 60) {
        attempts += 1;
        setTimeout(check, 500);
        return;
      }
      finish();
    };

    setTimeout(check, 1000);
  }

  function finish() {
    if (flow.finished) return;
    flow.finished = true;

    clearAudioWatchdog();
    clearSilenceTimer();
    sessionStorage.removeItem(SESSION_KEY);

    const live = sessionRef.current;
    sessionRef.current = null;
    if (live) live.close();

    closeAudio();
    setIsAiSpeaking(false);
    setCompleted(true);
    setConnectionError(false);
    setStatus("Interview complete.");
  }

  function onMicChunk(chunk) {
    const live = sessionRef.current;
    if (!live || flow.finished || flow.endRequested) return;

    const echoTail = Date.now() - playbackEndedAtRef.current < 600;
    let payload = new Float32Array(chunk.length);

    if (!isPlaying() && !echoTail) {
      let sum = 0;
      for (let i = 0; i < chunk.length; i++) sum += chunk[i] * chunk[i];
      const rms = Math.sqrt(sum / chunk.length);

      if (rms >= 0.018) {
        loudChunksRef.current = Math.min(loudChunksRef.current + 1, 5);
      } else {
        loudChunksRef.current = Math.max(loudChunksRef.current - 1, 0);
      }

      if (loudChunksRef.current >= 2) payload = chunk;
    } else {
      loudChunksRef.current = 0;
    }

    live.sendRealtimeInput({
      audio: {
        data: floatToBase64PCM(payload),
        mimeType: "audio/pcm;rate=16000",
      },
    });
  }

  function handleToolCalls(calls) {
    const live = sessionRef.current;
    const responses = [];

    for (const call of calls) {
      if (call.name === "end_interview") {
        if (countRef.current >= TOTAL_QUESTIONS && flow.lastQuestionAnswered) {
          flow.endRequested = true;
          clearAudioWatchdog();
          clearSilenceTimer();
          responses.push(
            makeToolResponse(call, {
              status: "ok",
              message: "The interview is complete.",
            })
          );
          scheduleFinish();
        } else {
          responses.push(
            makeToolResponse(call, {
              status: "precondition_failed",
              message:
                "The interview is not complete yet. Wait for the candidate to answer question 10, then finish.",
            })
          );
        }
        continue;
      }

      if (call.name !== "record_question") continue;

      const args = call.args || {};
      const hasNumber =
        args.question_number !== undefined &&
        args.question_number !== null &&
        args.question_number !== "";
      const questionNumber = hasNumber ? Number(args.question_number) : NaN;
      const questionText = String(args.question_text || "").trim();

      if (flow.repeatRequested) {
        responses.push(
          makeToolResponse(
            call,
            {
              status: "repeat_requested",
              message: "Repeat the current question exactly. Do not record a new one.",
            },
            "WHEN_IDLE"
          )
        );
        continue;
      }

      if (flow.questionOpen) {
        responses.push(
          makeToolResponse(call, {
            status: "duplicate",
            message: "A question is already open. Wait for the answer first.",
          })
        );
        continue;
      }

      if (!Number.isNaN(questionNumber) && questionNumber <= countRef.current) {
        responses.push(
          makeToolResponse(call, {
            status: "duplicate",
            message: "That question number was already used. Ask a new question.",
          })
        );
        continue;
      }

      if (
        questionText &&
        flow.currentQuestionText &&
        wordOverlap(questionText, flow.currentQuestionText) > 0.7
      ) {
        responses.push(
          makeToolResponse(call, {
            status: "duplicate",
            message: "That is basically the same question. Ask a different one.",
          })
        );
        continue;
      }

      if (countRef.current >= TOTAL_QUESTIONS) {
        responses.push(
          makeToolResponse(call, {
            status: "limit_reached",
            message:
              "All 10 questions are complete. Give a closing statement, then call end_interview.",
          })
        );
        continue;
      }

      countRef.current += 1;
      const number = countRef.current;
      const category = number <= RESUME_QUESTIONS ? "resume" : "role";

      flow.questionOpen = true;
      flow.awaitingQuestionAudio = true;
      flow.questionAudioStarted = false;
      flow.questionSpoken = false;
      flow.lastQuestionAnswered = false;
      flow.repeatRequested = false;
      flow.silencePromptPending = false;
      flow.audioNudgeCount = 0;
      flow.outputTranscript = "";
      if (questionText) flow.currentQuestionText = questionText;
      invalidateTurn();

      setQuestionCount(number);
      persist();

      const afterSilence = flow.silenceNudgeQuestion === number;
      flow.silenceNudgeQuestion = null;

      armAudioWatchdog(number);

      responses.push(
        makeToolResponse(
          call,
          {
            status: "ok",
            number,
            category,
            guidance: questionGuidance(number, category, afterSilence),
          },
          number === 1 ? "WHEN_IDLE" : "SILENT"
        )
      );
    }

    if (responses.length && live) {
      live.sendToolResponse({ functionResponses: responses });
    }
  }

  function handleMessage(message) {
    const update = message.sessionResumptionUpdate;
    if (update?.resumable && update.newHandle) {
      handleRef.current = update.newHandle;
      persist();
    }

    const inputText = message.serverContent?.inputTranscription?.text;
    if (inputText && inputText.trim()) {
      const sincePlaybackEnded = Date.now() - playbackEndedAtRef.current;
      const echoTailWindow = isPlaying() || sincePlaybackEnded < 600;

      if (!echoTailWindow) {
        if (/repeat|say (that|it) again|one more time/i.test(inputText)) {
          clearSilenceTimer();
          flow.silencePromptPending = false;
          flow.silenceNudgeQuestion = null;
          flow.repeatRequested = true;
        } else if (
          flow.questionOpen &&
          !flow.awaitingQuestionAudio &&
          flow.questionSpoken
        ) {
          clearSilenceTimer();
          flow.silencePromptPending = false;
          flow.silenceNudgeQuestion = null;
          flow.questionOpen = false;
          markLastAnsweredIfDone();
        }
      }
    }

    const outputText = message.serverContent?.outputTranscription?.text;
    if (outputText && outputText.trim()) {
      flow.outputTranscript = `${flow.outputTranscript} ${outputText}`.trim();
      if (
        flow.awaitingQuestionAudio &&
        flow.questionAudioStarted &&
        questionWasSpoken(flow.outputTranscript, flow.currentQuestionText)
      ) {
        markQuestionSpoken();
      }
    }

    if (message.serverContent?.interrupted) {
      stopPlayback();
      playbackEndedAtRef.current = Date.now();
      setIsAiSpeaking(false);
      clearSilenceTimer();
    }

    const calls = message.toolCall?.functionCalls;
    if (calls) handleToolCalls(calls);

    const parts = message.serverContent?.modelTurn?.parts;
    if (parts) {
      for (const part of parts) {
        if (part.text && flow.awaitingQuestionAudio) {
          flow.outputTranscript = `${flow.outputTranscript} ${part.text}`.trim();
        }
        if (part.inlineData?.data) {
          clearSilenceTimer();
          if (flow.awaitingQuestionAudio) {
            flow.questionAudioStarted = true;
            clearAudioWatchdog();
            if (questionWasSpoken(flow.outputTranscript, flow.currentQuestionText)) {
              markQuestionSpoken();
            }
          }
          setIsAiSpeaking(true);
          playAudio(part.inlineData.data, playbackEnded);
        }
      }
    }

    if (message.serverContent?.turnComplete) {
      flow.repeatRequested = false;
      if (flow.awaitingQuestionAudio && !flow.finished && !flow.endRequested) {
        clearAudioWatchdog();
        clearSilenceTimer();

        const spoke = questionWasSpoken(flow.outputTranscript, flow.currentQuestionText);
        const noTranscript = !flow.outputTranscript.trim();
        if (spoke || (flow.questionAudioStarted && noTranscript)) {
          markQuestionSpoken();
        } else if (flow.questionAudioStarted) {
          nudgeIncompleteQuestion(countRef.current);
          if (flow.awaitingQuestionAudio && !flow.finished && !flow.endRequested) {
            armAudioWatchdog(countRef.current);
          }
          return;
        } else {
          nudgeSilentQuestion(countRef.current);
          if (flow.awaitingQuestionAudio && !flow.finished && !flow.endRequested) {
            armAudioWatchdog(countRef.current);
          }
          return;
        }
      }

      if (!flow.awaitingQuestionAudio && !flow.endRequested && !flow.finished && !isPlaying()) {
        startSilenceTimer(flow.turnId);
      }
    }
  }

  async function start() {
    if (isConnectingRef.current) return;
    isConnectingRef.current = true;

    try {
      if (!session?.sessionToken) {
        setStatus("Session token not found.");
        return;
      }

      if (!resumeText) {
        setStatus("Resume not loaded yet. Please wait a moment.");
        return;
      }

      const previous = sessionRef.current;
      sessionRef.current = null;
      if (previous) previous.close();
      closeAudio();

      setStatus("Connecting...");
      setConnectionError(false);
      const connectId = connectIdRef.current + 1;
      connectIdRef.current = connectId;
      flow.finished = false;
      flow.endRequested = false;
      flow.questionOpen = false;
      flow.awaitingQuestionAudio = false;
      flow.questionAudioStarted = false;
      flow.questionSpoken = false;
      flow.lastQuestionAnswered = false;
      flow.repeatRequested = false;
      flow.silencePromptPending = false;
      flow.silenceNudgeQuestion = null;
      flow.audioNudgeCount = 0;
      flow.currentQuestionText = "";
      flow.outputTranscript = "";
      playbackEndedAtRef.current = 0;
      loudChunksRef.current = 0;
      clearAudioWatchdog();
      clearSilenceTimer();

      const ai = new GoogleGenAI({
        apiKey: session.sessionToken,
        httpOptions: { apiVersion: API_VERSION },
      });

      const connectArgs = {
        model: MODEL,
        config: {
          responseModalities: ["AUDIO"],
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: VOICE } },
          },
          systemInstruction: buildInstruction(session.role, resumeText),
          tools: [TOOLS],
          realtimeInputConfig: {
            automaticActivityDetection: {
              startOfSpeechSensitivity: START_OF_SPEECH_SENSITIVITY,
              endOfSpeechSensitivity: END_OF_SPEECH_SENSITIVITY,
              silenceDurationMs: SILENCE_DURATION_MS,
            },
          },
        },
        callbacks: {
          onopen: () => {
            if (connectId !== connectIdRef.current) return;
            setConnectionError(false);
            setStatus("Connected");
          },
          onmessage: (message) => {
            if (connectId !== connectIdRef.current) return;
            handleMessage(message);
          },
          onerror: (event) => {
            if (connectId !== connectIdRef.current) return;
            console.error("Gemini live error:", event?.error || event);
            if (!flow.finished && !flow.endRequested) {
              setConnectionError(true);
              setStatus("Connection error. Please reconnect.");
            }
          },
          onclose: (event) => {
            if (connectId !== connectIdRef.current) return;
            const code = event?.code;
            const reason = event?.reason || "";
            console.warn("Gemini live connection closed:", code, reason);
            if (flow.finished) return;
            if (flow.endRequested) {
              scheduleFinish();
              return;
            }
            setConnectionError(true);
            setStatus(friendlyCloseMessage(code));
          },
        },
      };

      if (handleRef.current) {
        connectArgs.config.sessionResumption = { handle: handleRef.current };
      }

      let live;

      try {
        live = await ai.live.connect(connectArgs);
      } catch (error) {
        if (!handleRef.current) {
          console.error("Connection failed:", error);
          setConnectionError(true);
          setStatus("Connection failed. Please reconnect.");
          closeAudio();
          return;
        }

        console.warn("Resume failed, starting fresh:", error);
        handleRef.current = null;
        countRef.current = 0;
        flow.currentQuestionText = "";
        setQuestionCount(0);
        persist();
        delete connectArgs.config.sessionResumption;

        live = await ai.live.connect(connectArgs);
      }

      sessionRef.current = live;

      try {
        await startMicrophone(onMicChunk);
      } catch (error) {
        console.error("Microphone failed:", error);
        setStatus("Microphone permission is required.");
        live.close();
        sessionRef.current = null;
        return;
      }

      const resumed = Boolean(connectArgs.config.sessionResumption?.handle);
      live.sendRealtimeInput({
        text: resumed
          ? "Connection restored. Continue the interview from where you left off. Do not repeat any question already asked."
          : "Start the interview now by asking your first interview question. You may add a brief one-sentence greeting in the same turn, but do not pause for the candidate first. Call record_question, then ask question 1.",
      });
    } finally {
      isConnectingRef.current = false;
    }
  }

  return {
    status,
    resumeText,
    questionCount,
    isAiSpeaking,
    completed,
    connectionError,
    start,
  };
}

export default useGeminiInterview;
