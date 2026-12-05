# Relay Manager journey

## Existing flow

`/relays/manager` reads the inspected key from the URL. The account workspace is keyed by that public key. Profile, index and diagnostics are fetched separately. The existing screen reads the index first and requests a bounded signed sample only after an action or in certain owner states. Recommendations use the optimizer and default to public inbox and outbox. The public roles share kind 10002. Messages and Search each have their own replaceable event. The account switch aborts the current workflow and clears account-scoped state.

The existing publishing hook checks the signer, reads signed sources and deletions, validates the requested scope again and compares the new proposal to the reviewed one. It verifies the returned signatures and refreshes source and blocklist evidence again before the first send. It records transmission, relay acceptance, exact read-back, latest-version agreement and index state independently. Retry keeps the signed event, rechecks authority, and skips destinations that already accepted it.

The revised overview queries the index, then checks signed events and local receipts together. It asks for scoped previews for eligible Posts, Messages and Search. The final review and outcomes retain the existing checks and publishing hook.

## Layouts

On desktop the account and Refresh sit on one line above a narrow main column. On mobile the same order stacks. Overview rows use a label and a status. Current and proposed addresses sit side by side on desktop and stack on mobile. Signing and retry buttons span the card on mobile. The account and secondary navigation stay in the same places throughout the journey.

| State                     | Layout, top to bottom                                                                                                                                  | What the user should understand                                                                    | Primary action                           |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| Checking an account       | Account / Refresh → Checking your relay lists → Posts, Messages, Search all Checking → secondary navigation                                            | The account check is already running and only reads public information.                            | None                                     |
| No actionable suggestions | Account / Refresh → No changes suggested → three status rows → last check time and details → secondary navigation                                      | The sampled information gives you no changes to review.                                            | None                                     |
| One actionable suggestion | Account / Refresh → One change to review → three status rows → recommendation with likely benefit and review button → details                          | There is one specific improvement you can inspect before signing.                                  | Review the named change                  |
| Final signing review      | Account → Back → affected list and signature count → complete additions and removals grouped by list → one unchanged summary → sign button and details | This is the exact relay change your signer will publish.                                           | Sign and publish the named list or lists |
| Partial publication       | Account → Some relays still need the update → each list with acceptance, retrieval, latest agreement and index status → retry and details              | Some relays accepted the update, and the same signature can be used to retry pending destinations. | Retry pending relays, when authorized    |

For several suggestions, introduce one decision per screen. Show the current and proposed addresses, qualified benefit, Include and Skip controls, and a back control that retains choices. Move to signing review after the final choice. Expose expert evidence through Technical details on the relevant screen and provide Current relays, Edit relays, Other lists and History as secondary destinations.

```text
Shared header
  Account name and public key                           [Refresh]

Checking                          No suggestions
  Checking your relay lists         No changes suggested
  Posts                 Checking    Posts                Published
  Messages              Checking    Messages             Published
  Search                Checking    Search                Optional

One suggestion                    Signing review
  One change to review              Review message relays
  Posts                Published    Your signer will approve one list
  Messages            Suggestion    Add wss://new…   Remove wss://old…
  Search                Optional    [Sign and publish message relays]
  Message benefit   [Review]        Technical details

Partial publication
  Some relays still need the update
  Messages                                      2 of 3 accepted
  Exact update found | Latest agreement incomplete | Index pending
  [Retry pending relays]
  Technical details
```

On phones, the text and action in the recommendation card stack. Acceptance stays with the list name, while retrieval, agreement, and index progress stack underneath it.

## Rendered review

The five states were inspected in Chromium at 1440 × 960 and 390 × 844 using signed fixture events and controlled relay responses.

| State                     | What the render showed                                                                                                                                                                                                                   |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Checking                  | Account identity, Refresh, and the three checking statuses are visible together. The check starts with no setup prompt.                                                                                                                  |
| No actionable suggestions | The calm conclusion needs no action. Optional Search stays muted, and source timestamps remain available under details.                                                                                                                  |
| One actionable suggestion | The recommendation and its single Review button fit in the first viewport. The message limitation is available before signing.                                                                                                           |
| Final signing review      | The affected list and exact address changes precede the signing action. The first mobile render put the action too low, so the Add and Remove areas now share a row when both are present. Long addresses can wrap within their columns. |
| Partial publication       | Acceptance and the outstanding checks are visible in one list card. Retrying is the dominant action, and per-relay evidence follows in Technical details.                                                                                |

The Current relays view also exposed a mobile overflow when the web font finished loading. The page now allows the workspace and network navigation to shrink within the viewport.
