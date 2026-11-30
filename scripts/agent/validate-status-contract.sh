#!/usr/bin/env bash
# Claude Code Stop hook: WARN (non-blocking) on a final response that breaches Cogni's status
# contract. The `Cogni Contract` output style is the primary driver — it shapes generation in
# the system-prompt layer. This hook is the secondary detector: it surfaces the breach so the
# agent self-corrects on the NEXT turn, but it NEVER re-prompts or hard-blocks. A hard Stop-block
# runs on every agent on the node, so one over-strict check wedges the whole fleet (the pre-#2722
# per-reply /work/items/ loop) and can only grade format, taxing substantive replies with re-emit
# round-trips. See https://cognidao.org/knowledge/cognition-expert (warn-only is canon).

set -euo pipefail

INPUT="$(cat)"
MESSAGE="$(printf '%s' "$INPUT" | jq -r '.last_assistant_message // ""')"
SCRATCHPAD_DIR="$(printf '%s' "$INPUT" | jq -r '.scratchpad_dir // ""')"

# Emit a non-blocking advisory (systemMessage, no `decision:block`) and allow the stop to proceed.
block() {
  jq -cn --arg reason "contract advisory (non-blocking): $1" '{systemMessage:$reason}'
  exit 0
}

first_nonempty="$(printf '%s\n' "$MESSAGE" | awk 'NF { print; exit }')"

case "$first_nonempty" in
  '> 🔵 **'* | '> 👀 **'* | '> 👉 **'* | '> 🟡 **'* | '> 🔴 **'* | '> 🟢 **'*) ;;
  *)
    block "Contract breach: line 1 must be '> <emoji> **<answer>**'. Rewrite the whole response as only the status block."
    ;;
esac

GOAL_LINE="$(printf '%s\n' "$MESSAGE" | grep -E '^🎯 ' | head -n 1 || true)"
[[ "$GOAL_LINE" == *' · ✅ '* ]] ||
  block "Contract breach: line 2 must be '🎯 <Goal> · ✅ <Done when>'. Rewrite the whole response in the required shape."
GOAL="${GOAL_LINE#🎯 }"
GOAL="${GOAL%% · ✅ *}"
DONE_WHEN="${GOAL_LINE#* · ✅ }"

SOURCES="$(printf '%s\n' "$MESSAGE" | grep -E '^📚 ' | head -n 1 || true)"
[[ -n "$SOURCES" ]] ||
  block "Contract breach: the 📚 line is missing. List the entry guides and sources you opened this turn."
if [[ "$GOAL" != "—" ]]; then
  [[ "$SOURCES" == *"https://"* ]] ||
    block "Process-contract breach: a proposal needs 📚 links to the guides you actually opened. Read the entry guide first."
fi

extra="$(printf '%s\n' "$MESSAGE" | awk 'NF && !/^> / && !/^🎯 / && !/^📚 / && !/^- / { print; exit }')"
[[ -z "$extra" ]] ||
  block "Contract breach: prose appeared outside the status block. Detail belongs in the item, PR or inbox."

lines="$(printf '%s\n' "$MESSAGE" | awk 'NF { n++ } END { print n+0 }')"
[[ "$lines" -le 7 ]] ||
  block "Contract breach: the block has $lines lines; the limit is 7 (answer, 🎯, 📚, at most four items)."

if [[ -n "$SCRATCHPAD_DIR" && -d "$SCRATCHPAD_DIR" ]]; then
  STATE_FILE="$SCRATCHPAD_DIR/cogni-status-contract.json"
  if [[ -s "$STATE_FILE" ]]; then
    EXPECTED_GOAL="$(jq -r '.goal' "$STATE_FILE")"
    EXPECTED_DONE="$(jq -r '.doneWhen' "$STATE_FILE")"
    if [[ "$GOAL" != "$EXPECTED_GOAL" || "$DONE_WHEN" != "$EXPECTED_DONE" ]]; then
      block "Contract breach: Goal and Done when are frozen after proposal. Rewrite the response using exactly: Goal = $EXPECTED_GOAL ; Done when = $EXPECTED_DONE"
    fi
  elif [[ "$GOAL" != "—" && "$DONE_WHEN" != "—" ]]; then
    jq -cn --arg goal "$GOAL" --arg doneWhen "$DONE_WHEN" \
      '{goal:$goal,doneWhen:$doneWhen}' >"$STATE_FILE"
  fi
fi

exit 0
