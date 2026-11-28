# RNSIT teacher finder

    npm install
    node server.js          # http://localhost:3000

## Meeting bookings
- Students: search a teacher, tap **Book a meeting**, pick a free time, send.
- Teachers: on first start the server writes `teacher_links.csv` (one private dashboard link per teacher).
  Give each teacher their own link. **Treat it like a password and never commit or share the file.**
  The dashboard (`/teacher.html#t=...`) lists requests, with Confirm / Decline and optional desktop alerts.
- Email (optional). Without it, teachers still see requests on the dashboard. To email teachers and students, set:

      SMTP_HOST=smtp.example.com SMTP_PORT=587 SMTP_USER=... SMTP_PASS=... MAIL_FROM="RNSIT <noreply@rnsit.ac.in>" \
      BASE_URL=https://your-site.example node server.js

  `BASE_URL` is used in the links inside emails and in `teacher_links.csv`.

## Tests
    node test.js            # availability engine vs find_teacher.sql
    node test_booking.js    # booking API (uses a fresh campus.db: delete it afterwards)
