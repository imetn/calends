# Acknowledge an outbox delivery before running a report

Calends retries a [Tier 3 outbox event](../../../ARCHITECTURE.md#authentication-public-data-and-ai) if the response is lost or lacks JSON. A retry carries a new signature and the same `data.id`. Save the report input under that ID before replying. A `202` acknowledges storage. The calculation can run later, even after the receiver exits.

The example lists days with multiple non-projected charge rows in one snapshot. Two charges on a day need not be duplicates. This small calculation stands in for a slower reconciliation.

## Replay locally

From the repository root, use Bash, Node 24.24+ on 24.x and npm 11. This copies the example and Calends SDK to a private directory. The pinned CLI downloads from npm and generates a local SQLite worker. No Calends instance, account or public endpoint is needed.

```sh
demo=$(mktemp -d "$HOME/calends-outbox.XXXXXX") &&
  mkdir -p "$demo/examples/plugins/outbox-report" "$demo/packages/plugin-sdk" &&
  cp examples/plugins/outbox-report/{receive,replay,review}.mts "$demo/examples/plugins/outbox-report/" &&
  cp packages/plugin-sdk/index.ts "$demo/packages/plugin-sdk/" &&
  cd "$demo/examples/plugins/outbox-report" &&
  pwd &&
  npx --ignore-scripts --yes @primitivesystemsdev/first-worker@0.58.0 --init --from './review.mts#review'
```

Stop on errors. Review `first-job/job.json` and `review.mts` before loading. Use the printed directory in each terminal.

```sh
node first-job/worker.mjs check-module &&
  node replay.mts >/dev/null &&
  node replay.mts &&
  node first-job/worker.mjs summary
```

The first reply was discarded. The second process signed the same fictional delivery again. Expect one pending job. In another terminal, run the job once and replay the delivery after completion.

```sh
id=11111111-1111-4111-8111-111111111111
node first-job/worker.mjs work-next --id "$id" &&
  node replay.mts &&
  node first-job/worker.mjs summary &&
  node first-job/worker.mjs result "$id"
```

Expect zero pending, one completed and `{"revision":7,"busyDays":[{"day":"2026-11-03","count":2}]}`. If interrupted, check `node first-job/worker.mjs status "$id"` in that directory. Keep the original queue and ID.

## Receiver boundaries

- `receive.mts` handles a signed body in process. A real adapter must accept only bounded HTTPS POSTs, keep a separate signing secret per installation, verify the original text and track nonces across requests. The replay uses disposable keys.
- The bundle uses a placeholder endpoint. Leave delivery off unless you trust your own server with the charge projection, including subscription IDs, currency and amounts. Only the revision and non-projected dates enter the queue. Missing or truncated input gets HTTP 422.
- Use one private persistent disk per ledger, shared by the receiver and worker. A conflicting report input returns 409. An unconfirmed save returns 503. Inspect the original queue before manually retrying. Calends can retry rejected deliveries and eventually mark them dead. After acceptance, the receiver owns processing and recovery.
