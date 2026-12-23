# Claude Web YouTube Connector

A remote MCP server that gives Claude on the web and in the Claude apps the
YouTube tools that the [`work-with-youtube`](https://github.com/DRanger666/claude-code-youtube-skill)
skill gives Claude Code: searching YouTube, with views and likes; captions in
the language spoken in the video; a speech-to-text transcript, with speakers,
for a video without usable captions; still frames, such as slides or on-screen
text, for Claude to look at itself; and Gemini, which can watch a clip. Both
models are reached through OpenRouter.

claude.ai can use only connectors it reaches over the internet. This server is
meant to run on your own computer, published through a tunnel (Tailscale Funnel,
ngrok, or both), rather than on a rented server. That keeps your API keys on
your computer, costs nothing while idle, and lets YouTube see an ordinary
home connection; YouTube often blocks caption requests from data centers. The
cost is that the connector works only while that computer is on and awake.

The server adds no YouTube or Gemini logic of its own. It runs the installed
skill's `scripts/search.py`, `scripts/youtube_video.mjs`, `scripts/stills.py`,
`scripts/gemini_video.py`, `scripts/transcribe.py` and `scripts/store.py`, so Claude Code
and Claude on the web behave the same way, and a fix to the skill reaches both.

## Tools

| Tool | What it does |
|---|---|
| `search_youtube` | Videos, channels or playlists by words, across YouTube or inside one channel, with each video's length, views, likes and number of comments; a channel alone gives its newest videos, a playlist alone its videos. It needs the skill's YouTube Data API key; nothing is saved |
| `get_views_likes_and_comment_counts` | The views, likes and number of comments of up to 50 given videos, as they stand now, with their title, channel, date and length; needs the same key, takes none of the day's searches, and nothing is saved |
| `get_title_length_caption_language_and_saved_work` | Title, channel, length, which spoken-language captions exist, and in one line what the store has saved for the video (the skill's `store.py brief`); Claude is asked to call it once when a video first comes up in a chat |
| `get_youtube_captions` | Spoken-language captions as timestamped paragraphs, for the whole video or a time range; never machine-translated. The first read keeps the whole track in the store, and later reads come from there without asking YouTube |
| `ask_gemini_about_video_clip` | A question about one clip of a video, sent as 360p video with its sound; the answer is always saved in the store |
| `transcribe_video_speech` | A speech-to-text transcript of a video's sound by Microsoft's MAI-Transcribe 2.5, the whole video in one request unless a span is given: lines with video time and a speaker number; no doubt marks, which the tool's description tells Claude; saved in the store like `ask_gemini_about_video_clip`'s answers |
| `get_video_frames_at_times` | The frames at the times Claude gives, up to 20 in a call, as pictures in the chat, at the video's kept resolution (720p for most): Claude looks at them itself, so it is free; nothing is saved |
| `list_saved_videos` | The videos in the store: title, saved answers, kept media and their size, last use |
| `list_saved_transcripts_and_answers` | One video's saved answers (span, settings, date, state, and how each finished request ended) and kept media, and this server's requests for it |
| `read_saved_transcript_or_answer` | One saved answer, its record, or its reply (a transcript's every word's times, the caption events); with `start`/`end`, only the part of a timed one in that span |
| `delete_downloaded_video_and_audio` | Delete a video's kept media, or only its video stream; its answers stay |
| `delete_saved_transcript_or_answer` | Delete one saved answer and its record, when the user asks |
| `copy_saved_transcript_or_answer_to_user_files` | Copy one saved answer (a Gemini answer, a transcript or kept captions) to a file in the saved-files folder, when the user asks; copied on the computer, not through the chat |
| `list_user_files` | The files in the saved-files folder |
| `read_user_file` | One saved file |
| `save_text_to_user_file` | Text from the chat, such as notes or a summary, saved to a file |

## The store

The skill's scripts keep everything a request gives in its store,
`~/YouTube_store` (or `$YOUTUBE_STORE`), shared with Claude Code: one folder
per video, with every answer (Gemini's, one-off questions included, the
speech-to-text transcripts, and the video's captions from YouTube), each once
and with its record beside it, and the video's media. The connector reads,
copies and deletes there only through the skill's `store.py`, passing video IDs
after `--`. Media are deleted only when Claude is asked to, answers only when
the user asks. The layout, and what is kept and why, is in the skill's README
("The store") and its `scripts/STORE_README.md`.

The skill downloads each video's media once, the first time a request needs
them: the audio track alone for a transcript, the 720p video stream (no sound)
and the audio track for a question or stills. Only one download runs at a time,
for Claude Code and the connector together. The download runs inside the
request's job, so a first request on a long video can take minutes (about 2.5
for 78 minutes); the `wait` setting's description tells Claude to start it with
`wait: false`. `get_video_frames_at_times` has no job: a call that a download
outlasts says so, the download goes on, and Claude calls again. A download has
no time limit while it is receiving data: the skill stops it only when nothing
has arrived for 2 minutes (see the skill's README, "Media"). A job's own limit
is 3 hours, a backstop against a hung process only, set well above what a long
video's download takes. Before a download, its size is checked against the
store's limits (5 GB of kept media, 5 GB of disk left free, in its
`settings.json`). Over the media limit, the request is refused with the kept
videos listed least recently used first, and the refusal itself tells Claude to
ask the user what to delete, or whether to send the request again with
`allow_over_media_limit`. The free-space limit is never passed.

## The saved-files folder

The saved-files folder is the store's `files/` (`~/YouTube_store/files`, or
`$YOUTUBE_STORE/files`), shared with Claude Code. It holds what the user chose
to keep, and anything they put there for Claude to read. Everything a request
gives, captions included, is kept once, in the store;
`copy_saved_transcript_or_answer_to_user_files` copies a saved answer into the
folder when the user asks (the skill's `store.py copy`), and
`save_text_to_user_file` writes Claude's own notes or summaries. No request tool
writes a copy of its own: it would be made before anyone had read the answer,
and the store would know nothing about it. `list_user_files` and
`read_user_file` work in the same folder. Paths are relative to it, paths that
leave it are refused, and an existing file is replaced only when Claude sets
`overwrite`. So these four tools reach `files/` and nothing else in the store,
which also holds the YouTube session and every record; answers are read through
`read_saved_transcript_or_answer`.

## What Claude is told, and where

On claude.ai a chat starts with the tools' names and nothing else. Claude loads
the tools whose names fit, and only then has their descriptions, whole. The
server's instructions reach it together with the result of the first of the
server's tools that it runs, since claude.ai asks the server for nothing before
that, and only their first 4,095 characters, then "… [truncated]" (measured, not
documented). Claude Code has the instructions from the start. claude.ai keeps a
copy of the tool list, which it often fetches again when it runs a tool, but not
always: after a change to the tools, disconnect and connect the connector in its
settings, and use a new chat. Everything Claude is told also stays in the chat's
context, where text that does not apply to the moment can mislead. So guidance
is placed by when Claude needs it:

- **For the first choice: the tool's name.** It is a verb and then exactly what
  the tool gives or changes, and where it goes if it goes somewhere, however
  long that makes it (the limit is 128 characters, of which the connector's own
  name takes up to 38). Words that could mean anything, such as info, material
  or stats, are left out, and so is a name that only says which model answers.
  Asked for a video's views, Claude once loaded a tool called `video_info`,
  found no views in it, and left this connector for another, although one of its
  other tools could answer, under a name that did not say so.
- **For every later choice: the server's instructions.** What each tool is for,
  every one of them (a test checks that, and that the text stays under the cut),
  then the rules that span the tools (those needed from the first call are in
  the tools' descriptions too): captions first, `transcribe_video_speech` for
  speech without them or for who said what; for what is shown,
  `get_video_frames_at_times`, at times found by an
  `ask_gemini_about_video_clip` overview or, without Gemini, from what is said,
  and only Gemini for motion; `get_title_length_caption_language_and_saved_work`
  once when a video first comes up, since it shows what is saved; every request
  is paid and a saved answer is not, so use one when it covers the need, and ask
  for small clips; change a failed request rather than repeat it; settings unset
  at first, changed for a stated reason; `wait: false` for requests in parallel;
  say what came from which model and what remains uncertain; delete only with
  the user; save only what the user wants kept.
- **While using a tool: its description and its settings' descriptions.** For
  example how `ask_gemini_about_video_clip` sees and hears a clip, how to judge
  a transcript, how small a text can be read in `get_video_frames_at_times`, and
  what the states in `list_saved_transcripts_and_answers` mean.
- **After a result: the result or the error itself.** The refusal over the
  media limit, "try again in a few minutes" for an overloaded Gemini, the
  advice on a cut-off answer, and "top up the balance" come from the skill's
  scripts with what to do next.

## Long requests

claude.ai stops waiting for a tool after
[240 seconds](https://claude.com/docs/connectors/building#design-within-the-size-and-timeout-limits),
and runs one tool call at a time. A request to Gemini or to the
speech-to-text model can take longer, so each one runs as a job, and the
skill's script saves its answer in the store:

- By default the call waits up to 200 seconds. If the answer arrives, Claude
  gets it; if not, Claude gets the answer's name in the store and the request
  keeps running.
- With `wait: false` the call returns within 2 seconds, so Claude can start
  several requests and collect them later. Three requests run at a time; the
  rest queue. The script names an answer only once its media are ready, so for a
  first request on a video, which downloads first, the call returns before the
  name exists, and `list_saved_transcripts_and_answers` shows the job getting
  its media until then. Waiting for the name instead would hold a first request
  through the whole download, past claude.ai's limit on a long video.
- `list_saved_transcripts_and_answers` shows each answer's state: running, ok,
  `partial` (cut off at Gemini's output limit) or failed (only its record), and
  for each request that reached Gemini the summary line's finish reason, tokens
  and cost, which a `wait: false` call never returns itself. It also lists this
  server's requests for the video since it started, which covers what the store
  cannot show: requests still queued here, and ones that failed before reaching
  Gemini, such as a download refused over the media limit, with the whole error,
  which for that refusal lists the kept videos to choose from.
- An identical request (same video, span, prompt and settings) sent
  while one is running, from here or from Claude Code, waits for it and returns
  its answer; `repeat` sends it anyway.
- Jobs end if the server restarts. The store marks a running request with its
  process ID, so a request whose process is gone does not show as running.
- The service log has a line for each Gemini attempt (the HTTP status and the
  time taken) and a summary of each request (settings, finish reason, tokens
  for input, thinking and answer, and the cost). Claude gets the summary with
  the answer, or after the error.
- The full record of every request, including Gemini's summary of its own
  thinking, is kept by the skill's script beside the answer and in the store's
  `gemini-requests.jsonl`, with the caller given as `connector`; see the
  skill's README.
- Every request to YouTube that
  `get_title_length_caption_language_and_saved_work` and `get_youtube_captions`
  make is recorded by the skill's script in the store's
  `youtube-requests.jsonl`, also with the caller `connector`, and YouTube's
  whole reply to one that was not ok is kept in `youtube-replies/`; see the
  skill's README.
- The connector uses the same YouTube session as Claude Code, kept by the
  skill's script in the store's `youtube-session/`, so a restart does not start
  a new one, and a session Claude Code renewed is taken up on the next call.
  When YouTube's bot check refuses a video, the script asks again for about a
  minute, with a new session for the last two tries, before
  `get_title_length_caption_language_and_saved_work` or `get_youtube_captions`
  report the error; see the skill's README.

## Gemini settings

`ask_gemini_about_video_clip` takes optional settings, which the skill's script
passes to Gemini and records with the request:

| Setting | Unset means |
|---|---|
| `thinking_level` | the script's default, `medium` |
| `max_output_tokens` | the model's own maximum |
| `model` | the script's default model, an OpenRouter model ID |
| `note` | no note; otherwise Claude's reason for its settings, kept in the record |
| `allow_over_media_limit` | the kept-media limit applies; set only after the user agrees |
| `repeat` | an identical running request is waited for and its answer returned |

The defaults live in the script only. The server's instructions ask Claude to
leave the settings unset at first, to change one for a reason it tells you and writes in
`note`, and to change the model only with you, so that settings are worked out
together from what the results report.

## Requirements

- The [`work-with-youtube`](https://github.com/DRanger666/claude-code-youtube-skill)
  skill, commit `e2a084d` or later, installed on the same Linux computer by
  following its README. The connector runs the skill's scripts, so it needs what
  the skill's
  [Requirements](https://github.com/DRanger666/claude-code-youtube-skill#requirements)
  list: Python, Node.js, yt-dlp, uv and ffmpeg.
- The skill's keys, which the scripts read from `~/.claude/secrets/`; the
  connector has no keys of its own. Without a key, only its tools fail:

  | Key | Tools that need it |
  |---|---|
  | YouTube Data API, free | `search_youtube`, `get_views_likes_and_comment_counts` |
  | OpenRouter, paid | `transcribe_video_speech`, `ask_gemini_about_video_clip` |

- Node.js 24 or later for the server itself. `npm ci` installs its libraries,
  listed under [Versions and updates](#versions-and-updates).
- systemd, to run the server as a service, and `jq` for one command in
  [Install](#install).
- A tunnel, or two: [Tailscale](https://tailscale.com), with HTTPS certificates
  and Funnel allowed for your tailnet in the admin console, or
  [ngrok](https://ngrok.com), whose free plan is enough. See
  [Choosing a tunnel](#choosing-a-tunnel).
- A claude.ai plan that allows custom connectors.

### The skill is a runtime dependency

Dependencies run one way: the connector uses the skill, and the skill never
uses the connector. Everything about YouTube, Gemini and the store belongs to
the skill, even when only the connector needs it; the connector keeps only
what makes it a claude.ai server: the tools and what they tell Claude, sign-in,
the folder for saved files, and the queue of requests.

The connector runs the skill as installed, not a copy of its own, so an update
to the skill reaches it at once, and the two must agree on the scripts'
arguments, on the lines they write to stderr, on the lines `stills.py` prints
for its pictures, and on the functions `youtube_video.mjs` exports, which the
server checks for when it starts. At startup the server runs `gemini_video.py`,
`transcribe.py`, `stills.py` and `search.py`, each with every argument it can
send and one deliberate fault (an empty clip, an empty span, something that is
not a video, dates in the wrong order), which the script rejects after reading the arguments and before doing anything
else, and asks the store script for its help text. If a script rejects an
argument instead, the server refuses to start and says which;
the service log shows it. `npm test` runs the same check.

This coupling across two repositories is a deliberate, temporary shortcut,
not the intended design. It kept one implementation while the tools were
changing quickly. The check covers the arguments only; the stderr lines are
covered only by the skill's own tests. When you change either side, change the
other in the same piece of work and run both test suites. Revisit the design if
a third program comes to use the scripts, if others install the connector, or
if the interface keeps changing.

## Install

```sh
git clone https://github.com/DRanger666/claude-web-youtube-connector
cd claude-web-youtube-connector
npm ci
npm test
npm run set-passphrase
```

The passphrase is what you will type when Claude asks you to sign in. It is
stored only as a scrypt hash.

Tell the server its public addresses. With Tailscale, that is the machine's
name; with ngrok, the address under **Domains** in ngrok's dashboard. For both,
write them on one line with a space between:

```sh
TAILSCALE=https://$(tailscale status --json | jq -r '.Self.DNSName | rtrimstr(".")')
NGROK=https://YOUR-NAME.ngrok-free.dev
mkdir -p ~/.config/claude-web-youtube-connector
echo "PUBLIC_URL=$TAILSCALE $NGROK" > ~/.config/claude-web-youtube-connector/env
```

Install it as a systemd user service, filling in where the repository is, and
start it:

```sh
mkdir -p ~/.config/systemd/user
sed "s|@REPO@|$PWD|" deploy/claude-web-youtube-connector.service \
  > ~/.config/systemd/user/claude-web-youtube-connector.service
systemctl --user daemon-reload
systemctl --user enable --now claude-web-youtube-connector
```

The service starts when you log in. To start it at boot without a login, run
`loginctl enable-linger` once.

## Choosing a tunnel

The connector serves every address in `PUBLIC_URL` at once: the same tools,
store, passphrase and queue behind each. With two tunnels running, an outage of
one needs only a switch in claude.ai, and no change on the computer.

| | Tailscale Funnel | ngrok, free plan |
|---|---|---|
| Who can read the traffic | nobody on the way: the encryption ends on your computer | ngrok: the encryption ends on its servers |
| Limits | none that affect this use | 1 GB and 20,000 requests a month; a still is about 0.2 MB, and text is negligible |
| Reliability | good, except that Tailscale picks the public relays, and when one of them fails, some calls fail until Tailscale repairs it | every call arrived in testing, over a short time |

Tailscale works well for this, and is the private one. ngrok is the second
option because trouble with a Tailscale relay has been seen to last for days,
and nothing on the computer can avoid a bad relay.

What passes through ngrok includes the passphrase, when you sign in, and every
result. By default ngrok's Traffic Inspector keeps only facts about each request
(for 24 hours on the free plan), not its contents: leave its **full capture**
mode off.

### Tailscale Funnel

```sh
tailscale funnel --bg 8790
```

### ngrok

Install [ngrok](https://ngrok.com/download) and give it your account's token, as
its dashboard shows. Then run it as a service, with `NGROK` set as above:

```sh
sed "s|@NGROK@|$(command -v ngrok)|; s|@ADDRESS@|$NGROK|" \
  deploy/claude-web-youtube-connector-ngrok.service \
  > ~/.config/systemd/user/claude-web-youtube-connector-ngrok.service
systemctl --user daemon-reload
systemctl --user enable --now claude-web-youtube-connector-ngrok
```

### Check them

```sh
npm run check-routes
```

This asks every public address of each tunnel by itself, three times, and says
which route to use. It measures from your computer; Claude's requests start
elsewhere, so a route it calls working can still fail for Claude, though a dead
relay shows.

## Versions and updates

| | Version | Updated |
|---|---|---|
| `@modelcontextprotocol/server`, `/node` and `/express` (the MCP protocol, and its checks on every request), Express (the web server), express-rate-limit (limits on the sign-in pages), Zod (checks what the tools are given) | locked exactly, in [`package.json`](package.json) and, with every package they bring, [`package-lock.json`](package-lock.json) | by hand |
| `@modelcontextprotocol/client` (the tests' own client) | the same | by hand, with the server's |
| Node.js | 24 or later | with the system |
| the `work-with-youtube` skill | the commit under [Requirements](#requirements), or later; checked when the server starts | by hand, with this repository |
| yt-dlp, youtubei.js, ffmpeg | the skill's: see its [Versions and updates](https://github.com/DRanger666/claude-code-youtube-skill#versions-and-updates) | as described there |
| Tailscale, ngrok | not tied to a version | with the system, or as each describes |

The libraries are locked so that an install today and one in a year run the same
code. Since the server is reachable from the internet, a security notice is the
main reason to update them; the other is a change in how claude.ai talks to MCP
servers. The server speaks one version of the
[MCP specification](https://modelcontextprotocol.io/specification/2026-07-28),
2026-07-28, which claude.ai and Claude Code both use, and refuses a client that
knows only an earlier one. To see what is new, and to move to a version:

```sh
npm outdated
npm audit
npm install --save-exact PACKAGE@VERSION
```

Then run `npm test`, restart the service, and call a tool from claude.ai. A
notice can be about something the server does not use, such as Windows or another
hosting service, so read what it affects.

How claude.ai behaves (when it passes on the instructions, and how much of them)
is in part measured, not documented, and can change without notice.
This README says so wherever it relies on such a measurement.

## Connect Claude

In claude.ai, open Settings → Connectors → Add custom connector. Add one
connector for each tunnel, named after its route, so that a call shows which way
it went:

| Name | Address |
|---|---|
| YouTube via Tailscale | `https://YOUR-MACHINE.YOUR-TAILNET.ts.net/mcp` |
| YouTube via ngrok | `https://YOUR-NAME.ngrok-free.dev/mcp` |

- Sign-in method: keep **OAuth**, which claude.ai detects.
- OAuth client: keep **Claude's OAuth client (CIMD)**, also called **Use
  Claude's published identity**. It is the only kind the server accepts.
- claude.ai may warn that the server took longer than 5 seconds and that some
  checks were skipped. The delay is in the route through Tailscale's relays;
  in testing, the connection worked despite the warning.

Connect, type your passphrase on the page titled "YouTube connector", and choose
Allow. The page says who is asking and which site it returns to, which for Claude
is `claude.ai`. On the way to it, ngrok's free plan shows a warning page of its
own; continue to the site. Sign in once for each connector, since a sign-in is
good for one address. The connector then works in claude.ai, in the Claude apps,
and in Claude Code signed in with the same account.

### Switching routes

Keep both connectors signed in and only one turned on: in a chat, open **+** →
Connectors (under Plugins in some versions), and turn one off and the other on.
Outside a project, the choice also holds for new chats. Turning a connector off
keeps its sign-in; disconnecting it does not. With both on, Claude has every tool
twice.

A request started over one route can be collected over the other, because both
lead to the same store. After a paid call that failed on the way, look in
`list_saved_transcripts_and_answers` before sending it again: it may have run.

## Keeping it reachable

The connector answers only while its computer is on, awake and online. A laptop
that sleeps on battery, or when its lid closes, takes the connector with it, so
check the power settings.

The Tailscale route also needs the computer to stay signed in to Tailscale. A
device's Tailscale key expires, after 180 days by default, and the public
address stops working until you sign in again, although the connector itself
keeps running. To renew the key, run `tailscale up` and open the link it prints.
To keep it from expiring, choose **Disable Key Expiry** in the machine's menu in
Tailscale's admin console; the key then works until you remove the machine, so a
copy of it would too.

When Claude says the connector cannot be reached, run `npm run check-routes`. It
says whether the connector is running, and which routes work. Then:

- If one route works, switch to it in claude.ai.
- If Tailscale is down, `tailscale status` says `Logged out` when the key has
  expired. If it is unreliable, one of its relays is failing, which only
  Tailscale can repair.
- If ngrok is down, `journalctl --user -u claude-web-youtube-connector-ngrok`
  says why, for example that the month's quota is used up.

## Sign-in and what is exposed

Every MCP request needs a token, which the server gives to whoever types the
passphrase. A token opens only the address it was given for. Access tokens last
an hour; refresh tokens last 90 days and are replaced each time Claude uses one,
so a connector in use stays signed in.

Anyone who finds an address can:

- read the sign-in page, the public OAuth metadata, and `/health`
- open a sign-in page in Claude's name, though a code from it goes only where
  Claude's own published details say: to claude.ai, or, for Claude Code, to a
  program on the computer where the page is open, which the page then warns about
- guess the passphrase ten times an hour; after that sign-in is closed to
  everyone, you included, until the hour has passed

`src/auth.js` is the server's own OAuth authorization server, small because it
serves one person and one kind of client. It follows the authorization part of
the MCP specification: a client is named by the address of a document that
describes it ([Client ID Metadata Document](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)),
which the server reads from claude.ai or claude.com and nowhere else; there are
no client passwords and no registrations to keep; and PKCE, required of every
client, makes a code useless to anyone who did not ask for it. The MCP library
checks the token on each request, and that the request names one of the server's
own addresses.

The passphrase, as a scrypt hash, and `tokens.json`, which holds only hashes of
the tokens, are in `~/.local/state/claude-web-youtube-connector` with owner-only
permissions.

## Day to day

| To | Run |
|---|---|
| See what Claude called, and by which route | `journalctl --user -u claude-web-youtube-connector -n 30` |
| See which routes work | `npm run check-routes` |
| Change the passphrase | `npm run set-passphrase` (takes effect at the next sign-in) |
| Sign every client out | stop the service, delete `~/.local/state/claude-web-youtube-connector/tokens.json`, start it |
| Take it off the internet | `tailscale funnel --https=443 off`, and `systemctl --user disable --now claude-web-youtube-connector-ngrok` |
| Stop it | `systemctl --user disable --now claude-web-youtube-connector` |

Delete `tokens.json` only while the service is stopped: the server keeps tokens
in memory and would write the file back.

## Settings

Environment variables, all optional except `PUBLIC_URL` once it is published:

| Variable | Default | Meaning |
|---|---|---|
| `PUBLIC_URL` | `http://127.0.0.1:PORT` | The addresses Claude uses, separated by spaces; also the only host names accepted besides localhost, a defense against DNS rebinding |
| `PORT` | `8790` | Local port; the server listens only on 127.0.0.1 |
| `STATE_DIR` | `~/.local/state/claude-web-youtube-connector` | The passphrase and the tokens, both as hashes |
| `SKILL_DIR` | `~/.claude/skills/work-with-youtube` | The installed skill |
| `PYTHON` | `python3` | Interpreter for the skill's Python scripts, which need only the standard library |
| `WAIT_SECONDS` | `200` | How long a request's call waits before returning the answer's name instead |
| `YOUTUBE_STORE` | `~/YouTube_store` | The skill's store, read by the skill's scripts; the saved-files folder is its `files/` |

## Development

```sh
npm test
PUBLIC_URL=http://127.0.0.1:8790 npm start
```

Tests run against a server on a random port with scratch folders, and make no
calls to YouTube or OpenRouter: `test/fake-python.sh` stands in for the request
and store scripts in the job tests, with a scratch store. They need the skill
installed, since the server
loads its scripts, and one test runs the installed scripts' argument check, so a
skill too old or too new for this connector fails `npm test`. To test against a
skill checkout that is not installed yet, set `SKILL_DIR` to it:
`SKILL_DIR=../claude-code-youtube-skill npm test`.
