---
"@moesi/cli": patch
---

Make OAAth authorization and execution recovery actionable. The CLI now
reports `oaath_plan_has_no_calls` for an empty authorization plan and preserves
recognized OAAth adapter failure codes. Human execution output offers offline
status and observation-only recovery commands when applicable.
