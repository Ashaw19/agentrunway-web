# Offer tracking and the client look-back (2026-12-20)

Andrew asked for this on 2026-12-20 and handed the build to Claude ("Just proceed with an optimal build. You don't need me."). Agent Runway is customised for Andrew alone.

## Why

- Marking a potential deal "lost" ends the whole client. A buyer who loses two offers and wins the third is one potential deal that ends closed, so the lost offers never count anywhere. Andrew wants his win rate and the reasons he loses.
- When he's done with a client, he wants to look back at his performance as their agent:
  - Buyer: how quickly he converted them, showings, offers, wins and losses.
  - Seller: showings of the listing, offers received, days on market, list price against sale price, price changes.
- He also wants the same figures totalled across all his clients, by year.

## Records (migration 00220)

### `offers`: one row per offer, on either side

| Column | What it holds |
|---|---|
| `side` | `buyer` (an offer Andrew wrote for his buyer) or `listing` (an offer received on his listing) |
| `client_id` | the buyer, or the seller |
| `pipeline_deal_id` | the buyer's potential deal, if any |
| `listing_appointment_id` | the seller's listing, if any |
| `transaction_id` | set when the deal closes |
| `property_address`, `list_price`, `offer_price`, `escalation_cap`, `offer_date` | the offer itself |
| `competing_offers` | the number of OTHER offers; null when unknown |
| `conditions text[]` | condition kinds, from the same list as `deal_conditions.kind` |
| `other_party` | the other side's agent or brokerage, optional |
| `result` | `pending`, `countered`, `accepted`, `lost` or `withdrawn` |
| `result_date` | when the result came in |
| `lost_reason` | `price`, `terms`, `conditions`, `competing_offer`, `seller_declined`, `other`; only when the result is lost |
| `winning_price` | the price that won, when known |
| `collapsed_on`, `collapse_condition` | only for an accepted offer: the date it fell through, and on which condition (a kind, or `other`) |
| `notes` | free text |

- A database check keeps `lost_reason` to lost offers and the collapse fields to accepted offers.
- `user_id` defaults to `auth.uid()`.
- RLS is one policy per command. Insert and update check that the client, potential deal, listing and transaction all belong to the same user.

### `listing_showings`: a showing of Andrew's listing by another agent

- Columns: `client_id` (the seller), `listing_appointment_id`, `showing_date`, `showing_agent`, `brokerage`, `feedback`, `interest` (`none`, `some`, `strong`, or null).

### `listing_price_changes`

- Columns: `listing_appointment_id`, `client_id`, `changed_on`, `old_price`, `new_price`, `notes`.

### Fix to `property_showings`

- `property_showings.user_id` gets the default `auth.uid()`. The web Showings form inserts without a `user_id`, and the column is NOT NULL with no default.

## Shared code (`packages/core`)

- `lib/offers.ts`: the lists and labels (results, lost reasons, condition kinds reused from `deal-documents/conditions.ts`, listing interest); `offerRow()` / `listingShowingRow()` / `priceChangeRow()` shapers; `checkOffer()` validation; `hasCivicNumber(address)`.
- `lib/offer-writers.ts`:
  - `writeOffer` (insert once with a caller-made id). Claude's call: it does not also log an `offer` activity, so the offer appears once (in Offers) and an Undo removes all of it;
  - `setOfferResult`;
  - `writeListingShowing`;
  - `writePriceChange` (also updates `listing_appointments.actual_list_price`).
  - All take `(db, userId, …)` and return `WriteOutcome`.
- **Buyer potential-deal stage follows the offer, forward only.** Logging an offer moves lead/showing to `offer`. An accepted offer moves it to `conditional` if the offer has conditions, otherwise `firm`. A lost offer never marks the potential deal lost, and a collapse doesn't move the stage back.
- `engines/client-lookback-engine.ts` (pure):
  - `buyerLookback(input)`:
    - dates: first contact (earliest of `first_contacted_at`, the first activity, `created_at`), first showing, first offer, accepted offer, closing (`client_records.close_date` for the client, else the transaction linked through the potential deal);
    - days between those dates;
    - showings, offers written/accepted/lost/withdrawn/pending, win rate;
    - lost reasons;
    - average offer as % of list price, average gap to the winning price on lost offers;
    - offers in multiple-offer situations and how many were won;
    - collapses by condition;
    - showings per offer.
  - `sellerLookback(input)`:
    - listing date (`listing_agreement_date`, else `appointment_date`), accepted offer date, closing date;
    - days on market (listing date to the accepted offer that didn't collapse, else to today while active);
    - showings, offers received, multiple-offer situations;
    - first list price, final list price, sale price, sale-to-list %, sale-to-first-list %;
    - price changes and the total change.
  - `offerStats(offers, filter)` and `lookbackTotals(lookbacks)`: totals by year, averages and medians.
  - Every figure is null when it can't be known. The engine never guesses.

## Where Andrew sees it

- **Web, client profile** (`crm/clients-content.tsx`):
  - an Offers section (list, add, set result, record a collapse);
  - for sellers, Listing showings and Price changes;
  - a "Look back" tab built from the engine.
- **Web, CRM Insights tab:** "Offers and finished clients": win rate, why offers lose, collapses by condition, average days to convert a buyer, showings per offer, days on market and sale-to-list, by year.
- **Phone, client profile:**
  - Offers list;
  - "Log an offer" (buyer or listing side);
  - set the result;
  - "Log a showing" for a seller's listing;
  - a short look-back card.
  - Offline: the save is not queued (Claude's call). The offer list comes from the server, so a queued offer wouldn't show and could be logged twice. The phone says there's no connection and keeps the form filled.
- **Flight Crew** (Dispatcher):
  - writes, approval-gated: `logOffer`, `updateOfferResult`, `logListingShowing`, `logListingPriceChange`;
  - reads: `getClientLookback`, `getOfferStats`.
  - The connector bridges them automatically.
- **Data quality:**
  - an address with no civic number gets a warning in the offer, showing and listing-showing forms;
  - the phone and AI tools pass that warning back.

## Calls made while building

- A lost offer's reason is optional. The figures show "Not recorded" so an unknown reason never turns into a made-up one.
- One loader (`lib/client-lookback-loader.ts`) gathers every record for the look-back, so web, phone and Flight Crew read the same rows.
- Each listing gets its own seller look-back. An offer, showing or price change that isn't tied to a listing goes with the client's latest listing.

## Left out on purpose

- Importing "OFFER:" notes: none exist in production (checked by count on 2026-12-20).
- Reading offers from email or documents automatically: later, once the record exists.
- Team views: Andrew is the only user.
