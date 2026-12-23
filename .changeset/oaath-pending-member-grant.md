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

The adapter now requires `@oaath/sdk@0.4.0`. It compiles top-level `calls`
and removes the `onPending` callback. Use the returned pending status.
