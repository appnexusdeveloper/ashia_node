# Test money: changes for the app team (30 December 2026)

While the server's `PAYMENT_MODE` is not `live`, every payment uses test money. No card, Mobile Money or bank gateway is called. All paths are under `/api/v1`.

## All apps
- Money APIs now return `"mode": "test"` (or `"live"`) at the top level of the response, and inside `data` when `data` is an object. Show a **TEST MONEY** badge when it is `test`.

## Customer app
| Endpoint | Change in test mode |
|---|---|
| `GET /payments/methods` | Returns only `wallet`. It has `is_enabled: false` and a `reason` when the balance is empty or the currency cannot be converted. |
| `POST /payments/intents` | Only `"method": "wallet"` is accepted (`terms_accepted: true` as before). Other methods answer 422 on `method`. Success marks the booking paid at once and returns `wallet_balance` and `receipt_url`. |
| Low balance | 422, code `INSUFFICIENT_BALANCE`. `field_errors` now has `balance`, `amount_needed` and `currency` (wallet currency), as well as `amount`. |
| `POST /payments/{id}/retry` | 409. Start a new wallet payment instead. |
| `GET /customer/wallet`, `GET /customer/wallet/transactions`, `POST /customer/wallet/test-topup` | Same endpoints. Refunds appear with `source: "refund"` and are converted at the rate the booking was paid at. |

Unchanged: payment is refused (409) until the transporter has confirmed. Wallets are held in XAF; other currencies are converted at the configured rate (see `fx_conversion`).

## Currency conversion (added 30 December 2026)
- Wallet history rows now have `original_amount`, `original_currency` and `fx_rate` (null when no conversion). `amount` and `currency` stay the wallet figures.
- `GET /customer/payments/{id}/receipt` returns `amount` in the booking currency plus `wallet_amount`, `wallet_currency`, `original_amount`, `original_currency` and `fx_rate`. The PDF receipt shows both amounts.

## Transporter app
- `GET /partner/wallet`, `GET /partner/wallet/transactions`, `POST /partner/wallet/test-topup`: same endpoints.
- When earnings are released after delivery, the fare minus commission is added to the wallet (`source: "earning"`).
- A withdrawal marked paid by the office is deducted from the wallet (`source: "withdrawal"`). No money is sent.

## Driver app
- **New:** `GET /driver/wallet` and `GET /driver/wallet/transactions`, same fields as the other wallets.
- Advances, settlement requests and driver payments are records only. No money is sent.

## Live mode
Test top-up is refused, only live-mode wallet entries count towards a balance, and no payment is settled automatically.
