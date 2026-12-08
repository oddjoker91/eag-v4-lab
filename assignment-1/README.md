# Subscriptions Only for YouTube

A Chrome extension that replaces YouTube Home with recent regular uploads from your subscriptions whenever you open Home after opting in.

[Watch the demo on YouTube](https://www.youtube.com/watch?v=_orM6_OO_hs).

## Install in Chrome

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Choose **Load unpacked** and select the `extension` folder in this project.
3. Open YouTube and sign in. Open **Subscriptions Only for YouTube** from Chrome’s Extensions menu, turn on **Filter YouTube Home**, while on Home.

The switch starts off and is saved separately for each YouTube channel in this Chrome profile. Turning it off restores Home immediately. Turning it on while you’re on Home applies the filter immediately. If you turn it on elsewhere, it applies the next time you open Home, including on a fresh page load. Signed-out browsing, search results, and watch pages behave normally.

The filtered Home reads the first batch of YouTube’s [Subscriptions feed](https://support.google.com/youtube/answer/4489286) and groups videos into sections by subscription channel. Each channel shows one row of its newest videos. The number of visible cards adapts to the available width. Channels with newer uploads appear first, and each channel keeps its videos in feed order. It shows regular video cards with a duration and skips Shorts, live broadcasts, and upcoming premieres. Finished streams can appear as replays. The extension stores the opt-in locally and reads directly from YouTube using the current browser session. It has no backend and requires no API key. Account identification and video parsing depend on the format of YouTube’s signed-in pages.

## Update an existing install

Extract the new ZIP over your existing extension files. On `chrome://extensions`, click **Reload** on the extension card, then refresh your YouTube tab. Turn the slider on again if you had opted in before version 1.0.1. The new version identifies accounts using the current YouTube session when available.

## Verify locally

Run `node --test tests/extension.test.cjs` to check the feed parser and refresh behavior against fixtures. In Chrome, repeat the demo with a signed-in account that has both regular uploads and Shorts in its Subscriptions feed. Check that a different account starts off and signed-out Home works normally.

## Assignment demo

1. Start on regular YouTube Home. Open the extension and turn on the switch. Show the filtered Home feed appear immediately.
2. Reload Home to show the setting persists. Show the subscription uploads and a card’s channel. If your Subscriptions feed has a Shorts shelf, compare it with the filtered Home.
3. Run a search and play a video to show normal YouTube behavior. Return to Home and reload, then turn the switch off to show normal Home immediately.
4. Upload the recording to YouTube with a visibility that lets the reviewer open it, and verify the link in an incognito window.

Suggested caption: “A Chrome extension that remembers my opt-in and shows subscription videos without Shorts on YouTube Home.”
