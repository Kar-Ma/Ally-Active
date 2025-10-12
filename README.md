# Ally Active

## What is this?
Ally is an AI assistant designed to help blind and low-vision users by describing the world around them through a live camera feed. This version of Ally is proactive, meaning it can speak up without being prompted when it sees something it thinks the user should know about.

## Demo Video (Under 60 seconds)
Link to video: [https://youtu.be/TVeVhIzgT-E](https://youtu.be/TVeVhIzgT-E)

## Use of Gemini Models and Pipecat
*Requirement: You must use both Gemini models and Pipecat in this hackathon.*

I used Gemini models extensively for this project:
- **`gemini-2.5-flash-native-audio-preview-09-2025`**: This model powers the core real-time, low-latency conversational experience, processing both the audio from the user's microphone and the video frames from the camera.
- **`gemini-2.5-flash`**: This model is used for the "lookout" feature, where it analyzes a single frame with a specific JSON schema to determine if a target object is present.

I did not end up using Pipecat. I spent several hours attempting to integrate it, but I found it very difficult to build custom logic into it and unfortunately had to abandon it due to time constraints.

## Other Tools Used
I wanted to use other tools for capabilities like custom Text-to-Speech (TTS), but I ran out of time, largely due to the challenges faced with Pipecat. The entire application was built and deployed using Google's AI Studio.

## What Was Built During the Hackathon
I already have a version of Ally that is reactive—it waits for the user to ask a question before it responds.

For this hackathon, I built a **proactive Ally**. The goal was to create an assistant that can take the initiative, just like a human would, and alert the user to things in their environment without being asked. This required building the logic for the AI to analyze the scene and decide when to interrupt or provide unsolicited, helpful information.

## Feedback on Tools
- **Pipecat**: I was not happy with my experience. It was a significant time sink and I found it to be a major blocker in my progress.
- **AI Studio & Gemini API**: I am super happy with AI Studio, the Gemini models (especially the new live audio model), and the integrated "Build with AI Studio" feature. They made it possible to rapidly prototype and build this complex, real-time application.

## Live Link
A live link to try out the project will be available here.
