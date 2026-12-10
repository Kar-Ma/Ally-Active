# Ally Active

A prototype of a proactive AI assistant for blind and low-vision people. Ask it to look out for something, carry on with what you were doing, and it speaks up when the thing comes into view.

[![Watch the 60 second demo](https://img.youtube.com/vi/TVeVhIzgT-E/maxresdefault.jpg)](https://youtu.be/TVeVhIzgT-E)

[Watch the 60 second demo](https://youtu.be/TVeVhIzgT-E)

## Why

[Ally](https://www.ally.me) is reactive: it waits for a question before it answers. A person helping you would not wait. If you had asked them to keep an eye out for your keys, they would tell you the moment they saw them.

This prototype explores that one behaviour. It was built at a hackathon in October 2025.

## How it works

- You talk to Ally over a live audio and video session, and it describes what the camera sees.
- Say "find my keys" or "look out for a soda can" and the live model calls a `startLookout` function with the object's name instead of answering.
- While the lookout is on, the app sends a camera frame to a second, faster model every two seconds and asks one question: is the object in the image? The answer comes back as JSON.
- When the object is found, the result goes back into the live session and Ally says so, with a clock-face direction ("I see the keys, at two o'clock").
- Say "stop looking" to cancel.

Two Gemini models do the work:

| Model | Job |
| --- | --- |
| `gemini-2.5-flash-native-audio-preview-09-2025` | The live conversation: microphone audio and camera frames in, speech out |
| `gemini-2.5-flash` | The lookout check on single frames, with a JSON response schema |

The whole app is one React file, [index.tsx](index.tsx).

## Run it

You need Node.js and a [Gemini API key](https://aistudio.google.com/apikey).

    npm install
    echo "GEMINI_API_KEY=your-key" > .env.local
    npm run dev

Open http://localhost:3000 and allow camera and microphone access.

## Status

A hackathon prototype, kept here as a record of the idea. It is not maintained, and the preview model it uses may stop being available.

The key is compiled into the page, so run it locally and do not deploy it with your own key.

Made by [Karthik Mahadevan](https://karthikmahadevan.com), founder of [Envision](https://www.letsenvision.com).

## License

[MIT](LICENSE)
