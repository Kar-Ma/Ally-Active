import React, { useState, useEffect, useRef, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import { GoogleGenAI, Modality, type LiveServerMessage, type Blob, type FunctionDeclaration, Type } from '@google/genai';

const API_KEY = process.env.API_KEY;

// --- Audio Encoding/Decoding Helpers ---
function encode(bytes: Uint8Array) {
    let binary = '';
    const len = bytes.byteLength;
    for (let i = 0; i < len; i++) {
        binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
}

function decode(base64: string) {
    const binaryString = atob(base64);
    const len = binaryString.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
        bytes[i] = binaryString.charCodeAt(i);
    }
    return bytes;
}

async function decodeAudioData(
    data: Uint8Array,
    ctx: AudioContext,
    sampleRate: number,
    numChannels: number,
): Promise<AudioBuffer> {
    const dataInt16 = new Int16Array(data.buffer);
    const frameCount = dataInt16.length / numChannels;
    const buffer = ctx.createBuffer(numChannels, frameCount, sampleRate);

    for (let channel = 0; channel < numChannels; channel++) {
        const channelData = buffer.getChannelData(channel);
        for (let i = 0; i < frameCount; i++) {
            channelData[i] = dataInt16[i * numChannels + channel] / 32768.0;
        }
    }
    return buffer;
}

function createBlob(data: Float32Array): Blob {
    const l = data.length;
    const int16 = new Int16Array(l);
    for (let i = 0; i < l; i++) {
        int16[i] = data[i] * 32768;
    }
    return {
        data: encode(new Uint8Array(int16.buffer)),
        mimeType: 'audio/pcm;rate=16000',
    };
}

const blobToBase64 = (blob: Blob): Promise<string> => {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => {
            const base64data = (reader.result as string)?.split(',')[1];
            if(base64data) {
                resolve(base64data);
            } else {
                reject(new Error("Failed to convert blob to base64"));
            }
        };
        reader.onerror = reject;
        reader.readAsDataURL(blob);
    });
};

// --- Function Declarations for Gemini ---
const startLookoutFunctionDeclaration: FunctionDeclaration = {
  name: 'startLookout',
  parameters: {
    type: Type.OBJECT,
    description: 'Activates lookout mode to find a specific object in the video feed.',
    properties: {
      targetObject: {
        type: Type.STRING,
        description: 'The name of the object to look for, e.g., "soda can" or "my keys".',
      },
    },
    required: ['targetObject'],
  },
};

const stopLookoutFunctionDeclaration: FunctionDeclaration = {
  name: 'stopLookout',
  description: 'Deactivates the lookout mode.',
  parameters: { type: Type.OBJECT, properties: {} }
};

const lookoutResponseSchema = {
    type: Type.OBJECT,
    properties: {
        found: {
            type: Type.BOOLEAN,
            description: 'Whether the target object was found in the image.'
        },
        location: {
            type: Type.STRING,
            description: 'A brief description of the object\'s location using a clock-face direction. This should only be present if found is true.'
        }
    },
    required: ['found']
};

