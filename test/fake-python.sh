#!/bin/sh
# Stands in for "python3 SCRIPT ..." in tests, for the skill's Python scripts.
#
# store.py: "list" prints one video; "read -- ID NAME" prints an answer from
# the test store; "copy [--overwrite] -- ID NAME FILE" copies one, refusing an
# existing FILE without --overwrite; "show" lists the test store's answers for
# a video; "delete" and "delete-answer" print the arguments they got, or fail
# for any video but DStYkSO4Cc0, as the script does for one with nothing kept.
#
# Like the skill's scripts since --output was removed, the request scripts
# refuse it.
#
# gemini_video.py: names the answer's file in the test store first, as the
# script does; then the prompt says what to do: "SECONDS ok" saves an answer
# after SECONDS, "SECONDS fail" fails, "SECONDS limit" fails with a refusal of
# several lines. Like the script, it logs an attempt, then a summary line naming
# the arguments it was given, then the error if it fails.
case $1 in
  */store.py)
    shift
    command=$1
    case $command in
      list) echo "DStYkSO4Cc0  'A talk'; 1 answer; media 339 MB (audio 38 MB, video 301 MB); last used 2026-11-30 10:00"
            echo "1 video; kept media 339 MB of the 5 GB limit, in $YOUTUBE_STORE" ;;
      read) shift; span=""
            while [ "$1" != -- ]; do span="$span $1"; shift; done
            [ -n "$span" ] && echo "span$span"
            cat "$YOUTUBE_STORE/video_data/yt-$2/material/$3" || exit 1 ;;
      copy) overwrite=no
            [ "$2" = --overwrite ] && { overwrite=yes; shift; }
            source="$YOUTUBE_STORE/video_data/yt-$3/material/$4"
            [ -f "$source" ] || { echo "$3 has no answer named $4" >&2; exit 1; }
            [ -e "$5" ] && [ $overwrite = no ] && { echo "$5 already exists; give --overwrite to replace it" >&2; exit 1; }
            mkdir -p "$(dirname "$5")"; cp "$source" "$5"; echo "Copied $4 of $3 to $5" ;;
      show) echo "$3  'A talk'"; ls "$YOUTUBE_STORE/video_data/yt-$3/material" 2>/dev/null ;;
      delete|delete-answer)
         case " $* " in
           *" -- DStYkSO4Cc0 "*) echo "store.py $*" ;;
           *) echo "No kept media for that video" >&2; exit 1 ;;
         esac ;;
    esac
    exit 0 ;;
esac
# stills.py: writes "frame TIME" for each time into --folder and prints its time
# and path; time 777 takes 4 seconds first, as a download does, and time 99999
# is past the end. It leaves a line per call in the test store's stills-calls.
case $1 in
  */stills.py)
    shift
    while [ $# -gt 0 ]; do
      case $1 in
        --video-url=*) id=${1#*=} ;;
        --times) times=$2; shift ;;
        --folder) folder=$2; shift ;;
        --allow-over-media-limit) allowed=" allowed" ;;
        *) echo "stills.py: error: unrecognized arguments: $1" >&2; exit 2 ;;
      esac
      shift
    done
    echo "$id $times $folder$allowed" >> "$YOUTUBE_STORE/stills-calls"
    case $times in
      777) sleep 4 ;;
      99999) echo "Stills at 99999s are past the end of the video (2732s)" >&2; exit 1 ;;
    esac
    for time in $(echo "$times" | tr , ' '); do
      printf 'frame %s' "$time" > "$folder/still_${time}s.jpg"
      echo "[$time] $folder/still_${time}s.jpg"
    done
    exit 0 ;;
esac
# search.py: prints the arguments it was given, one in brackets each; for the
# words "used up" it is refused by Google, and for "clash" by its own options.
case $1 in
  */search.py)
    shift
    for given; do words=$given; done
    case $words in
      "used up") echo "Today's YouTube searches are used up" >&2; exit 1 ;;
      clash) printf 'usage: search.py [-h]\n                 [words]\nsearch.py: error: A playlist is listed whole\n' >&2; exit 2 ;;
    esac
    printf '[%s]' "$@"; echo
    exit 0 ;;
esac
# transcribe.py: names a speech answer, logs an attempt and a summary naming
# the arguments it was given, and saves the transcript; a note "fail" fails.
case $1 in
  */transcribe.py)
    shift
    settings=""
    while [ $# -gt 0 ]; do
      # --option=value is read as --option value.
      case $1 in --*=*) value=${1#*=}; name=${1%%=*}; shift; set -- "$name" "$value" "$@" ;; esac
      case $1 in
        --video-url) id=$2; shift ;;
        --output) echo "transcribe.py: error: unrecognized arguments: --output" >&2; exit 2 ;;
        --allow-over-media-limit|--repeat) settings="$settings $1" ;;
        --caller|--start|--end|--note) settings="$settings $1 $2"; [ "$1" = --note ] && note=$2; shift ;;
      esac
      shift
    done
    folder="$YOUTUBE_STORE/video_data/yt-$id/material"
    mkdir -p "$folder"
    answer="$folder/speech_$$.md"
    # A note "late": 4 seconds pass before the answer is named, as a download does.
    [ "$note" = late ] && sleep 4
    echo "answer: $answer" >&2
    echo "attempt 1: 200 in 0.1s" >&2
    if [ "$note" = fail ]; then echo "request fake failed;$settings" >&2; echo "Fake transcription failure" >&2; exit 1; fi
    printf '[00:00.040] S0: words\n' > "$answer"
    printf '{"words": [{"word": "words", "start": 0.04}]}' > "$answer.reply.json"
    echo "request fake ok;$settings" >&2
    cat "$answer"
    exit 0 ;;
esac
shift
settings=""
while [ $# -gt 0 ]; do
  # --option=value is read as --option value.
  case $1 in --*=*) value=${1#*=}; name=${1%%=*}; shift; set -- "$name" "$value" "$@" ;; esac
  case $1 in
    --video-url) id=${2##*=}; shift ;;
    --output) echo "gemini_video.py: error: unrecognized arguments: --output" >&2; exit 2 ;;
    --prompt) prompt=$2; shift ;;
    --allow-over-media-limit|--repeat) settings="$settings $1" ;;
    --caller|--model|--thinking-level|--max-output-tokens|--note|--start|--end) settings="$settings $1 $2"; shift ;;
  esac
  shift
done
folder="$YOUTUBE_STORE/video_data/yt-$id/material"
mkdir -p "$folder"
answer="$folder/question_$$.md"
set -- $prompt
# "SECONDS ok late": the time passes before the answer is named, as a first
# request's download does.
if [ "$3" = late ]; then sleep "$1"; echo "answer: $answer" >&2; else echo "answer: $answer" >&2; sleep "$1"; fi
echo "attempt 1: 200 in $1s" >&2
case $2 in
  fail) echo "request fake failed;$settings" >&2; echo "Fake Gemini failure" >&2; exit 1 ;;
  limit) echo "request fake failed;$settings" >&2
         printf 'Not downloaded: over the 5 GB limit.\nKept videos, least recently used first:\n  aaaaaaaaaaa  4 MB\nAsk the user which to delete.\n' >&2
         exit 1 ;;
esac
printf 'Answer for: %s\n' "$prompt" > "$answer"
echo "request fake ok;$settings" >&2
cat "$answer"
