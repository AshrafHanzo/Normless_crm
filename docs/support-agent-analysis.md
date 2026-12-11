# Support tickets: what an AI agent can close, and what needs the team

Snapshot: 11 Dec 2026, 101 open tickets. "CS-338" means CS-0338.

## The answer

Yes, an AI agent is worth it, but not a new one from scratch. The hourly **ticket review** already reads
each open ticket, closes the finished ones, changes sizes and addresses, and messages the customer.
Grow that into the support agent.

| Group | Tickets | Who finishes it |
|---|---|---|
| 1. Parcel booked or moving, ticket only about waiting | up to 46 | AI, alone |
| 2. Waiting for dispatch, no parcel booked yet | 17 | AI, once the AWB exists |
| 3. Returns, replacements, wrong or damaged items | 20 | AI drives, team does one check |
| 4. Money, courier disputes, cancellations | 16 | Team decides |
| 5. Old duplicates | 2 | Team closes by hand |

So about 63 of 101 need no person, as long as parcels get booked.

## 1. Closes by itself (up to 46)

- Priority order, closed by rule (31): CS-399, 400, 401, 422, 423, 425, 426, 427, 428, 429, 430, 433, 437, 440, 442, 443, 444, 446, 448, 450, 455, 456, 457, 459, 460, 465, 466, 469, 472, 479, 483
- Other and Legal complaint (15): CS-309, 334, 367, 383, 387, 397, 405, 407, 413, 414, 416, 418, 419, 441, 474. The AI reads each one and keeps it open if there is more to it than waiting.

## 2. Waiting for dispatch (17)

CS-379, 382, 398, 406, 417, 420, 424, 438, 453, 454, 458, 470, 473, 475, 476, 478, 481

Nothing to decide. These need stock and an AWB. The agent can answer follow-ups with the dispatch date the
team has set, and close each one when its parcel is booked.

## 3. AI drives, team does one check (20)

| What the team does | Tickets |
|---|---|
| Check the returned item (QC) | CS-101, 102, 297, 307, 344, 371, 372, 393, 402, 410, 431 |
| Look at the damage or missing-item photos | CS-94, 219, 310, 421, 477, 484 |
| Confirm what to send or collect | CS-81, 244, 391 |

The agent can ask for photos and the unboxing video, book the return pickup, follow the return parcel, and
after the team marks QC, send the replacement and tell the customer.

## 4. Team decides (16)

| Ticket | What is needed |
|---|---|
| CS-338 | **Urgent.** Courier asks ₹2,260 on a prepaid order |
| CS-341 | **Urgent.** Parcel stuck in Kolkata after a COD dispute |
| CS-432, 434 | **Urgent.** Customer asked to cancel and the parcel is booked: cancel the AWB and refund, or refuse |
| CS-404 | Delhivery says the parcel is lost: refund or reship |
| CS-389 | Marked delivered, customer says not received: follow up with Delhivery |
| CS-403, 411 | Disputes the delivery attempts; parcel coming back |
| CS-339, 311, 308 | Legal threats with a refund or cancellation dispute |
| CS-377, 452 | Refund after cancellation: decide the amount |
| CS-228, 462 | Amount disputes |
| CS-23 | Old Delhivery escalation, parcel now returned |

## 5. Clean up (2)

CS-31 and CS-33 are both "hold this order" for #12586. Both parcels were cancelled.

## What the agent may and may not do

**On its own:** close a waiting ticket once the parcel is booked or gone; send tracking; change size or
address before pickup; ask for proof; book a return pickup within policy; follow returns; reopen a ticket
if the AWB is cancelled.

**Only after a person approves:** any refund or payment link payout, cancelling an order or AWB, accepting a
damage claim, a free replacement, anything about a legal threat beyond a status update.

**Never:** promise a date the team has not set.

## Build order

1. **Now:** deploy close-when-booked and Shiprocket tracking.
2. **One closer, not two:** the 30-minute shipped-ticket sweep and the hourly review overlap; merge them.
3. **Team queue:** every ticket the agent keeps gets one line, "needs: QC / photo check / refund approval /
   courier follow-up", so the Support page can be filtered to just those.
4. **Returns:** the agent follows each return and asks for QC the day the parcel reaches us.
5. **Refunds:** the agent prepares the amount from policy; the team approves with one tap.
