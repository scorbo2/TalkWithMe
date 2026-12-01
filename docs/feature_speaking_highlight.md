# Speaking-bubble highlight

**Speaking-bubble highlight**: while a message's audio is playing, its bubble is brightened — `tts.js` (both playback queues) and `chat.js` (`playPersistedAudio`) toggle a `.speaking` class on the message row, located by its `data-message-id`, for the duration of playback. A per-message refcount (`speakingMessageIds` in `chat.js`) keeps the highlight on while two sources of the same message overlap (double-clicked play button, or a manual play during the message's still-finishing live TTS); in streaming mode the highlight survives the 80 ms inter-sentence gap because the end of sentence N and the start of sentence N+1 run in the same tick. A row deleted (or the room switched away) mid-playback degrades to a no-op — Web Audio keeps playing either way; only the top-bar stop button (or natural end) halts it. Locked in by `tests/test_speaking_highlight.js`.

## Rules for anyone touching playback

- The highlight is **derived from the row's `data-message-id`**, so anything that changes
  how a row is stamped or rendered changes the highlight.
- Toggle it through `setSpeakingHighlight` / `beginSpeaking` / `endSpeaking` in
  `static/chat.js` — never by adding or removing `.speaking` at a call site. The refcount
  is the feature: two overlapping sources of one message must not let the first `off`
  win.
- Both playback queues in `static/tts.js` **and** `playPersistedAudio` in `static/chat.js`
  participate. A new queue that highlights directly (rather than through those helpers) is
  a highlight that double-toggles.
- Halting audio is *not* the highlight's job: a row deleted mid-playback, or a room switch,
  degrades to a no-op while Web Audio keeps playing. Only the top-bar stop button (or
  natural end) halts it — see [feature_stop_button.md](feature_stop_button.md).

## Where it is locked in

`tests/test_speaking_highlight.js` (plain Node): the playback queues in `static/tts.js` plus
`setSpeakingHighlight`/`beginSpeaking`/`endSpeaking`/`playPersistedAudio` in `static/chat.js`.
It pins the 80 ms inter-sentence gap survival as a same-tick end/start pair, so a change that
makes the gap asynchronous drops the highlight between sentences.