const App = () => {
    const [status, setStatus] = useState('Ready to Start');
    const [isCallActive, setIsCallActive] = useState(false);
    const [isScreenSharing, setIsScreenSharing] = useState(false);
    const [isMuted, setIsMuted] = useState(false);
    const [callStartTime, setCallStartTime] = useState<number | null>(null);
    const [timer, setTimer] = useState('00:00');
    const [isLookoutActive, setIsLookoutActive] = useState(false);
    const [logs, setLogs] = useState<string[]>([]);
    const lookoutTargetRef = useRef<string | null>(null);

    // --- Refs for various objects ---
    const videoRef = useRef<HTMLVideoElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const ai = useRef<GoogleGenAI | null>(null);
    const sessionPromiseRef = useRef<Promise<{
        close: () => void;
        sendRealtimeInput: (input: { media: Blob; }) => void;
        sendToolResponse: (response: any) => void;
    }> | null>(null);
    
    // State refs for async callbacks
    const isMutedRef = useRef(isMuted);
    const isCallActiveRef = useRef(isCallActive);
    const isScreenSharingRef = useRef(isScreenSharing);
    
    // Audio contexts
    const inputAudioContextRef = useRef<AudioContext | null>(null);
    const outputAudioContextRef = useRef<AudioContext | null>(null);
    
    // Media and processing nodes
    const mediaStreamRef = useRef<MediaStream | null>(null);
    const scriptProcessorRef = useRef<ScriptProcessorNode | null>(null);
    const mediaStreamSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
    
    // Intervals and Timeouts
    const frameIntervalRef = useRef<number | null>(null);
    const lookoutTimeoutRef = useRef<number | null>(null);

    // Audio playback queue
    const audioPlayback = useRef<{ nextStartTime: number, sources: Set<AudioBufferSourceNode> }>({ nextStartTime: 0, sources: new Set() });

    const addLog = useCallback((message: string) => {
        console.log(message);
        const timestamp = new Date().toLocaleTimeString();
        setLogs(prev => [`[${timestamp}] ${message}`, ...prev.slice(0, 9)]);
    }, []);

    useEffect(() => {
        if (API_KEY) {
            ai.current = new GoogleGenAI({ apiKey: API_KEY });
        } else {
            setStatus("API Key not found.");
            addLog("ERROR: API Key not found.");
        }
    }, [addLog]);

    useEffect(() => {
        isMutedRef.current = isMuted;
        isCallActiveRef.current = isCallActive;
        isScreenSharingRef.current = isScreenSharing;
    }, [isMuted, isCallActive, isScreenSharing]);
    
    useEffect(() => {
        if (!isCallActive) {
            setTimer('00:00');
            return;
        }
        const interval = setInterval(() => {
            const elapsed = Math.floor((Date.now() - (callStartTime ?? Date.now())) / 1000);
            const minutes = Math.floor(elapsed / 60).toString().padStart(2, '0');
            const seconds = (elapsed % 60).toString().padStart(2, '0');
            setTimer(`${minutes}:${seconds}`);
        }, 1000);
        return () => clearInterval(interval);
    }, [isCallActive, callStartTime]);

    const playBoop = useCallback(() => {
        if (!outputAudioContextRef.current) return;
        const ctx = outputAudioContextRef.current;
        const oscillator = ctx.createOscillator();
        const gainNode = ctx.createGain();
        oscillator.connect(gainNode);
        gainNode.connect(ctx.destination);
        
        oscillator.type = 'sine';
        oscillator.frequency.setValueAtTime(440, ctx.currentTime);
        gainNode.gain.setValueAtTime(0.5, ctx.currentTime);
        
        oscillator.start(ctx.currentTime);
        oscillator.stop(ctx.currentTime + 0.1);
    }, []);

    const stopLookoutLoop = useCallback(() => {
        setIsLookoutActive(false);
        lookoutTargetRef.current = null;
        if (lookoutTimeoutRef.current) {
            clearTimeout(lookoutTimeoutRef.current);
            lookoutTimeoutRef.current = null;
        }
    }, []);

    const handleStopLookout = useCallback(async () => {
        if (!isLookoutActive) return { result: "Lookout mode is not active." };
        addLog("Stopping lookout mode.");
        stopLookoutLoop();
        setStatus("Lookout cancelled. Speak now.");
        return { result: "OK, lookout mode stopped." };
    }, [isLookoutActive, stopLookoutLoop, addLog]);

    const performLookoutCheck = useCallback(async (functionCall: any) => {
        if (!ai.current || !canvasRef.current || !lookoutTargetRef.current) {
            stopLookoutLoop();
            return;
        }

        const canvas = canvasRef.current;
        canvas.toBlob(async (blob) => {
            if (!blob) {
                if (lookoutTargetRef.current) {
                    lookoutTimeoutRef.current = window.setTimeout(() => performLookoutCheck(functionCall), 2000);
                }
                return;
            }

            const base64Data = await blobToBase64(blob).catch(e => { 
                addLog(`ERROR: Canvas blob to base64 failed: ${e.message}`);
                return null;
            });

            if (!base64Data) {
                if (lookoutTargetRef.current) {
                    lookoutTimeoutRef.current = window.setTimeout(() => performLookoutCheck(functionCall), 2000);
                }
                return;
            }

            const imagePart = { inlineData: { mimeType: 'image/jpeg', data: base64Data } };
            const textPart = { text: `Is a "${lookoutTargetRef.current}" present in the image?` };

            try {
                const response = await ai.current!.models.generateContent({
                    model: 'gemini-2.5-flash',
                    contents: { parts: [textPart, imagePart] },
                    config: {
                        responseMimeType: "application/json",
                        responseSchema: lookoutResponseSchema,
                    }
                });
                
                let parsedResponse;
                try {
                    parsedResponse = JSON.parse(response.text);
                } catch (e) {
                    addLog(`ERROR: Failed to parse lookout JSON: ${response.text}`);
                    playBoop();
                    if (lookoutTargetRef.current) {
                        lookoutTimeoutRef.current = window.setTimeout(() => performLookoutCheck(functionCall), 2000);
                    }
                    return;
                }

                if (parsedResponse.found) {
                    const location = parsedResponse.location || "it's right in front of you";
                    const responseText = `I see the ${lookoutTargetRef.current}. ${location}`;
                    addLog(`Lookout found: ${responseText}`);
                    
                    if (sessionPromiseRef.current) {
                        const session = await sessionPromiseRef.current;
                        session.sendToolResponse({
                            functionResponses: {
                                id: functionCall.id,
                                name: functionCall.name,
                                response: { result: responseText }
                            }
                        });
                    }

                    setStatus('Lookout complete. Speak now.');
                    stopLookoutLoop();
                } else {
                    playBoop();
                    if (lookoutTargetRef.current) {
                         lookoutTimeoutRef.current = window.setTimeout(() => performLookoutCheck(functionCall), 2000);
                    }
                }
            } catch (error: any) {
                addLog(`ERROR: Lookout check failed: ${error.message}`);
                playBoop();
                 if (lookoutTargetRef.current) {
                    lookoutTimeoutRef.current = window.setTimeout(() => performLookoutCheck(functionCall), 2000);
                }
            }
        }, 'image/jpeg', 0.8);
    }, [stopLookoutLoop, playBoop, addLog]);

    const handleStartLookout = useCallback(async (targetObject: string, functionCall: any) => {
        addLog(`Starting lookout for: ${targetObject}`);
        setIsLookoutActive(true);
        lookoutTargetRef.current = targetObject;
        setStatus(`Looking for a ${targetObject}...`);

        if (lookoutTimeoutRef.current) clearTimeout(lookoutTimeoutRef.current);
        performLookoutCheck(functionCall); // Start the first check immediately
    }, [performLookoutCheck, addLog]);

    const handleMessage = useCallback(async (message: LiveServerMessage) => {
        if (message.toolCall) {
            for (const fc of message.toolCall.functionCalls) {
                addLog(`Tool call received: ${fc.name}`);
                if (fc.name === 'startLookout') {
                    handleStartLookout(fc.args.targetObject as string, fc);
                } else if (fc.name === 'stopLookout') {
                    const toolResponse = await handleStopLookout();
                     if (sessionPromiseRef.current && toolResponse) {
                        const session = await sessionPromiseRef.current;
                        session.sendToolResponse({
                            functionResponses: {
                                id: fc.id,
                                name: fc.name,
                                response: toolResponse
                            }
                        });
                    }
                }
            }
        }
        
        if(message.serverContent?.interrupted) {
            addLog("Audio interrupted by user.");
             for (const source of audioPlayback.current.sources.values()) {
                source.stop();
                audioPlayback.current.sources.delete(source);
            }
            audioPlayback.current.nextStartTime = 0;
        }

        const audioData = message.serverContent?.modelTurn?.parts[0]?.inlineData?.data;
        if (audioData && outputAudioContextRef.current) {
            const ctx = outputAudioContextRef.current;
            audioPlayback.current.nextStartTime = Math.max(audioPlayback.current.nextStartTime, ctx.currentTime);
            
            const audioBuffer = await decodeAudioData(decode(audioData), ctx, 24000, 1);
            const source = ctx.createBufferSource();
            source.buffer = audioBuffer;
            source.connect(ctx.destination);
            source.addEventListener('ended', () => {
                audioPlayback.current.sources.delete(source);
            });
            source.start(audioPlayback.current.nextStartTime);
            audioPlayback.current.nextStartTime += audioBuffer.duration;
            audioPlayback.current.sources.add(source);
        }
    }, [handleStartLookout, handleStopLookout, addLog]);
    
    const stopAllMedia = useCallback(() => {
        addLog("Stopping all media streams.");
        if (mediaStreamRef.current) {
            mediaStreamRef.current.getTracks().forEach(track => track.stop());
            mediaStreamRef.current = null;
        }
        if (frameIntervalRef.current) {
            clearInterval(frameIntervalRef.current);
            frameIntervalRef.current = null;
        }
        stopLookoutLoop();
        if (scriptProcessorRef.current) {
            scriptProcessorRef.current.disconnect();
            scriptProcessorRef.current = null;
        }
        if (mediaStreamSourceRef.current) {
            mediaStreamSourceRef.current.disconnect();
            mediaStreamSourceRef.current = null;
        }
        if (inputAudioContextRef.current && inputAudioContextRef.current.state !== 'closed') {
            inputAudioContextRef.current.close();
        }
        if (outputAudioContextRef.current && outputAudioContextRef.current.state !== 'closed') {
            outputAudioContextRef.current.close();
        }
    }, [stopLookoutLoop, addLog]);

    const handleEndCall = useCallback(async () => {
        setStatus('Ending Call...');
        addLog('User ended the call.');
        if (sessionPromiseRef.current) {
            const session = await sessionPromiseRef.current;
            session.close();
            sessionPromiseRef.current = null;
        }
        stopAllMedia();
        setIsCallActive(false);
        setIsScreenSharing(false);
        setIsMuted(false);
        setCallStartTime(null);
        setStatus('Call Ended');
    }, [stopAllMedia, addLog]);
    
    const sendFrame = useCallback(async () => {
        if (!isCallActiveRef.current || !videoRef.current || !canvasRef.current || !sessionPromiseRef.current) {
            return;
        }
    
        const video = videoRef.current;
        const canvas = canvasRef.current;
    
        if (video.readyState < video.HAVE_CURRENT_DATA) {
            return; // Skip frame if video data is not available
        }
        
        const context = canvas.getContext('2d');
        if (!context) return;
        
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        
        context.save();
        if (!isScreenSharingRef.current) {
            context.scale(-1, 1);
            context.drawImage(video, -canvas.width, 0, canvas.width, canvas.height);
        } else {
            context.drawImage(video, 0, 0, canvas.width, canvas.height);
        }
        context.restore();
    
        try {
            const blob = await new Promise<Blob|null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.8));
            if (blob && sessionPromiseRef.current) {
                const base64Data = await blobToBase64(blob);
                if (sessionPromiseRef.current) {
                     const session = await sessionPromiseRef.current;
                     session?.sendRealtimeInput({ media: { data: base64Data, mimeType: 'image/jpeg' } });
                }
            }
        } catch (e: any) {
            addLog(`ERROR: Frame processing failed: ${e.message}`);
        }
    }, [addLog]);

    const startFrameSending = useCallback((stream: MediaStream) => {
        if (frameIntervalRef.current) clearInterval(frameIntervalRef.current);

        const video = videoRef.current;
        if (!video) return;

        video.srcObject = stream;
        
        const playAndSend = () => {
            video.play().catch(e => addLog(`ERROR: Video play failed: ${e.message}`));
            if (isCallActiveRef.current) {
                addLog('Video stream is ready. Starting frame sending.');
                frameIntervalRef.current = window.setInterval(sendFrame, 250); // 4 FPS
            }
             video.removeEventListener('loadeddata', playAndSend);
        };
        
        video.addEventListener('loadeddata', playAndSend);
        video.onerror = () => addLog("ERROR: Video element error.");

    }, [sendFrame, addLog]);

    const handleStartCall = async () => {
        if (!ai.current) {
            setStatus("AI not initialized.");
            addLog("Start call failed: AI not initialized.");
            return;
        }
        
        setLogs([]);
        addLog('Attempting to start call...');
        setStatus('Initializing...');
        setIsCallActive(true);
        setCallStartTime(Date.now());
        
        try {
            addLog('Requesting camera and microphone permissions...');
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
            addLog('Permissions granted.');
            mediaStreamRef.current = stream;
            
            inputAudioContextRef.current = new (window.AudioContext)({ sampleRate: 16000 });
            outputAudioContextRef.current = new (window.AudioContext)({ sampleRate: 24000 });
            
            addLog('Connecting to AI...');
            sessionPromiseRef.current = ai.current.live.connect({
                model: 'gemini-2.5-flash-native-audio-preview-09-2025',
                callbacks: {
                    onopen: () => {
                        setStatus('Connected. Speak now.');
                        addLog('Session opened successfully.');
                        if (!inputAudioContextRef.current) return;
                        const source = inputAudioContextRef.current.createMediaStreamSource(stream);
                        mediaStreamSourceRef.current = source;
                        const scriptProcessor = inputAudioContextRef.current.createScriptProcessor(4096, 1, 1);
                        scriptProcessorRef.current = scriptProcessor;
                        
                        scriptProcessor.onaudioprocess = (audioProcessingEvent) => {
                            if (isMutedRef.current) {
                                return;
                            }
                            const inputData = audioProcessingEvent.inputBuffer.getChannelData(0);
                            const pcmBlob = createBlob(inputData);
                            sessionPromiseRef.current?.then((session) => {
                                session.sendRealtimeInput({ media: pcmBlob });
                            });
                        };
                        source.connect(scriptProcessor);
                        scriptProcessor.connect(inputAudioContextRef.current.destination);
                    },
                    onmessage: handleMessage,
                    onerror: (e: ErrorEvent) => {
                        addLog(`ERROR: Session error: ${e.message}`);
                        setStatus("Connection error.");
                        handleEndCall();
                    },
                    onclose: (e: CloseEvent) => {
                        addLog("Session closed.");
                        // handleEndCall is often called already, but this is a safeguard
                        if (isCallActiveRef.current) {
                           handleEndCall();
                        }
                    },
                },
                config: {
                    responseModalities: [Modality.AUDIO],
                    tools: [{functionDeclarations: [startLookoutFunctionDeclaration, stopLookoutFunctionDeclaration]}],
                    systemInstruction: `You are Ally, a friendly AI assistant for blind and low-vision users. Your primary function is to describe the live video feed from the user's camera. Be concise. You have a special "lookout" mode.
- Lookout Mode: If the user's request includes "look out for", "find my", or "can you see a", you MUST ONLY respond with a call to the 'startLookout' function. Provide the object name as the 'targetObject'. Example: User says "find my keys", you call 'startLookout' with 'targetObject: "keys"'. Do not add any conversational text.
- To stop, if the user says "stop looking" or "cancel", you MUST call the 'stopLookout' function.`,
                },
            });

            startFrameSending(stream);

        } catch (err: any) {
            addLog(`ERROR: Start call failed: ${err.message}`);
            setStatus("Permission denied or device error.");
            setIsCallActive(false);
        }
    };
    
    const handleToggleScreenShare = async () => {
        if (!isCallActive) return;

        if (isScreenSharing) {
            addLog("Switching to camera.");
            if (frameIntervalRef.current) clearInterval(frameIntervalRef.current);
            mediaStreamRef.current?.getTracks().forEach(track => track.stop());
            
            try {
                const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
                mediaStreamRef.current = stream;
                setIsScreenSharing(false);
                setStatus("Switched to camera");
                startFrameSending(stream);
            } catch (err: any) {
                 addLog(`ERROR: Could not switch to camera: ${err.message}`);
                 handleEndCall();
            }
        } else {
            addLog("Starting screen share.");
            if (frameIntervalRef.current) clearInterval(frameIntervalRef.current);
            try {
                const stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
                mediaStreamRef.current?.getTracks().forEach(track => {
                    if (track.kind === 'video') track.stop();
                });
                
                const audioTrack = mediaStreamRef.current?.getAudioTracks()[0];
                const newStream = new MediaStream([stream.getVideoTracks()[0]]);
                if (audioTrack) newStream.addTrack(audioTrack);
                mediaStreamRef.current = newStream;
                
                setIsScreenSharing(true);
                setStatus("Screen sharing active");
                startFrameSending(stream);

                stream.getVideoTracks()[0].onended = () => {
                    addLog("Screen share ended by user.");
                    handleToggleScreenShare(); 
                }

            } catch (err: any) {
                addLog(`ERROR: Could not start screen share: ${err.message}`);
                setStatus("Screen share failed.");
            }
        }
    };

    const handleToggleMute = () => {
        setIsMuted(prev => {
            addLog(prev ? "Unmuted microphone." : "Muted microphone.");
            return !prev;
        });
    };

    return (
        <div className="app-container">
            <video id="video-feed" ref={videoRef} autoPlay playsInline muted className={isScreenSharing ? 'screen-sharing' : ''} />
            <canvas id="hidden-canvas" ref={canvasRef} />
            <div className="content-overlay">
                <div className="status-bar">
                    {(isCallActive || status !== 'Ready to Start') && (
                        <>
                            <div className="status-display">{status}</div>
                            {isCallActive && <div className="timer">{timer}</div>}
                        </>
                    )}
                </div>

                <div className="log-container">
                    {logs.length > 0 && (
                        <div className="log-display">
                            {logs.map((log, index) => (
                                <p key={index}>{log}</p>
                            ))}
                        </div>
                    )}
                </div>

                <div className="call-controls">
                    {!isCallActive ? (
                        <button className="call-button start-call" onClick={handleStartCall} aria-label="Start Call">
                            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M6.62 10.79c1.44 2.83 3.76 5.14 6.59 6.59l2.2-2.2c.27-.27.67-.36 1.02-.24 1.12.37 2.33.57 3.57.57.55 0 1 .45 1 1V20c0 .55-.45 1-1 1-9.39 0-17-7.61-17-17 0-.55.45-1 1-1h3.5c.55 0 1 .45 1 1 0 1.25.2 2.45.57 3.57.11.35.03.74-.25 1.02l-2.2 2.2z"/></svg>
                        </button>
                    ) : (
                        <>
                           <button 
                                className={`call-button screenshare-button ${isScreenSharing ? 'active' : ''}`} 
                                onClick={handleToggleScreenShare}
                                aria-label={isScreenSharing ? 'Stop Screen Sharing' : 'Start Screen Sharing'}>
                               <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M20 18c1.1 0 1.99-.9 1.99-2L22 6c0-1.1-.9-2-2-2H4c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2H0v2h24v-2h-4zM4 16V6h16v10H4z"/></svg>
                           </button>
                           <button 
                                className={`call-button mute-button ${isMuted ? 'active' : ''}`} 
                                onClick={handleToggleMute}
                                aria-label={isMuted ? 'Unmute' : 'Mute'}>
                               {isMuted ? (
                                   <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M19 11h-1.7c0 .58-.1 1.13-.27 1.64l1.27 1.27c.44-.88.7-1.87.7-2.91zm-6 5.1c.61 0 1.16-.22 1.58-.58l-3.72-3.72C9.53 12.16 9 13.04 9 14c0 1.66 1.34 3 3 3zm-1-9.2c0-.46.12-.89.32-1.28L8.17 5.37C7.44 6.32 7 7.61 7 9v2H5c0 3.41 2.72 6.23 6 6.72V21h2v-3.28c.91-.13 1.77-.45 2.54-.9L14.18 15C13.22 15.68 12 16.1 12 16.1c-2.76 0-5-2.24-5-5H5V9c0-1.81.7-3.45 1.83-4.68L4.41 2.86 3 4.27l10.48 10.48L19.73 21l1.41-1.41L4.86 3.32 3.45 1.91z"/></svg>
                               ) : (
                                   <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 14c1.66 0 2.99-1.34 2.99-3L15 5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3zm5.3-3c0 3-2.54 5.1-5.3 5.1S6.7 14 6.7 11H5c0 3.41 2.72 6.23 6 6.72V21h2v-3.28c3.28-.49 6-3.31 6-6.72h-1.7z"/></svg>
                               )}
                           </button>
                           <button className="call-button end-call" onClick={handleEndCall} aria-label="End Call">
                               <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 9c-1.6 0-3.15.25-4.62.72v3.1c0 .39-.23.74-.56.9-.98.49-1.87 1.1-2.66 1.82-.08.08-.13.18-.13.29v3.47c0 .28.22.5.5.5C8.13 19.57 12 20 12 20s3.87-.43 7.5-1.2c.28 0 .5-.22.5-.5v-3.47c0-.11-.05-.21-.13-.29-.79-.72-1.68-1.33-2.66-1.82-.33-.16-.56-.51-.56-.9v-3.1C15.15 9.25 13.6 9 12 9z"/></svg>
                           </button>
                        </>
                    )}
                </div>
            </div>
        </div>
    );
};

const container = document.getElementById('root');
const root = createRoot(container!);
root.render(<App />);