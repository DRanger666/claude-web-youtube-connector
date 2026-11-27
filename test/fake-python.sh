#!/bin/sh
# Stands in for "python3 SCRIPT ..." in tests, for both of the skill's scripts.
#
# media.py: "list" prints one kept video; "delete VIDEO_ID" deletes it, or fails
# for any other ID, as the script does.
#
# gemini_video.py: the prompt says what to do: "SECONDS ok" writes an answer
# after SECONDS, "SECONDS fail" fails. Like the script, it logs an attempt, then
# a summary line naming the arguments it was given, then the error if it fails.
case $1 in
  */media.py)
    case $2 in
      list) echo "DStYkSO4Cc0  339 MB  (audio.webm 38 MB, video.mp4 301 MB)"; echo "1 video kept, 339 MB in /kept" ;;
      delete) if [ "$3" = DStYkSO4Cc0 ]; then echo "Deleted the kept files of $3, 339 MB"; else echo "No kept files for $3" >&2; exit 1; fi ;;
    esac
    exit 0 ;;
esac
shift
settings=""
while [ $# -gt 0 ]; do
  case $1 in
    --output) output=$2; shift ;;
    --prompt) prompt=$2; shift ;;
    --caller|--model|--thinking-level|--max-output-tokens|--note|--stills|--detail|--start|--end) settings="$settings $1 $2"; shift ;;
  esac
  shift
done
set -- $prompt
echo "attempt 1: 200 in $1s" >&2
sleep "$1"
if [ "$2" = fail ]; then
  echo "request fake failed;$settings" >&2
  echo "Fake Gemini failure" >&2
  exit 1
fi
printf 'Answer for: %s\n' "$prompt" > "$output"
echo "request fake ok;$settings" >&2
echo "$output"
