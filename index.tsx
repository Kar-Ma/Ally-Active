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

const App = () => {
    const [status, setStatus] = useState('Ready to Start');
    const [isCallActive, setIsCallActive] = useState(false);
    const [isScreenSharing, setIsScreenSharing] = useState(false);
    const [callStartTime, setCallStartTime] = useState<number | null>(null);
    const [timer, setTimer] = useState('00:00');
    const [isLookoutActive, setIsLookoutActive] = useState(false);
    const [lookoutTarget, setLookoutTarget] = useState<string | null>(null);

    // --- Refs for various objects ---
    const videoRef = useRef<HTMLVideoElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const ai = useRef<GoogleGenAI | null>(null);
    const sessionPromiseRef = useRef<Promise<{
        close: () => void;
        sendRealtimeInput: (input: { media: Blob; }) => void;
        sendToolResponse: (response: any) => void;
    }> | null>(null);
    
    // Audio contexts
    const inputAudioContextRef = useRef<AudioContext | null>(null);
    const outputAudioContextRef = useRef<AudioContext | null>(null);
    
    // Media and processing nodes
    const mediaStreamRef = useRef<MediaStream | null>(null);
    const scriptProcessorRef = useRef<ScriptProcessorNode | null>(null);
    const mediaStreamSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
    
    // Intervals
    const frameIntervalRef = useRef<number | null>(null);
    const lookoutIntervalRef = useRef<number | null>(null);

    // Audio playback queue
    const audioPlayback = useRef<{ nextStartTime: number, sources: Set<AudioBufferSourceNode> }>({ nextStartTime: 0, sources: new Set() });

    useEffect(() => {
        if (API_KEY) {
            ai.current = new GoogleGenAI({ apiKey: API_KEY });
        } else {
            setStatus("API Key not found.");
        }
    }, []);
    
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

    const stopAllMedia = useCallback(() => {
        if (mediaStreamRef.current) {
            mediaStreamRef.current.getTracks().forEach(track => track.stop());
            mediaStreamRef.current = null;
        }
        if (frameIntervalRef.current) {
            clearInterval(frameIntervalRef.current);
            frameIntervalRef.current = null;
        }
         if (lookoutIntervalRef.current) {
            clearInterval(lookoutIntervalRef.current);
            lookoutIntervalRef.current = null;
        }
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
    }, []);

    const handleEndCall = useCallback(async () => {
        setStatus('Ending Call...');
        if (sessionPromiseRef.current) {
            const session = await sessionPromiseRef.current;
            session.close();
            sessionPromiseRef.current = null;
        }
        stopAllMedia();
        setIsCallActive(false);
        setIsScreenSharing(false);
        setIsLookoutActive(false);
        setLookoutTarget(null);
        setCallStartTime(null);
        setStatus('Call Ended');
    }, [stopAllMedia]);

    const handleStopLookout = useCallback(async () => {
        if (!isLookoutActive) return;
        console.log("Stopping lookout mode.");
        setIsLookoutActive(false);
        setLookoutTarget(null);
        if (lookoutIntervalRef.current) {
            clearInterval(lookoutIntervalRef.current);
            lookoutIntervalRef.current = null;
        }
        setStatus("Lookout cancelled. Speak now.");
        return { result: "OK, lookout mode stopped." };
    }, [isLookoutActive]);

    const performLookoutCheck = useCallback(async () => {
        if (!ai.current || !canvasRef.current || !lookoutTarget) return;

        const canvas = canvasRef.current;
        canvas.toBlob(async (blob) => {
            if (!blob) return;

            const reader = new FileReader();
            reader.onload = async (event) => {
                const base64Data = (event.target?.result as string)?.split(',')[1];
                if (!base64Data) return;

                const imagePart = { inlineData: { mimeType: 'image/jpeg', data: base64Data } };
                const textPart = { text: `Is a ${lookoutTarget} visible in this image? Respond with ONLY "success" or "fail".` };

                try {
                    const response = await ai.current!.models.generateContent({
                        model: 'gemini-2.5-flash',
                        contents: { parts: [textPart, imagePart] },
                    });

                    const resultText = response.text.trim().toLowerCase();
                    console.log("Lookout check:", resultText);

                    if (resultText.includes('success')) {
                         // Ask for location in a separate call
                         const locationResponse = await ai.current!.models.generateContent({
                            model: 'gemini-2.5-flash',
                            contents: { parts: [{text: `Describe the location of the ${lookoutTarget} in this image using a clock-face direction and approximate distance.`}, imagePart] },
                        });
                        const locationText = locationResponse.text.trim();
                        
                        const utterance = new SpeechSynthesisUtterance(`I see the ${lookoutTarget}. ${locationText}`);
                        speechSynthesis.speak(utterance);
                        handleStopLookout();
                    } else {
                        playBoop();
                    }
                } catch (error) {
                    console.error("Error during lookout check:", error);
                    playBoop();
                }
            };
            reader.readAsDataURL(blob);
        }, 'image/jpeg', 0.5);

    }, [lookoutTarget, handleStopLookout, playBoop]);

    const handleStartLookout = useCallback(async (targetObject: string) => {
        console.log("Starting lookout for:", targetObject);
        setIsLookoutActive(true);
        setLookoutTarget(targetObject);
        setStatus(`Looking for a ${targetObject}...`);

        if (lookoutIntervalRef.current) clearInterval(lookoutIntervalRef.current);
        lookoutIntervalRef.current = window.setInterval(performLookoutCheck, 2000);
        return { result: `OK, I am now looking for a ${targetObject}.` };
    }, [performLookoutCheck]);

    const handleMessage = useCallback(async (message: LiveServerMessage) => {
        if (message.toolCall) {
            for (const fc of message.toolCall.functionCalls) {
                let toolResponse;
                if (fc.name === 'startLookout') {
                    // Fix: Cast fc.args.targetObject to string, as expected by handleStartLookout.
                    toolResponse = await handleStartLookout(fc.args.targetObject as string);
                } else if (fc.name === 'stopLookout') {
                    toolResponse = await handleStopLookout();
                }
                if (sessionPromiseRef.current) {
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
        
        if(message.serverContent?.interrupted) {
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
    }, [handleStartLookout, handleStopLookout]);
    
    const startFrameSending = useCallback((stream: MediaStream) => {
        if (frameIntervalRef.current) clearInterval(frameIntervalRef.current);

        const video = videoRef.current;
        const canvas = canvasRef.current;
        if (!video || !canvas) return;

        video.srcObject = stream;
        video.onloadedmetadata = () => {
             frameIntervalRef.current = window.setInterval(() => {
                if (video.readyState < 2) return;
                
                const context = canvas.getContext('2d');
                if (!context) return;
                
                canvas.width = video.videoWidth;
                canvas.height = video.videoHeight;
                
                context.save();
                if (!isScreenSharing) {
                    context.scale(-1, 1); 
                    context.drawImage(video, -canvas.width, 0, canvas.width, canvas.height);
                } else {
                    context.drawImage(video, 0, 0, canvas.width, canvas.height);
                }
                context.restore();
                
                // Only send frames if not in lookout mode
                if (!isLookoutActive) {
                    canvas.toBlob(
                        (blob) => {
                            if (blob && sessionPromiseRef.current) {
                                const reader = new FileReader();
                                reader.onload = async (event) => {
                                    const base64Data = (event.target?.result as string)?.split(',')[1];
                                    if (base64Data) {
                                        sessionPromiseRef.current?.then((session) => {
                                            session.sendRealtimeInput({ media: { data: base64Data, mimeType: 'image/jpeg' } });
                                        });
                                    }
                                };
                                reader.readAsDataURL(blob);
                            }
                        }, 'image/jpeg', 0.8
                    );
                }
            }, 1000 / 2); // 2 FPS
        };
    }, [isScreenSharing, isLookoutActive]);

    const handleStartCall = async () => {
        if (!ai.current) {
            setStatus("AI not initialized.");
            return;
        }
        
        setStatus('Connecting...');
        setIsCallActive(true);
        setCallStartTime(Date.now());

        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
            mediaStreamRef.current = stream;
            
            inputAudioContextRef.current = new (window.AudioContext)({ sampleRate: 16000 });
            outputAudioContextRef.current = new (window.AudioContext)({ sampleRate: 24000 });
            
            sessionPromiseRef.current = ai.current.live.connect({
                model: 'gemini-2.5-flash-native-audio-preview-09-2025',
                callbacks: {
                    onopen: () => {
                        setStatus('Connected. Speak now.');
                        if (!inputAudioContextRef.current) return;
                        const source = inputAudioContextRef.current.createMediaStreamSource(stream);
                        mediaStreamSourceRef.current = source;
                        const scriptProcessor = inputAudioContextRef.current.createScriptProcessor(4096, 1, 1);
                        scriptProcessorRef.current = scriptProcessor;
                        
                        scriptProcessor.onaudioprocess = (audioProcessingEvent) => {
                            const inputData = audioProcessingEvent.inputBuffer.getChannelData(0);
                            const pcmBlob = createBlob(inputData);
                            if (sessionPromiseRef.current) {
                                sessionPromiseRef.current.then((session) => {
                                    session.sendRealtimeInput({ media: pcmBlob });
                                });
                            }
                        };
                        source.connect(scriptProcessor);
                        scriptProcessor.connect(inputAudioContextRef.current.destination);
                    },
                    onmessage: handleMessage,
                    onerror: (e: ErrorEvent) => {
                        console.error("Session error:", e);
                        setStatus("Connection error.");
                        handleEndCall();
                    },
                    onclose: (e: CloseEvent) => {
                        console.log("Session closed");
                        handleEndCall();
                    },
                },
                config: {
                    responseModalities: [Modality.AUDIO],
                    tools: [{functionDeclarations: [startLookoutFunctionDeclaration, stopLookoutFunctionDeclaration]}],
                    systemInstruction: `You are Ally, a friendly and helpful AI assistant for blind and low-vision users. You analyze a live stream of images, which could be from a camera or a screen share. When the user asks you to "look out for" or "find" an object, you MUST call the 'startLookout' function with the specified object. For example, if they say "look for my keys", call 'startLookout' with 'targetObject: "keys"'. When the user says "stop looking", "cancel", or a similar phrase, you MUST call the 'stopLookout' function. For general questions like "what do you see?", describe the scene concisely, focusing on key objects. If a user asks a question not related to the visual feed, answer it helpfully. Always be polite and direct.`,
                },
            });

            startFrameSending(stream);

        } catch (err) {
            console.error("Error starting call:", err);
            setStatus("Permission denied or device error.");
            setIsCallActive(false);
        }
    };
    
    const handleToggleScreenShare = async () => {
        if (!isCallActive) return;

        if (isScreenSharing) {
            if (frameIntervalRef.current) clearInterval(frameIntervalRef.current);
            mediaStreamRef.current?.getTracks().forEach(track => track.stop());
            
            try {
                const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
                mediaStreamRef.current = stream;
                setIsScreenSharing(false);
                setStatus("Switched to camera");
                startFrameSending(stream);
            } catch (err) {
                 console.error("Could not switch back to camera:", err);
                 handleEndCall();
            }
        } else {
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
                    handleToggleScreenShare(); 
                }

            } catch (err) {
                console.error("Could not start screen sharing:", err);
                setStatus("Screen share failed.");
            }
        }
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