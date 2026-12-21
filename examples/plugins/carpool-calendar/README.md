# Collection Calendar

Official Tier 2 plugin. It adds a `Calendar` view next to Cards and List on the Shared page (`family.view` slot) and shows, month by month, what members paid and what is still due. It has no card script and sends no network requests (`egress: []`).

## What the page shows

- Month controls (previous, next, today) and an `Original | In base currency` switch that converts with the host `fx:rates`. A missing rate is shown as such, never as 0.
- Three monthly figures: received (with count), due and overdue (with count; the current month also lists what is still overdue from earlier months), and how many of this month's payments already have a receipt image.
- A Monday-first grid. Each day shows received amounts in the gain color and due amounts in orange, or red when overdue. On narrow screens amounts collapse into dots.
- A day panel (or the whole month): received rows with a receipt badge or an `Add receipt` action (`ui.attachReceiptFiles`), and due rows with `Due today`, `Overdue N days` or `Upcoming` and a `Record payment` action that proposes `record_receivable` with `count: 1` for today.

Due dates come from each member's `dueFor` in `share:collections`; later bills are projected from the member's fee and billing cycle and never overlap the pending amount.

## Rebuilding

After editing `page.html` or `icon.svg`, run `npm run format` and then `node examples/plugins/carpool-calendar/build.mjs`. It rewrites the SHA-256 values in `manifest.assets` and the copies under `assets` in `bundle.json`.
