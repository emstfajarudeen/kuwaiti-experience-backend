# Customer account and support API

Start with the [mobile app API reference](app-api-reference.md) for the current screen map, endpoint inventory, integration examples and AI handoff instructions. This guide adds account/support details.

Implemented base: `/api/v2`. OpenAPI: [customer-openapi.json](customer-openapi.json). These endpoints implement the first selected App 2 screens. Existing v1 responses remain a legacy contract; mobile clients should use v2 for this section. The rest of App 2 is still planned.

Postman: import the [collection](postman/kuwaitiexperience.postman_collection.json) and [local environment](postman/local.postman_environment.json). See the [testing instructions](postman/README.md) for login, profile/photo, phone changes and CMS requests.

Edit Profile is also implemented: see [customer-profile-api.md](customer-profile-api.md) for profile save, private photo upload/removal and session-bound phone-change OTPs. All Customer responses now include nullable `profile_photo_id`.

## Phone or email verification and login

Customers sign in with a code sent by SMS **or** by email. Both use the same endpoints and limits; only the first request differs.

**Email sign-in is off unless the server sets `CUSTOMER_EMAIL_LOGIN=true`.** While it is off, `POST /customer/auth/otp` with an email returns HTTP 403 `EMAIL_LOGIN_DISABLED` and the phone flow is exactly as before. Verifying an email from the profile works either way. Turn it on once the app supports email sign-in.

