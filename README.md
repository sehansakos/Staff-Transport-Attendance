# Staff Transport System (v5)

QR boarding attendance, payments, **monthly seats**, **daily travel confirmation** (morning / evening / both), **bus routes & stops**, and admin pages. Google Sheets is the database, Apps Script is the API, and the web pages run on Vercel.

## Pages (all in `web/`)

| Page | Who uses it | What it does |
|---|---|---|
| `index.html` | Conductor (bus phone) | Scans QR cards. Shows the seat number, where the person gets on and off, payment status, and ⚠ if they didn't confirm the trip. Cash collection, seat map, **pickup list by stop**. Works offline. |
| `book.html` | Employees (own phone) | Log in by scanning their own card, or with Employee ID + phone. **Am I coming?** (Morning / Evening per day, quick "Both every day"). **My seat** for the month (live seat map). **My route** with stops and times. |
| `admin.html` | Transport office | **Daily travel** (counts per bus, pickup list by stop, Copy for WhatsApp, print, no-shows), **Seats** (assign / lock / free, auto-assign), **Employees** (bus + get-on / get-off stop, auto-saves; add / edit), **Routes & stops** (stop 1, 2, 3… with times; reorder), **Buses** (add / edit, driver, conductor, PIN). |
| `dashboard.html` | Management | Money, payments, boardings, buses, balances, tomorrow's travel. |
| `cards.html` | Office | Print QR ID cards (10 per A4). |

## How it works

**Routes & stops.** Each bus has numbered stops in the order it drives in the **morning**. Each stop has an optional morning time and evening time. Each employee has a **get-on stop** and a **get-off stop** for the morning trip. The evening trip is the reverse: they are picked up at their morning get-off stop and dropped at their morning get-on stop. Renaming a stop on the admin page updates every employee who uses it.

**Monthly seats.**
- Each employee has **one seat per month** on their bus, and picks it on `book.html`.
- Next month's seats open on `SeatBookingOpensDay` (default the 20th).
- Every night (`AutoSeats`), anyone without a seat gets **last month's seat**, or the next free one, filled from the front in stop order.
- With `ReleaseSeatWhenOverdue`, overdue payers lose their seat. After paying, they get the **same seat back** if it's still free.
- The admin can **lock** a seat 🔒. A locked seat is the same seat every month, and the employee can't change it.
- The last `DailyPoolSeats` seats are **spares** that are never booked monthly.
- When booking, a server lock plus a fresh check means two people can never get the same seat.

**Daily travel.** On `book.html`, employees tap Morning and/or Evening for each day. Changes close at `ConfirmDeadlineHour` (default **18:00 the day before**), just like the WhatsApp poll. The admin page shows counts per bus and trip, people grouped by stop with times and seat numbers, who hasn't answered, and after the trip, **who confirmed but didn't board** and **who boarded without confirming**.

**On the bus.** A scan shows **SEAT 14**, `🚏 2. Kotuwa → 5. Head Office`, payment status, and ⚠ "Did not confirm the morning trip" when relevant (`WarnUnconfirmed`). Under **⋮ → 📋 Pickup list**, the conductor sees confirmed people per stop with ✓ for those already on board.

## Sheets (created by `setupSheets`)

| Sheet | Contents |
|---|---|
| Employees | ID, name, department, **phone (used to log in)**, bus, plan and fees, Seat (this month), SeatLocked, **GetOnStop**, **GetOffStop** |
| Buses | ID, number plate, route, driver, seats, phone PIN, active, **conductor** |
| **Stops** | BusID, StopNo, StopName, MorningTime, EveningTime, Landmark |
| **SeatBookings** | One row per month, bus, seat and employee (ACTIVE / CANCELLED, who and why) |
| **Travel** | One row per employee per day: Morning YES/NO, Evening YES/NO |
| Attendance · Payments · Payment_Status · Daily_Summary · Dashboard · Settings | As before |

The `Bookings` sheet from v4 (per-trip bookings) is no longer used. You can delete it.

## Upgrading from v4

1. **Apps Script:** replace all of `Code.gs` and save. Run `setupSheets`. This is safe: it adds the new columns, sheets and settings, and keeps your data.
2. **Deploy → Manage deployments → ✏ → Version: New version → Deploy.** The URL stays the same.
3. **GitHub / Vercel:** upload everything in `web/` **except `config.js`** (keep yours): `admin.html` (new), `book.html`, `index.html`, `app.js`, `styles.css`, `sw.js`, `dashboard.html` and `cards.html`.
4. Open **`/admin.html`** and log in with the AdminKey:
   - **Buses:** check every bus, add the rest, and fill in driver and conductor.
   - **Routes & stops:** for each bus, add stops in order (1 = first pickup) with times, then **Save route**.
   - **Employees:** pick each person's bus, get-on stop and get-off stop. Use the filter *Missing stops* to find who's left. Make sure each **phone number** is correct, because employees use it to log in.
   - **Seats:** press **Auto-assign seats now** once. After that it happens every night.
5. On each bus phone, **log out and log in again**.
6. Share **`https://<your-site>/book.html`** with staff and replace the WhatsApp poll with it. Use **Copy for WhatsApp** on the admin page to post the final list.

## Settings (Settings sheet)

| Key | Default | Meaning |
|---|---|---|
| ConfirmDeadlineHour | 18 | Travel for a day must be confirmed before this hour on the day before |
| ConfirmDaysAhead | 7 | Days employees can confirm ahead |
| WarnUnconfirmed | TRUE | Scanner shows ⚠ when someone boards a trip they didn't confirm |
| SeatBookingOpensDay | 20 | From this day, employees can pick next month's seat |
| AutoSeats | TRUE | Nightly: give last month's seat (or a free one) to anyone without a seat |
| DailyPoolSeats | 4 | Spare seats at the back, never booked monthly |
| ReleaseSeatWhenOverdue | TRUE | Overdue payers lose this month's seat until they pay |
| AllowBooking / AllowSeatChange / BookingRequiresPaid | TRUE | Employee seat-booking rules |
| MonthlyFee, DailyFee, GraceDays, BlockOverdue, AllowBusCollection | | Payments (unchanged) |

## First-time install (new Sheet)

Create a Google Sheet, then go to **Extensions → Apps Script**. Paste `Code.gs` and `appsscript.json`, then run `setupSheets`. Then go to **Deploy → New deployment → Web app** with Execute as **Me** and access set to **Anyone**. Put the `/exec` URL in `web/config.js` and deploy `web/` to Vercel. Set Root Directory = `web`. Finally, run **🚌 Transport → Install daily automatic report**. This nightly job builds the reports, sends the email, updates payment status and assigns seats.
