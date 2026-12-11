# Phone-width audit of the web app (2026-12-11)

How it was checked: every signed-in page under `app/(app)` and every public page, loaded from agentrunway.ca into a 390px-wide frame (375px for a second pass), measured by shape only (page width against screen width, which elements stick out, tap target sizes). Text was scrambled to x's before any screenshot, so no client names or figures were read.

## Broken, worst first

1. **Settings** (and Bank sync, which opens Settings): the whole page scrolled sideways (531px wide on a 390px screen). Cause: two drop-downs in Tax Filing whose choices are full sentences ("Income reporting method", "GST/HST on commission") would not shrink.
2. **Transactions > History**: page 540px wide. Title and three buttons (Generate Report, Import from Report, Add Year) forced onto one line.
3. **Clients (CRM)**: page 503px wide. The six tabs (Clients, CRM, Insights, Portfolio, Flight Plans, Pipeline) ran off the right edge; the last two could not be reached without dragging the whole page.
4. **Pipeline**: page 449px wide. The buttons under each opportunity card (Advance Stage, Lost, Documents, Edit, delete) did not wrap, so Edit and delete hung outside the card. The page title squeezed its description into a narrow column beside "Add Listing".
5. **Flight Control**: the client name was crushed into a ~80px column by the badge and score beside it; the action row (Snooze, Log contact, Add to list) ran past the card edge. Extra side padding on top of the app's own.
6. **Overhead**: the quarter ("Q4 year-end") and "Saves $X vs solo" pills were squashed into circles with the text wrapped on three lines over the card title.
7. **Reports**: title squeezed into three short lines beside History and Download PDF.
8. **Homepage** (public): page 444px wide; the reviews section glow stuck out on the right.
9. **People, Checklist, Assistant, AI activity, Scenarios, Open house setup, Org billing**: doubled side padding (the page's own on top of the app's), leaving about 326px for content on a 390px phone. Open house setup's link box squeezed the input to a few characters.
10. **Dialogs** that ask for a set width (`max-w-lg`, `max-w-2xl`, ...) went edge to edge on a phone with no margin.

## Checked and fine at 390px and 375px

Dashboard, Expenses, Mileage (opens Expenses), Forecast, Referrals, Social, Profile, Altimeter, Guide, Cockpit, Transactions (tables scroll inside their own box), and all public marketing, guide, metric, tool and legal pages.

## Left as is

- Wide tables (Transactions, Clients list, Pipeline table, expense years) scroll sideways inside their own card. That is the intended phone behaviour.
- The dashboard's "Customize" and "2026 Review" buttons and the dark mode / language switches live in the desktop top bar, which is hidden on a phone. Reordering cards by drag is desktop work under the web/phone scope policy.
