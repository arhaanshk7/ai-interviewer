import { useLocation, useNavigate } from "react-router-dom";
import { useEffect, useRef, useState } from "react";
import { GoogleGenAI } from "@google/genai";
import JarvisCore from "../JarvisCore";
import "./InterviewRoom.css";

// Gemini calls this before every question so the app can count it.
const interviewTools = {
  functionDeclarations: [
    {
      name: "record_question",
      behavior: "BLOCKING",
      description:
        "Call this right before asking any interview question, including follow-up questions. Every question counts toward the 10-question limit. Wait for the response before speaking the question.",
      parameters: {
        type: "OBJECT",
        properties: {},
      },
    },
    {
      name: "end_interview",
      behavior: "BLOCKING",
      description:
        "Call this only after you have finished the final closing statement at the end of the interview. Never call it before question 10.",
      parameters: {
        type: "OBJECT",
        properties: {},
      },
    },
  ],
};

function floatToBase64PCM(float32) {
  const buffer = new ArrayBuffer(float32.length * 2);
  const view = new DataView(buffer);

  for (let i = 0; i < float32.length; i++) {
    const sample = Math.max(-1, Math.min(1, float32[i]));

    view.setInt16(
      i * 2,
      sample < 0 ? sample * 0x8000 : sample * 0x7fff,
      true
    );
  }

  const bytes = new Uint8Array(buffer);
  let binary = "";

  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }

  return btoa(binary);
}

