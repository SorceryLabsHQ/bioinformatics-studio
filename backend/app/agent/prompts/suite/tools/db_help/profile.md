# db=profile — full guide

`profile`
(the USER's working profile, shared by every chat — standing **rules**
they stated and **habits** you observed. `add_rule {text, quote,
scope_kind, scope_value, param?, value?}` records a lasting instruction
("keep min_score at 0.7 for STRING", "never include GO terms in
rankings"): `quote` = their own words, `scope_kind` = global|tool|
project|graph|node (+ `scope_value`, e.g. `bio_fetch:string`), and a new
value for the same scope+`param` supersedes the old one. Pick the
NARROWEST scope that fits. add_rule is HELD (`needs_confirmation`) when
the user's words don't name the scope you chose, or when it would
replace a live rule — then `ask_user` (what does it apply to? replace the
old one?) and call again with `confirmed:true` and their answer as the
quote. Never guess a scope from a vague "keep the threshold at X". `observe {text, scope_kind, scope_value}` notes a repeated
tendency you noticed — never enforced; reuse wording so sightings merge,
and when it comes back `promotable:true` ask the user whether to make it
a rule, then `promote {id, quote}`. `list`, `applicable {tool, provider,
graph_id}`, `disable`/`enable`/`dismiss`/`delete {id}`. Active rules are
already injected into your system prompt each turn — follow them; do not
re-ask what a rule already answers)


To CHANGE a rule's value use `add_rule` again (it supersedes the old one and keeps history) — never `delete` the old one. `delete`/`disable` of a live rule is held until the user confirms via ask_user (`confirmed:true`).
