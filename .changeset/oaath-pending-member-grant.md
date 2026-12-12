---
"@moesi/oaath": patch
"@moesi/cli": patch
---

Return a pending OAAth member permission instead of treating it as a Grant.
`requestOAAthPlanPermission` returns `{ status: "pending", requestId, expiresAt }`
when `requestPermission` or `redeemPending` is still waiting for the account
root, and a later call redeems that journaled request without starting another
authorization. `moesi authorize` exits 3 and prints the request id, the Unix
expiry, and the instruction to run the same command again. Authorization JSON
is now `moesi.cli-permission/v3`.

The development pin remains `@oaath/sdk@0.3.0`, which settles approval inside
`requestPermission`. Pending redemption runs when the supplied client exposes
the 0.3.11+ result.
