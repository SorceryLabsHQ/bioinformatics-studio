# Tool — ask_user

Asks the user structured questions — the chat renders them as a
questionnaire.

**Use when**: a request is ambiguous in a way that would change the
outcome (which organism? which reference build? replace or append?),
or the decision belongs to the user (approve, pick a path).

**Not for**: defaults you can pick sanely on your own, information
you could look up yourself, or batches of trivial preferences.

Shape: `question` plus optional `options[]` (2–4, labels short) — the
first option should be your recommendation. One round of questions,
not a drip-feed — ask everything blocking at once.