const SILENCE_TIMEOUT_MS = 15000;
const SILENCE_THRESHOLD = 0.02;
const USER_STOP_DEBOUNCE_MS = 1000;
const NOISE_WINDOW = 50;
const NOISE_MULTIPLIER = 1.5;
const SPEECH_MIN_CHUNKS = 3;
const QUIET_MIN_CHUNKS = 3;
const ECHO_TAIL_MS = 350;
const BARGE_IN_MULTIPLIER = 2.5;
const BARGE_IN_MIN_RMS = 0.07;
const BARGE_IN_MIN_CHUNKS = 6;
const SESSION_KEY = "interviewSession";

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

  const storedSession = readStoredSession();
  const session = location.state || storedSession;
  const saved =
    storedSession?.sessionId === session?.sessionId ? storedSession : {};

  const [status, setStatus] = useState("Not connected");
  const [resumeText, setResumeText] = useState("");
  const [questionCount, setQuestionCount] = useState(saved.questionCount || 0);
  const [completed, setCompleted] = useState(false);
  const [isAiSpeaking, setIsAiSpeaking] = useState(false);
  const questionCountRef = useRef(saved.questionCount || 0);
  const resumptionHandleRef = useRef(saved.handle || null);
  const cleanupRef = useRef(null);
  const finishTimeoutRef = useRef(null);

  function persistProgress() {
    sessionStorage.setItem(
      SESSION_KEY,
      JSON.stringify({
        sessionId: session.sessionId,
        sessionToken: session.sessionToken,
        role: session.role,
        questionCount: questionCountRef.current,
        handle: resumptionHandleRef.current,
      })
    );
  }

  useEffect(() => {
    return () => {
      if (finishTimeoutRef.current) {
        clearTimeout(finishTimeoutRef.current);
        finishTimeoutRef.current = null;
      }

      if (cleanupRef.current) {
        cleanupRef.current();
        cleanupRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!session?.sessionId) return;

    async function loadSession() {
      try {
        const response = await fetch(
          `http://localhost:8000/interview/${session.sessionId}`
        );

        if (!response.ok) {
          throw new Error("Could not load the interview session.");
        }

        const data = await response.json();
        setResumeText(data.resumeText);
      } catch (error) {
        console.error("Load session failed:", error);
        setStatus("Could not load resume.");
      }
    }

    loadSession();
  }, [session?.sessionId]);

  async function connectToGemini() {
    if (!session?.sessionToken) {
      setStatus("Session token not found. Start a new interview.");
      return;
    }

    if (!resumeText) {
      setStatus("Resume not loaded yet. Please wait a moment.");
      return;
    }

    if (cleanupRef.current) {
      cleanupRef.current();
      cleanupRef.current = null;
    }

    try {
      setStatus("Connecting...");

      const captureContext = new AudioContext({
        sampleRate: 16000,
        latencyHint: "interactive",
      });
      const playbackContext = new AudioContext({
        sampleRate: 24000,
        latencyHint: "interactive",
      });
      await captureContext.resume();
      await playbackContext.resume();
      await captureContext.audioWorklet.addModule("/audio-processor.js");

      let nextPlayTime = 0;
      let lastQuestionTime = 0;
      let turnId = 0;
      let turnInterrupted = false;
      let lastQuestionAnswered = false;
      let questionOpen = false;
      let silenceTimer = null;
      let userStopTimer = null;
      let userSpeaking = false;
      let loudChunks = 0;
      let quietChunks = 0;
      let endRequested = false;
      let silencePromptPending = false;
      let silenceNudgeQuestion = null;
      let repeatRequested = false;
      let toolCallPending = false;
      let waitingForQuestionAudio = false;
      let closingPromptSent = false;
      let closingFallbackTimer = null;
      const noiseSamples = [];
      let finished = false;
      let finishTimer = null;
      let micStream = null;
      let micSource = null;
      let workletNode = null;
      let mutedGain = null;
      let playbackEndTime = 0;
      let echoFloor = 0;
      let bargeInActive = false;
      let bargeInLoudChunks = 0;
      const silenceChunk = new Float32Array(1600);
      const audioSources = [];

      function stopPlayback() {
        for (const source of audioSources) {
          source.stop();
        }

        audioSources.length = 0;
        nextPlayTime = 0;
        playbackEndTime = 0;
        echoFloor = 0;
        bargeInActive = false;
        bargeInLoudChunks = 0;
        waitingForQuestionAudio = false;
        setIsAiSpeaking(false);
      }

      function clearSilenceTimer() {
        clearTimeout(silenceTimer);
        silenceTimer = null;
      }

      function clearUserStopTimer() {
        clearTimeout(userStopTimer);
        userStopTimer = null;
      }

      function clearClosingFallbackTimer() {
        clearTimeout(closingFallbackTimer);
        closingFallbackTimer = null;
      }

      function invalidateTurn() {
        turnId += 1;
        clearSilenceTimer();
        clearUserStopTimer();
      }

      function markLastAnsweredIfDone() {
        if (questionCountRef.current >= 10) {
          lastQuestionAnswered = true;
        }
      }

      function armSilenceAfterSpeech() {
        clearUserStopTimer();

        if (endRequested || finished) return;

        userStopTimer = setTimeout(() => {
          userStopTimer = null;

          if (endRequested || finished) return;
          if (nextPlayTime > playbackContext.currentTime) return;

          startSilenceTimer(turnId);
        }, USER_STOP_DEBOUNCE_MS);
      }

      function startSilenceTimer(turn) {
        clearSilenceTimer();

        if (endRequested || silencePromptPending) return;

        silenceTimer = setTimeout(() => {
          silenceTimer = null;

          if (turn !== turnId || !window.geminiLiveSession) return;

          repeatRequested = false;
          invalidateTurn();
          lastQuestionAnswered = true;
          questionOpen = false;
          waitingForQuestionAudio = false;
          userSpeaking = false;
          loudChunks = 0;
          quietChunks = 0;
          silencePromptPending = true;

          const allQuestionsDone = questionCountRef.current >= 10;

          const message = allQuestionsDone
            ? "The candidate has been silent for 15 seconds. Treat this as no answer. All 10 questions are done, so give a short polite closing statement ending with the exact sentence: 'This concludes our interview.' Then call the end_interview tool."
            : "The candidate has been silent for 15 seconds and gave no answer. Do NOT repeat or rephrase the question you just asked, and do not call it wrong. Briefly say 'Okay, let's move on', call record_question, then ask a completely NEW question about a different point.";

          if (!allQuestionsDone) {
            silenceNudgeQuestion = questionCountRef.current + 1;
          }

          if (allQuestionsDone) {
            closingPromptSent = true;
            clearClosingFallbackTimer();
            closingFallbackTimer = setTimeout(() => {
              closingFallbackTimer = null;
              if (!finished) scheduleFinish();
            }, 20000);
          }

          try {
            window.geminiLiveSession.sendRealtimeInput({ text: message });
          } catch (error) {
            if (allQuestionsDone) {
              closingPromptSent = false;
              clearClosingFallbackTimer();
            }
            silencePromptPending = false;
            console.debug("Could not send the silence prompt", error);
          }
        }, SILENCE_TIMEOUT_MS);
      }

      function scheduleFinish() {
        if (finished) return;

        if (finishTimer) {
          clearTimeout(finishTimer);
        }

        const remaining = Math.max(0, nextPlayTime - playbackContext.currentTime);

        finishTimer = setTimeout(() => {
          finishTimer = null;

          if (finished) return;

          const stillPlaying = nextPlayTime - playbackContext.currentTime;

          if (stillPlaying > 0.3) {
            scheduleFinish();
            return;
          }

          finishInterview();
        }, remaining * 1000 + 2000);
      }

      function finishInterview() {
        if (finished) return;
        finished = true;

        clearSilenceTimer();
        clearUserStopTimer();
        clearClosingFallbackTimer();

        if (finishTimer) {
          clearTimeout(finishTimer);
          finishTimer = null;
        }

        if (cleanupRef.current) {
          cleanupRef.current();
        }

        sessionStorage.removeItem(SESSION_KEY);
        setCompleted(true);
        setStatus("Interview complete. Returning to dashboard...");

        finishTimeoutRef.current = setTimeout(() => {
          finishTimeoutRef.current = null;
          navigate("/dashboard", { replace: true });
        }, 2000);
      }

      function stopMicrophone() {
        if (workletNode) {
          workletNode.port.onmessage = null;
        }

        if (micStream) {
          micStream.getTracks().forEach((track) => track.stop());
        }

        if (micSource) micSource.disconnect();
        if (workletNode) workletNode.disconnect();
        if (mutedGain) mutedGain.disconnect();

        micStream = null;
        micSource = null;
        workletNode = null;
        mutedGain = null;
      }

      async function startMicrophone() {
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
            channelCount: 1,
            sampleRate: 16000,
          },
        });

        micSource = captureContext.createMediaStreamSource(micStream);
        workletNode = new AudioWorkletNode(captureContext, "mic-processor");

        workletNode.port.onmessage = (event) => {
          if (!window.geminiLiveSession) return;
          if (endRequested || finished || toolCallPending) return;

          const chunk = event.data;
          let energy = 0;

          for (let i = 0; i < chunk.length; i++) {
            energy += chunk[i] * chunk[i];
          }

          const rms = Math.sqrt(energy / chunk.length);
          const interviewerIsSpeaking =
            waitingForQuestionAudio ||
            playbackContext.currentTime <
              playbackEndTime + ECHO_TAIL_MS / 1000;

          let micChunk = chunk;

          if (interviewerIsSpeaking && !bargeInActive) {
            if (!echoFloor || rms < echoFloor) {
              echoFloor = rms;
            }

            const bargeInThreshold = Math.max(
              BARGE_IN_MIN_RMS,
              echoFloor * BARGE_IN_MULTIPLIER
            );

            if (rms > bargeInThreshold) {
              bargeInLoudChunks += 1;
            } else {
              bargeInLoudChunks = 0;
            }

            if (bargeInLoudChunks >= BARGE_IN_MIN_CHUNKS) {
              bargeInActive = true;
              bargeInLoudChunks = 0;
              userSpeaking = true;
              quietChunks = 0;
              silencePromptPending = false;
              silenceNudgeQuestion = null;
              if (!repeatRequested) {
                markLastAnsweredIfDone();
              }
              questionOpen = false;
              invalidateTurn();
            } else {
              micChunk = silenceChunk;
            }
          }

          if (!interviewerIsSpeaking || bargeInActive) {
            if (!userSpeaking) {
              noiseSamples.push(rms);

              if (noiseSamples.length > NOISE_WINDOW) {
                noiseSamples.shift();
              }
            }

            const sorted = [...noiseSamples].sort((a, b) => a - b);
            const noiseFloor = sorted.length
              ? sorted[Math.floor(sorted.length * 0.2)]
              : 0;
            const speechThreshold = Math.max(
              SILENCE_THRESHOLD,
              noiseFloor * NOISE_MULTIPLIER
            );

            if (rms > speechThreshold) {
              loudChunks += 1;
              quietChunks = 0;
            } else {
              loudChunks = 0;
              quietChunks += 1;
            }

            if (!userSpeaking && loudChunks >= SPEECH_MIN_CHUNKS) {
              userSpeaking = true;
              quietChunks = 0;
              silencePromptPending = false;
              silenceNudgeQuestion = null;
              if (!repeatRequested) {
                markLastAnsweredIfDone();
              }
              questionOpen = false;
              invalidateTurn();
            }

            if (userSpeaking) {
              if (rms > speechThreshold) {
                armSilenceAfterSpeech();
              } else if (quietChunks >= QUIET_MIN_CHUNKS) {
                userSpeaking = false;
              }
            }
          }

          const base64 = floatToBase64PCM(micChunk);

          try {
            window.geminiLiveSession.sendRealtimeInput({
              audio: {
                data: base64,
                mimeType: "audio/pcm;rate=16000",
              },
            });
          } catch (error) {
            console.debug("Could not send microphone audio", error);
          }
        };

        mutedGain = captureContext.createGain();
        mutedGain.gain.value = 0;

        micSource.connect(workletNode);
        workletNode.connect(mutedGain);
        mutedGain.connect(captureContext.destination);
      }

      cleanupRef.current = () => {
        setIsAiSpeaking(false);

        if (finishTimer) {
          clearTimeout(finishTimer);
          finishTimer = null;
        }

        clearClosingFallbackTimer();
        invalidateTurn();
        stopMicrophone();
        stopPlayback();

        if (captureContext.state !== "closed") {
          captureContext.close();
        }

        if (playbackContext.state !== "closed") {
          playbackContext.close();
        }

        if (window.geminiLiveSession) {
          const sessionToClose = window.geminiLiveSession;
          window.geminiLiveSession = null;
          sessionToClose.close();
        }
      };

      function playAudio(base64Data) {
        invalidateTurn();
        waitingForQuestionAudio = false;
        setIsAiSpeaking(true);

        const binary = atob(base64Data);
        const samples = new Int16Array(binary.length / 2);

        for (let i = 0; i < samples.length; i++) {
          const low = binary.charCodeAt(i * 2);
          const high = binary.charCodeAt(i * 2 + 1);

          let value = (high << 8) | low;

          if (value >= 32768) {
            value -= 65536;
          }

          samples[i] = value;
        }

        const audioBuffer = playbackContext.createBuffer(
          1,
          samples.length,
          24000
        );

        const channel = audioBuffer.getChannelData(0);

        for (let i = 0; i < samples.length; i++) {
          channel[i] = samples[i] / 32768;
        }

        const source = playbackContext.createBufferSource();
        source.buffer = audioBuffer;
        source.connect(playbackContext.destination);

        const startTime = Math.max(
          playbackContext.currentTime,
          nextPlayTime
        );

        source.start(startTime);
        nextPlayTime = startTime + audioBuffer.duration;
        playbackEndTime = nextPlayTime;

        audioSources.push(source);

        source.onended = () => {
          const index = audioSources.indexOf(source);

          if (index !== -1) {
            audioSources.splice(index, 1);
          }

          if (audioSources.length === 0) {
            setIsAiSpeaking(false);
          }
        };
      }

      const systemInstruction = `
You are a professional human technical interviewer conducting a live voice interview.

Job role: ${session.role}

Candidate's resume:
${resumeText}

Rules:
- Ask exactly 10 questions in total. Follow-up questions also count.
- Call the record_question tool immediately before speaking EVERY question (new or follow-up), and wait for its response before you say the question.
- Questions 1-6 must be based on specific details in the candidate's resume: projects, technologies, responsibilities, measurable results, and gaps. Refer only to real resume details; never invent anything.
- Questions 7-10 must be about the job role and technical fundamentals for ${session.role}.
- Ask only ONE question per turn. Never ask two questions in one turn, and never rephrase or repeat a question unless the candidate explicitly asks you to repeat it.
- If the candidate asks you to repeat or say the question again, repeat the same question exactly. Do not call record_question and do not change the question number.
- After asking, stop talking and wait for the candidate's answer. Do not fill silence by asking again.
- After each answer, briefly evaluate it before moving on. Say "correct", "partially correct", or "not correct" with one short reason. Use natural phrases like "Great, that's correct", "Partially correct; I was expecting more on X", or "That's not correct; the key point is X". No numeric scores.
- Be honest but professional. Do not pretend a wrong answer is good, and do not over-explain. Speak the evaluation and transition before calling record_question for the next question. Do not call record_question just to evaluate an answer.
- Use the same transition shape every time: short evaluation, one short bridge, then the question. Never skip the evaluation after a real answer.
- If an answer is unclear or too short, you may ask one follow-up, which counts as one of the 10 questions. A follow-up must cover a different angle, not the same wording.
- If the candidate stays silent for 15 seconds, the app will send you a silence notice. That means no answer was given, so do not call it wrong. Say briefly that you are moving on, then call record_question and ask a completely NEW question on a different point. Never repeat the previous question after a silence notice.
- Never call a tool more than twice in a row without speaking to the candidate. If a tool response says a question is already open or the limit is reached, follow its guidance instead of calling again.
- After question 10 is answered, briefly evaluate it, then give a short polite closing statement ending with the exact sentence: "This concludes our interview." Then call end_interview. Never call end_interview earlier.
`;

      const ai = new GoogleGenAI({
        apiKey: session.sessionToken,
        httpOptions: {
          apiVersion: "v1beta",
        },
      });

      const connectArgs = {
        model: "gemini-3.8-live",
        config: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: "Charon",
              },
            },
          },
          systemInstruction,
          tools: [interviewTools],
          contextWindowCompression: { slidingWindow: {} },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          sessionResumption: resumptionHandleRef.current
            ? { handle: resumptionHandleRef.current }
            : {},
        },
        callbacks: {
          onopen: () => {
            setStatus("Connected to Gemini Live");
          },

          onmessage: (message) => {
            const update = message.sessionResumptionUpdate;

            if (update?.resumable && update.newHandle) {
              resumptionHandleRef.current = update.newHandle;
              persistProgress();
            }

            const inputText = message.serverContent?.inputTranscription?.text;

            if (
              inputText &&
              /repeat|say (that|it) again|one more time/i.test(inputText)
            ) {
              repeatRequested = true;
            }

            if (message.serverContent?.interrupted) {
              const confirmedBargeIn =
                bargeInActive &&
                playbackEndTime > playbackContext.currentTime;

              if (confirmedBargeIn) {
                turnInterrupted = true;
                if (!repeatRequested) {
                  markLastAnsweredIfDone();
                }
                questionOpen = false;
                invalidateTurn();
                stopPlayback();
              } else if (bargeInActive) {
                bargeInActive = false;
              }
            }

            const parts = message.serverContent?.modelTurn?.parts;

            if (parts) {
              for (const part of parts) {
                if (part.inlineData?.data) {
                  playAudio(part.inlineData.data);
                }
              }
            }

            if (message.serverContent?.turnComplete) {
              if (audioSources.length === 0) {
                setIsAiSpeaking(false);
              }

              waitingForQuestionAudio = false;

              if (endRequested || closingPromptSent) {
                turnInterrupted = false;
                scheduleFinish();
              } else if (turnInterrupted) {
                turnInterrupted = false;
              } else {
                silencePromptPending = false;
                const turn = ++turnId;
                const playbackRemaining = Math.max(
                  0,
                  nextPlayTime - playbackContext.currentTime
                );

                setTimeout(() => {
                  if (turn === turnId) {
                    startSilenceTimer(turn);
                  }
                }, playbackRemaining * 1000 + 500);
              }
            }

            const calls = message.toolCall?.functionCalls;

            if (!calls) {
              if (message.serverContent?.turnComplete) {
                repeatRequested = false;
              }
              return;
            }

            toolCallPending = true;
            const responses = [];

            for (const call of calls) {
              if (call.name === "end_interview") {
                if (
                  questionCountRef.current >= 10 &&
                  lastQuestionAnswered
                ) {
                  endRequested = true;
                  clearSilenceTimer();
                  clearUserStopTimer();
                  clearClosingFallbackTimer();
                  stopMicrophone();
                  scheduleFinish();
                  responses.push({
                    id: call.id,
                    name: call.name,
                    response: {
                      status: "ok",
                      retryable: false,
                      message:
                        "The interview is complete. Do not ask any more questions.",
                    },
                  });
                } else {
                  const message =
                    questionCountRef.current >= 10
                      ? "Wait for the candidate to answer question 10, then give a short closing statement before calling end_interview."
                      : "The interview is not complete yet. Continue with the next question.";

                  responses.push({
                    id: call.id,
                    name: call.name,
                    response: {
                      status: "precondition_failed",
                      retryable: false,
                      message,
                      guidance: message,
                    },
                  });
                }

                continue;
              }

              if (call.name !== "record_question") continue;

              if (repeatRequested) {
                responses.push({
                  id: call.id,
                  name: call.name,
                  response: {
                    status: "repeat_requested",
                    retryable: false,
                    message:
                      "The candidate asked you to repeat the current question. Repeat it exactly without recording a new question.",
                    guidance:
                      "Do not call record_question. Say the same question again and keep its number unchanged.",
                  },
                });
                continue;
              }

              if (questionOpen) {
                responses.push({
                  id: call.id,
                  name: call.name,
                  response: {
                    status: "duplicate",
                    retryable: false,
                    message:
                      "A question is already open. Wait for the candidate to answer it before recording another question.",
                    guidance:
                      "Do not call record_question again until the candidate has answered.",
                  },
                });
                continue;
              }

              const now = Date.now();

              if (now - lastQuestionTime < 2000) {
                responses.push({
                  id: call.id,
                  name: call.name,
                  response: {
                    status: "duplicate",
                    retryable: false,
                    message:
                      "You already recorded a question. Do not ask another question now.",
                    guidance: "Speak the recorded question and wait for the answer.",
                  },
                });
                continue;
              }

              if (questionCountRef.current >= 10) {
                responses.push({
                  id: call.id,
                  name: call.name,
                  response: {
                    status: "limit_reached",
                    retryable: false,
                    message:
                      "All 10 questions are complete. Do not ask any more questions.",
                    guidance:
                      "Give a short, polite closing statement ending with the exact sentence: 'This concludes our interview.' Then call the end_interview tool.",
                  },
                });
                continue;
              }

              waitingForQuestionAudio = true;
              lastQuestionTime = now;
              questionCountRef.current += 1;
              questionOpen = true;
              silencePromptPending = false;
              repeatRequested = false;
              invalidateTurn();

              const number = questionCountRef.current;
              const category = number <= 6 ? "resume" : "role";

              lastQuestionAnswered = false;
              setQuestionCount(number);
              persistProgress();

              const afterSilence = silenceNudgeQuestion === number;
              silenceNudgeQuestion = null;

              const evaluatePrevious =
                number > 1 && !afterSilence
                  ? "Before asking, briefly evaluate the previous answer: say correct, partially correct, or not correct with one short reason. "
                  : "";

              const instruction =
                number === 10
                  ? `${evaluatePrevious}This is question 10 of 10. Ask it now. After the candidate answers, briefly evaluate it, then give a short polite closing statement ending with the exact sentence: 'This concludes our interview.' Then call the end_interview tool. Do not ask another question.`
                  : afterSilence
                    ? `Ask question ${number} of 10. The candidate did not answer the previous question, so do not call it wrong. Briefly say you are moving on, then ask a completely NEW question about a different point. Do not repeat or rephrase any earlier question. Category: ${category}. Ask exactly one question, then wait for the answer.`
                    : `${evaluatePrevious}Ask question ${number} of 10. Category: ${category}. Ask exactly one question, which can be a new question or a follow-up, then wait for the candidate's answer.`;

              responses.push({
                id: call.id,
                name: call.name,
                response: {
                  status: "ok",
                  retryable: false,
                  message: `Question ${number} of 10 recorded. Ask it now.`,
                  guidance: instruction,
                  number,
                  category,
                },
              });
            }

            const activeSession = window.geminiLiveSession;

            if (responses.length > 0 && activeSession) {
              activeSession.sendToolResponse({
                functionResponses: responses,
              });
            }

            toolCallPending = false;

            if (message.serverContent?.turnComplete) {
              repeatRequested = false;
            }
          },

          onerror: (error) => {
            console.error("Gemini Live error:", error);
            invalidateTurn();
            stopMicrophone();
            stopPlayback();

            if (!finished) {
              if (endRequested) {
                setStatus("Finishing interview...");
                scheduleFinish();
              } else {
                setStatus("Connection error");
              }
            }
          },

          onclose: () => {
            invalidateTurn();
            stopMicrophone();
            stopPlayback();

            if (captureContext.state !== "closed") {
              captureContext.close();
            }

            if (playbackContext.state !== "closed") {
              playbackContext.close();
            }

            window.geminiLiveSession = null;

            if (!finished) {
              if (endRequested) {
                setStatus("Finishing interview...");
                scheduleFinish();
              } else {
                setStatus("Connection closed");
              }
            }
          },
        },
      };

      let liveSession;

      try {
        liveSession = await ai.live.connect(connectArgs);
      } catch (error) {
        if (!resumptionHandleRef.current) throw error;

        resumptionHandleRef.current = null;
        questionCountRef.current = 0;
        setQuestionCount(0);
        persistProgress();
        delete connectArgs.config.sessionResumption.handle;

        liveSession = await ai.live.connect(connectArgs);
      }

      window.geminiLiveSession = liveSession;

      await startMicrophone();

      const resumed = Boolean(connectArgs.config.sessionResumption.handle);

      liveSession.sendRealtimeInput({
        text: resumed
          ? "Connection restored. Continue the interview from where you left off. Do not repeat any question already asked."
          : "Start the interview now. Greet the candidate briefly, then call record_question and ask your first question.",
      });
    } catch (error) {
      console.error("Connection failed:", error);

      if (cleanupRef.current) {
        cleanupRef.current();
        cleanupRef.current = null;
      }

      setStatus("Connection failed");
    }
  }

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

  const finishing = status === "Finishing interview...";

  let buttonLabel =
    saved.questionCount || saved.handle ? "Reconnect" : "Start Interview";

  if (
    status === "Connection error" ||
    status === "Connection closed" ||
    status === "Connection failed"
  ) {
    buttonLabel = "Reconnect";
  } else if (status === "Connecting...") {
    buttonLabel = "Starting...";
  } else if (status === "Connected to Gemini Live") {
    buttonLabel = "Interview in Progress";
  } else if (finishing) {
    buttonLabel = "Finishing...";
  }

  if (completed) {
    buttonLabel = "Interview Complete";
  }

  const buttonDisabled =
    completed ||
    finishing ||
    status === "Connecting..." ||
    status === "Connected to Gemini Live";

  const showStatus =
    status !== "Not connected" &&
    status !== "Connecting..." &&
    status !== "Connected to Gemini Live";

  const interviewActive = status === "Connected to Gemini Live";

  const statusLabel = completed
    ? "Interview Complete"
    : isAiSpeaking
      ? "AI Speaking"
      : finishing
        ? "Finishing"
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
            <span>
              Question {String(questionCount).padStart(2, "0")} / 10
            </span>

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
          onClick={connectToGemini}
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