- Send `{ "phone_e164": "+96590987788" }` **or** `{ "email": "noura@example.com" }` to `POST /customer/auth/otp`, never both (422). Email is matched without case.
- SMS codes go through Twilio Verify. Email codes are made by the backend and sent through Mailjet (subject "Your Kuwaiti Experience verification code"); they need `CUSTOMER_OTP_SECRET` and Mailjet. The fixed development code `2580` works for both.
- The OTP receipt and the verify response include `channel` (`phone` or `email`).
- Only a **verified** phone or email signs in.
  - An email that another account holds **unverified**: the verify step returns HTTP 409 `EMAIL_LOGIN_NOT_ENABLED`, telling the customer to sign in by phone and verify the email in their profile.
  - A phone that another account holds **unverified** (an email account's phone): the person who proves it by SMS gets `next_action: "create_account"`, and registering moves the phone to the new account; the email account loses it. Nobody can block a real phone owner by typing their number.
- Registration (`POST /customers`):
  - after an SMS code: the phone is verified; `email` is optional and saved unverified (as before);
  - after an email code: the email is verified (the body's `email` is ignored); `phone_e164` is **required** and saved unverified. A phone already on another account returns 409 `PHONE_IN_USE`.
- Phones and emails are each unique across accounts. The Customer object has `phone_verified_at` and `email_verified_at`; `phone_e164` can be `null` only for an email account whose unverified phone was taken by the person who verified it. Booking a car then returns 422 `PHONE_REQUIRED` until a phone is added.


1. `POST /customer/auth/otp` with `{ "phone_e164": "+96590987788" }`. Success is HTTP 202: `{ "data": { "id": "<uuid>", "expires_at": "<UTC ISO date>", "resend_available_at": "<UTC ISO date>" } }`. No account information or OTP is returned. SMS delivery is disabled until configured.
2. Display four numeric boxes and derive the resend timer from `resend_available_at`. `POST /customer/auth/otp/{id}/resend` after that time returns the same receipt shape. Codes expire after 5 minutes. Normal SMS mode has a 60-second resend cooldown and a limit of 5 sends per phone per hour. The temporary fixed-code mode has no resend cooldown and allows 10 OTP requests per phone per minute. Both modes limit each challenge to 5 guesses. Re-requesting a code does not bypass the phone budget. Authentication routes also limit each IP-plus-phone/challenge/token combination to 30 requests per minute, with a 5-minute block when exceeded. Different users sharing an IP have separate limits.
3. `POST /customer/auth/otp/{id}/verify` with `{ "code": "0123" }`. Keep the code as a string to preserve leading zeros. Success: `{ "data": { "next_action": "sign_in", "verification_token": "<opaque proof>", "expires_in": 600 } }`; `next_action` is `sign_in` or `create_account`. This proof is one use and must not be treated as an authenticated session.
4. For `sign_in`, `POST /customer/auth/session` with `{ "verification_token": "<proof>" }`.
5. For `create_account`, `POST /customers` with the verified proof and profile fields:

```json
{
  "verification_token": "<proof>",
  "first_name": "Mariam",
  "last_name": "Al-Khaled",
  "email": null
}
```

`email` is optional. When it is given, the customer gets a welcome email through Mailjet after the account is created. It is sent in the background, so a mail problem never fails or slows down registration.

Account creation returns HTTP 201; sign-in/refresh return HTTP 200. All three return the same schema:

```json
{
  "data": {
    "customer": {
      "id": 1,
      "phone_e164": "+96590987788",
      "first_name": "Mariam",
      "last_name": "Al-Khaled",
      "email": null,
      "profile_photo_id": null,
      "phone_verified_at": "2026-10-20T06:00:00.000Z",
      "created_at": "2026-10-20T06:00:00.000Z",
      "updated_at": null
    },
    "credentials": {
      "access_token": "<opaque customer access credential>",
      "refresh_token": "<opaque rotating refresh credential>",
      "expires_in": 900
    }
  }
}
```

Customer credentials are opaque tokens with digests stored in the database, isolated from admin JWTs. Access expires in 15 minutes and sessions have a 7-day absolute lifetime. Store credentials in the mobile OS secure storage. Send `Authorization: Bearer <access_token>` to authenticated customer calls. `GET /customer/me` returns exactly the same `customer` object under `data`. No aliases such as `name`/`phone` or omitted nullable keys occur. The app composes the display name and initials.

`POST /customer/auth/refresh` takes `{ "refresh_token": "<token>" }` without an Authorization header. Refresh rotates both credentials and invalidates the old access token. Reuse of an old refresh token revokes that session. API routes reject CMS cookies and admin credentials.

"Continue as guest" is app-local and requires no token. Public content, contact and legal requests work without a customer session. Profile editing is documented separately above. [Place bookmarks](explore-api.md#bookmarks) and [saved-address management](saved-addresses-api.md) are implemented; saved videos remain pending.

## Logout and deletion

`POST /customer/auth/logout` with customer bearer auth revokes the current session and returns HTTP 204 with no body. Clear local credentials afterward. Other sessions remain valid. Repeating the request with the revoked credential returns 401.

`DELETE /customer/me` returns HTTP 204 after a transaction permanently erases the customer, all sessions/refresh digests, matching phone OTP state, and contact requests associated with that customer. Auth must originate from an OTP verification within the past 10 minutes; otherwise HTTP 403 `REAUTHENTICATION_REQUIRED` tells the app to repeat the existing phone login flow and retry. No password is used.

Guest contact submissions have no verified customer owner and are not deleted by matching unverified email/name text. Future booking/payment retention needs a separate policy before those tables are introduced. The current implementation has no booking/payment records to retain. The same verified phone may create a new account after deletion; old credentials remain invalid.

## Legal pages

`GET /pages/privacy-policy` and `GET /pages/terms-and-conditions` use the app's `Accept-Language: en|ar` header (default English; existing `?locale=` remains a fallback). They return a complete persisted `pages` object with a `page_translations` array containing one selected row. Keys retain their SQL names: `id`, `slug`, `status`, `published_at`, `created_at`, `updated_at`; translation keys are `id`, `page_id`, `locale`, `title`, nullable `eyebrow`, `body`, `body_format`, nullable `seo_title`, nullable `seo_description`. Nullable keys are always present. Missing Arabic fields fall back to English per field, including the matching `body_format` when `body` falls back. `meta.locale` identifies the selected row; `meta.content_hash` identifies the effective slug/locale/title/body. If `body_format` is `plain_text`, escape and preserve line breaks. If it is `html`, render the server-sanitized rich content in a constrained content container, never in an attribute or script.

Registration does not require legal page hashes or record acceptance. The app handles its own acceptance UI. Draft/future pages are hidden. Missing legal pages return 404; recognized unrelated Figma placeholder copy returns 503 `LEGAL_CONTENT_UNAVAILABLE`.

Use the CMS Pages Quill editor to publish approved Kuwaitiexperience English/Arabic content under these slugs. The supplied screenshot text and demo seed text are not approved legal policies. No legal copy is automatically seeded or published. Publishing is rejected while known placeholder copy remains.

## Contact and WhatsApp

`POST /contact-requests` takes `{ "full_name": "Mariam Al-Khaled", "email": "mariam@example.com", "phone_number": "+96599998888", "inquiry_type": "Corporate & Event Transport", "message": "Please help with my enquiry" }`. Name, email, and message are required; phone and inquiry type are optional/null. Names are 1–120 characters, email is at most 254, phone uses 8–15 digits with an optional leading `+`, inquiry type is 1–120 characters, and the trimmed message is 1–300 characters. HTTP 201 returns `{ "data": { "id": 1, "created_at": "<UTC ISO date>" } }`, a submission receipt. Guest requests are permitted. A valid optional customer bearer token associates the message with that account; invalid credentials are rejected. Limit: 5 submissions per IP per hour. The durable CMS inbox is the support workflow; no outbound email is claimed.

`GET /site` exposes the same safe database field names as `GET /admin/site`: `id`, `brand_name`, nullable `direct_phone_number`, `direct_phone_description`, `whatsapp_number`, `whatsapp_description`, `contact_email`, `headquarters_name`, `headquarters_address`, `headquarters_map_url`, array `contact_inquiry_types`, nullable app links and logo fields, and `updated_at`. Resolve `logo_image_key` through `meta.images`. Build direct call, WhatsApp, email, and map actions in the client, and hide a contact card when its destination is null. Configure these values through CMS Site settings. See [Contact Us frontend reference](contact-us-frontend-reference.md).

## CMS/admin

Browser inbox: `/admin/contact-requests`; detail and status form: `/admin/contact-requests/{id}`. Existing signed admin cookies, CSRF and no-store rules apply. Customer-submitted text is escaped. Statuses: `new`, `in_progress`, `resolved`.

Admin bearer endpoints under `/api/v2/admin`: `GET /contact-requests?page=1&status=new`, `GET /contact-requests/{id}`, `PATCH /contact-requests/{id}` with `{ "status": "resolved" }`. List/show/update use the exact same `ContactRequest` serializer, including `id`, nullable `customer_id`, `full_name`, `email`, `phone_number`, `inquiry_type`, `message`, `status`, `created_at`, nullable `updated_at`. List metadata uses `page`, `per_page` (20), `total`, `last_page`. Status updates are audited. No public read endpoint exposes messages.

`GET /admin/pages/{slug}?locale=en` and `GET /admin/site` use admin authentication and retain stored translation rows for editing. Existing v1 CMS APIs keep their legacy shapes for compatibility.

## Errors and deployment

Errors use the existing `{ "error": { "code": "INVALID_OTP", "message": "...", "requestId": "...", "fields": {} } }` structure; `fields` is consistently optional for errors with field details. Common codes: 401 `UNAUTHENTICATED`, `INVALID_VERIFICATION`, `INVALID_REFRESH_TOKEN`; 422 `VALIDATION_FAILED`, `INVALID_CHALLENGE`, `INVALID_OTP`; 409 `CUSTOMER_EXISTS`, `REGISTRATION_REQUIRED`; 429 `OTP_RATE_LIMITED`, `RATE_LIMITED`; 503 `OTP_UNAVAILABLE`, `OTP_DELIVERY_FAILED`, `LEGAL_CONTENT_UNAVAILABLE`. Missing resources are 404 `NOT_FOUND`. Clients should branch on status/code, not message wording. v2 responses use `Cache-Control: no-store`.

Apply migration `1760000000006_create_customer_accounts` using the normal controlled migration process. This adds customer/support tables only. It does not migrate v1 payloads or seed data. Phone delivery uses Twilio Verify: set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_VERIFY_SERVICE_SID`, and set the Verify service's code length to 4 to match the API. Twilio generates, sends and checks the code; the backend keeps the challenge, cooldown, send limits and attempt count. Twilio errors return 503 `OTP_DELIVERY_FAILED`, an invalid number returns 422 `INVALID_PHONE`, and Twilio's own send limit returns 429 `OTP_RATE_LIMITED`. When Twilio refuses a request, the server log gets a `Twilio Verify request failed` warning with Twilio's HTTP status, error code and reason (links removed) and only the last 4 digits of the phone; the OTP and credentials are never logged. For example, code 21608 means a trial account tried to text a number that is not a Verified Caller ID. For a development or staging server, set `CUSTOMER_OTP_SECRET` and `CUSTOMER_OTP_DEV_RESPONSE=true` to skip SMS and use fixed code `2580` for request/resend challenges. The code is never returned in the response. The option works even with `NODE_ENV=production` and is ignored only in tests; without it or Twilio, request/resend fails closed with 503. Disable this temporary option before serving real customer traffic. Resend email is not used for phone verification, per the user's decision.

Verified 20 October 2026: `node ace test functional` passed all 25 tests (12 customer/support tests including concurrent OTP requests and verification); `npm run typecheck`, `npm run lint`, `npm run build` passed. The new migration was applied to local `kuwaitiexperience_dev` without reseeding existing data. Tests used only `kuwaitiexperience_test`. Real SMS delivery and approved legal copy remain configuration/content inputs.
