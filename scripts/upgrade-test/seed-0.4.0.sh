# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Seeds a stack running KinShip 0.4.0 (sourced by scripts/upgrade-test.sh, which provides the helpers used here).
# seed-0.4.0-rc.1.sh sources this file: a candidate and its release have the same API and schema (ADR 0037).
#
# The 0.3.0 seed's family without its surname particles (0.4.0 has no such column), and on top of it what 0.4.0 added, each
# through the API where 0.4.0 has a route for it:
#   - two-step sign-in (migrations 0029, 0030): the SuperAdmin enrols straight after setup, as 0.4.0 asks. The secret and the
#     recovery codes must come through the upgrade: a lost one would only show as a second enrolment, which the sign-in helper
#     does without a word, so the checks look at the rows themselves;
#   - a sign-in with a provider (0031), as a row for the Member (there is no provider in this test), and its account event;
#   - the wording of the invitation email changed by the SuperAdmin (0026). Mail itself stays off, so nothing is queued;
#   - notification settings (0033): the Member's own choices, the install's defaults and its time zone;
#   - the profile photo also shows Eleanor (tagged, step 58), has a crop (0034, one more file on disk) and a rounded location (0035);
#   - Lone's unknown father is replaced with Bruno, who is on the tree (ADR 0048), so one placeholder is left.
#
# The photo needs a file key: SEED_FILE_KEY=1 makes upgrade-test.sh put one in .env before that stack starts, and keep it for the
# upgraded one. SEED_PHOTOS, SEED_CROPS and SEED_MAIL_TEMPLATES are how many of each the seed leaves (the script counts with them).
#
# What it makes, the fictional Hale family:
#   Dr. Marcus Hale (setup person, linked to the SuperAdmin, with the profile photo), Eleanor Brandt (his wife, linked to the
#   Member account), their children Thomas "Tom" and Ruth, and Marcus's parents Walter Hale Sr. (deceased) and Margaret Ames,
#   married; Lone Hale and her brother Twin Hale, children of Bruno Hale and an unknown mother (an Unknown relationship);
#   Vera Hale, linked to the Visiting User; and a fourth, disabled account linked to nobody.
SEED_FILE_KEY=1
SEED_PHOTOS=1
SEED_CROPS=1
SEED_MAIL_TEMPLATES=1

seed_disabled_email="former@example.com"
seed_disabled_password="upgrade-former-$(rand 6)"

seed_previous_release() {
  local token created answer="$work/seed-setup.json"
  token="$(compose logs --no-color --no-log-prefix api | grep -A2 'one-time setup token' | tail -1 | tr -d ' ')"
  [ -n "$token" ] || fail "no setup token in the previous release's api log"
  created="$(post /api/setup "$(printf '{"token":"%s","displayName":"Marcus Hale","email":"%s","password":"%s","treeName":"Hale Family","person":{"givenName":"Marcus","surname":"Hale"}}' "$token" "$admin_email" "$admin_password")" -c "$jar" -o "$answer" -w '%{http_code}')"
  [ "$created" = "201" ] || fail "setup of the previous release failed: $created $(cat "$answer")"
  # 0.4.0 asks every SuperAdmin to enrol in two-step sign-in before anything else.
  expect enrol "$(totp_next "$answer")" "what 0.4.0 asks for after setup"
  expect 200 "$(totp_finish "$jar" "$admin_email" "$answer")" "the SuperAdmin's two-step enrolment"
  rm -f "$answer"

  marcus="$(sql "select person_id from users where email = '$admin_email'")"
  [ -n "$marcus" ] || fail "the SuperAdmin is not linked to Marcus"
  api_patch "/api/people/$marcus" '{"gender":"male","birth":{"value":"1955-03-14"},"namePrefix":"Dr."}' >/dev/null
  eleanor="$(new_person '{"givenName":"Eleanor","surname":"Brandt","gender":"female","birth":{"value":"1957-06-02"}}')"
  walter="$(new_person '{"givenName":"Walter","surname":"Hale","nameSuffix":"Sr.","gender":"male","birth":{"value":"1928-01-09"},"deceased":true,"death":{"value":"2001-11-23"}}')"
  margaret="$(new_person '{"givenName":"Margaret","surname":"Ames","marriedSurname":"Ames Hale","gender":"female","birth":{"value":"1930-04-21"}}')"
  union_marcus="$(new_union "$marcus" "$eleanor" married 1982-09-18)"
  union_walter="$(new_union "$walter" "$margaret" married 1952-05-03)"
  api_post "/api/people/$marcus/parents" "$(printf '{"parentId":"%s","unionId":"%s"}' "$walter" "$union_walter")" >/dev/null
  api_post "/api/people/$marcus/children" "$(printf '{"child":{"givenName":"Thomas","surname":"Hale","nickname":"Tom","gender":"male","birth":{"value":"1984-02-11"}},"unionId":"%s"}' "$union_marcus")" >/dev/null
  api_post "/api/people/$marcus/children" "$(printf '{"child":{"givenName":"Ruth","surname":"Hale","gender":"female","birth":{"value":"1987-08-30"}},"unionId":"%s"}' "$union_marcus")" >/dev/null

  # Lone has no parents on the tree: adding her brother makes an Unknown father and an Unknown mother (0015).
  lone="$(new_person '{"givenName":"Lone","surname":"Hale","gender":"female","birth":{"value":"1990-05-05"}}')"
  twin="$(api_post "/api/people/$lone/siblings" '{"sibling":{"givenName":"Twin","surname":"Hale","gender":"male","birth":{"value":"1992-07-07"}}}' | json "['person']['id']")"
  vera="$(new_person '{"givenName":"Vera","surname":"Hale","gender":"female","birth":{"value":"1960-01-01"}}')"
  # Her unknown father turns out to be someone on the tree already (ADR 0048): Bruno takes his place beside the unknown mother.
  bruno="$(new_person '{"givenName":"Bruno","surname":"Hale","gender":"male","birth":{"value":"1961-08-08"}}')"
  local unknown_father
  unknown_father="$(sql "select id from people where is_placeholder and gender = 'male'")"
  [ -n "$unknown_father" ] || fail "no unknown father was made for Lone and Twin"
  api_post "/api/people/$unknown_father/replacement" "$(printf '{"personId":"%s"}' "$bruno")" >/dev/null
  expect 1 "$(sql 'select count(*) from people where is_placeholder')" "placeholders after the replacement"

  # Three more accounts, as rows (accepting an invitation needs a browser-like flow). The hashes are made by 0.4.0's own library.
  local member_hash user_hash former_hash
  member_hash="$(hash_password "$member_password")"
  user_hash="$(hash_password "$user_password")"
  former_hash="$(hash_password "$seed_disabled_password")"
  sql "insert into users (email, display_name, password_hash, role, person_id) values
         ('$member_email', 'Eleanor Hale', '$member_hash', 'member', '$eleanor'),
         ('$user_email', 'Visiting User', '$user_hash', 'user', null),
         ('$seed_disabled_email', 'Former Member', '$former_hash', 'member', null)" >/dev/null
  visitor="$(sql "select id from users where email = '$user_email'")"
  api PUT "/api/admin/accounts/$visitor/person" "$(printf '{"personId":"%s","currentPersonId":null}' "$vera")" >/dev/null
  local former
  former="$(sql "select id from users where email = '$seed_disabled_email'")"
  api_post "/api/admin/accounts/$former/disable" '{}' >/dev/null

  # Each account's own settings, through PATCH /api/auth/me as that account.
  api_patch /api/auth/me '{"treeWheel":"scroll","treeDefaultView":"pedigree","showExtendedRelatives":true}' >/dev/null
  local other="$work/seed-other-cookies.txt" code
  rm -f "$other"
  expect 200 "$(login_status "$member_email" "$member_password" -c "$other")" "the Member signing in to 0.4.0"
  seed_patch_me "$other" '{"nameForm":"married","weekStart":"monday"}'
  code="$(curl -s -o /dev/null -w '%{http_code}' -X PUT -H 'X-KinShip-Request: 1' -H 'Content-Type: application/json' -H "Origin: ${base}" -b "$other" \
    -d '{"birthdayLead":"1w","birthdayInApp":null,"birthdayEmail":false,"remembranceInApp":true,"remembranceEmail":null,"digest":false}' "${base}/api/notifications/settings")"
  expect 200 "$code" "the Member's notification settings"
  rm -f "$other"
  expect 200 "$(login_status "$user_email" "$user_password" -c "$other")" "the Visiting User signing in to 0.4.0"
  seed_patch_me "$other" '{"nameForm":"maiden"}'
  rm -f "$other"

  # The profile photo. A gradient, so the picture is not one flat color; JPEG from sharp in the 0.4.0 api container.
  local photo="$work/seed-photo" mime=image/jpeg out
  if ! compose exec -T api node -e '
      import("sharp").then(async ({ default: sharp }) => {
        const w = 240, h = 180, px = Buffer.alloc(w * h * 3);
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) px.set([x, y, 120], (y * w + x) * 3);
        process.stdout.write(await sharp(px, { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality: 85 }).toBuffer());
      }).catch((e) => { console.error(e); process.exit(1); });' > "$photo" 2>/dev/null \
     || [ "$(head -c 3 "$photo" | od -An -tx1 | tr -d ' \n')" != "ffd8ff" ]; then
    echo "sharp in the 0.4.0 container did not make a JPEG; using a PNG made here"
    mime=image/png
    python3 - "$photo" <<'PY'
import struct, sys, zlib
w, h = 240, 180
raw = b"".join(b"\x00" + bytes(v for x in range(w) for v in (x, y, 120)) for y in range(h))
def chunk(kind, data):
    body = kind + data
    return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)
open(sys.argv[1], "wb").write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))
PY
  fi
  out="$(curl -s -w '\n%{http_code}' -X POST -H 'X-KinShip-Request: 1' -H "Origin: ${base}" -H "Content-Type: ${mime}" -b "$jar" --data-binary "@$photo" "${base}/api/people/${marcus}/photos")"
  code="${out##*$'\n'}"; out="${out%$'\n'*}"
  expect 201 "$code" "the seed's photo upload to 0.4.0 ($out)"
  seed_photo_id="$(echo "$out" | json "['photo']['id']")"
  seed_photo_mime="$mime"
  api_patch "/api/media/$seed_photo_id" '{"takenOn":"1999-07"}' >/dev/null
  api_patch "/api/people/$marcus" "$(printf '{"photoMediaId":"%s"}' "$seed_photo_id")" >/dev/null
  seed_avatar_sum="$(curl -s -b "$jar" "${base}/api/media/${seed_photo_id}/avatar" | openssl dgst -sha256 | awk '{print $NF}')"
  expect 1 "$(sql 'select count(*) from media_files')" "photos in the seeded 0.4.0"

  # What 0.4.0 can do with a photo: tag someone else, keep a rounded location, and a crop of the profile photo.
  api_post "/api/media/$seed_photo_id/people" "$(printf '{"personId":"%s"}' "$eleanor")" >/dev/null
  api PUT "/api/media/$seed_photo_id/location" '{"latitude":40.712776,"longitude":-74.005974,"exact":false}' >/dev/null
  seed_crop_id="$(api PUT "/api/people/$marcus/avatar-crop" "$(printf '{"mediaId":"%s","x":60,"y":30,"size":120}' "$seed_photo_id")" | json "['avatarId']")"
  seed_crop_sum="$(curl -s -b "$jar" "${base}/api/avatars/${seed_crop_id}" | openssl dgst -sha256 | awk '{print $NF}')"

  # The install's own settings.
  api PUT /api/admin/notification-defaults '{"birthdayLead":"1d","remembranceInApp":true,"timeZone":"America/New_York"}' >/dev/null
  api PUT /api/admin/mail/templates/invitation '{"fields":{"subject":"Come and see the Hale family tree"}}' >/dev/null

  # A provider the Member signed in with once. A row: there is no provider here, and SSO stays off.
  sql "insert into user_identities (user_id, issuer, subject) select id, 'https://sso.example.com', 'eleanor-0001' from users where email = '$member_email';
       insert into account_events (user_id, kind, detail, issuer) select id, 'identity_linked', 'email', 'https://sso.example.com' from users where email = '$member_email'" >/dev/null

  expect 10 "$(sql 'select count(*) from user_recovery_codes where used_at is null')" "the SuperAdmin's recovery codes"
  seed_totp_sum="$(seed_totp_fingerprint)"
  [ -n "$seed_totp_sum" ] || fail "the SuperAdmin has no confirmed two-step sign-in in the seeded 0.4.0"
}

# A fingerprint of the SuperAdmin's two-step sign-in: the secret and the recovery codes, never shown themselves.
seed_totp_fingerprint() {
  sql "select md5(t.secret || (select string_agg(c.code_hash, '|' order by c.lookup) from user_recovery_codes c where c.user_id = t.user_id))
         from user_totp t join users u on u.id = t.user_id where u.email = '$admin_email' and t.confirmed_at is not null"
}

# PATCH /api/auth/me with another account's cookie jar; fails the test on anything but 200.
seed_patch_me() { # <jar> <json>
  local code
  code="$(curl -s -o /dev/null -w '%{http_code}' -X PATCH -H 'X-KinShip-Request: 1' -H 'Content-Type: application/json' -H "Origin: ${base}" -b "$1" -d "$2" "${base}/api/auth/me")"
  expect 200 "$code" "PATCH /api/auth/me $2"
}

# Counts and values that must be the same after the upgrade (the digest in the main script covers the 0.1 columns of every row;
# these cover what 0.3.0 and 0.4.0 added, and say what a human would look for if it fails).
assert_seed_after_upgrade() {
  local real=10
  expect 1 "$(sql 'select count(*) from people where is_placeholder')" "placeholder people after the upgrade"
  expect "$((real + 1))" "$(sql 'select count(*) from people')" "people after the upgrade ($real real, one placeholder)"
  expect 3 "$(sql 'select count(*) from unions')" "relationships after the upgrade"
  expect 5 "$(sql 'select count(*) from person_parents')" "parent links after the upgrade"
  expect 4 "$(sql 'select count(*) from users')" "accounts after the upgrade"
  expect "widowed" "$(sql "select status from unions where id = '$union_walter'")" "Walter and Margaret's relationship"
  expect "married" "$(sql "select status from unions where id = '$union_marcus'")" "Marcus and Eleanor's relationship"
  expect "$vera" "$(sql "select person_id from users where email = '$user_email'")" "the Visiting User's person"
  expect "$eleanor" "$(sql "select person_id from users where email = '$member_email'")" "the Member's person"

  # Names (0017).
  expect "Dr.|Marcus" "$(sql "select name_prefix || '|' || given_name from people where id = '$marcus'")" "Marcus's prefix"
  expect "Sr." "$(sql "select name_suffix from people where id = '$walter'")" "Walter's suffix"
  expect "Tom" "$(sql "select nickname from people where given_name = 'Thomas'")" "Thomas's nickname"
  expect "Ames Hale" "$(sql "select married_surname from people where id = '$margaret'")" "Margaret's married surname"
  expect "$bruno" "$(sql "select distinct case when p.gender = 'male' then p.id end from person_parents l join unions u on u.id = l.union_id join people p on p.id in (u.partner_a_id, u.partner_b_id) where l.child_id in ('$lone', '$twin') and p.gender = 'male'")" "the father of Lone and Twin, once unknown"

  # The accounts' settings (0017, 0018, 0020) and the disabled account (0019).
  expect "married|monday" "$(sql "select name_form || '|' || week_start from users where email = '$member_email'")" "the Member's name form and week start"
  expect "maiden" "$(sql "select name_form from users where email = '$user_email'")" "the Visiting User's name form"
  expect "scroll|pedigree|true|sunday" "$(sql "select tree_wheel || '|' || tree_default_view || '|' || show_extended_relatives || '|' || week_start from users where email = '$admin_email'")" "the SuperAdmin's chart settings"
  expect 1 "$(sql "select count(*) from users where email = '$seed_disabled_email' and disabled_at is not null")" "the disabled account"
  expect 401 "$(login_status "$seed_disabled_email" "$seed_disabled_password")" "the disabled account signing in with its right password"
  expect 2 "$(sql "select count(*) from pg_trigger where tgrelid = 'users'::regclass and tgname like 'users_keep_a_superadmin_%'")" "the two last-SuperAdmin triggers"

  # The photo (0021, 0022): its row, its link, Marcus's profile photo, its date, and the same picture served back.
  expect 1 "$(sql "select count(*) from media_files where id = '$seed_photo_id' and mime = '$seed_photo_mime' and taken_on = '1999-07'")" "the seed's photo row"
  expect "$seed_photo_id" "$(sql "select photo_media_id from people where id = '$marcus'")" "Marcus's profile photo"
  expect 1 "$(sql "select count(*) from media_people where media_id = '$seed_photo_id' and person_id = '$marcus'")" "the photo's link to Marcus"

  expect 1 "$(sql "select count(*) from media_people where media_id = '$seed_photo_id' and person_id = '$eleanor'")" "Eleanor's tag in the photo"
  expect "60|30|120" "$(sql "select x || '|' || y || '|' || size from person_avatars where id = '$seed_crop_id' and person_id = '$marcus'")" "Marcus's crop (0034)"
  expect "40.71|-74.01|false" "$(sql "select trim_scale(latitude) || '|' || trim_scale(longitude) || '|' || exact from media_locations where media_id = '$seed_photo_id'")" "the photo's rounded location (0035)"

  # Two-step sign-in (0029), the provider's identity and its event (0031), the email wording (0026), notifications (0033).
  expect "$seed_totp_sum" "$(seed_totp_fingerprint)" "the SuperAdmin's two-step secret and recovery codes"
  expect "https://sso.example.com|eleanor-0001" "$(sql "select i.issuer || '|' || i.subject from user_identities i join users u on u.id = i.user_id where u.email = '$member_email'")" "the Member's provider identity"
  expect 1 "$(sql "select count(*) from account_events where kind = 'identity_linked'")" "the account event"
  expect "Come and see the Hale family tree" "$(sql "select subject from mail_template_overrides where template = 'invitation'")" "the invitation's own subject"
  expect "1w||false|true||false" "$(sql "select concat_ws('|', notify_birthday_lead, coalesce(notify_birthday_in_app::text, ''), notify_birthday_email::text, notify_remembrance_in_app::text, coalesce(notify_remembrance_email::text, ''), notify_digest::text) from users where email = '$member_email'")" "the Member's notification choices"

  # Through the API, as an admin signed in just for this check (a fresh cookie jar: the main one may predate a restore).
  local jar2="$work/assert-cookies.txt" code
  rm -f "$jar2"
  expect 200 "$(kinship_sign_in "$admin_email" "$admin_password" "$jar2")" "sign-in for the seed checks"
  expect "$real" "$(curl -s -b "$jar2" "${base}/api/people?limit=50" | python3 -c 'import json,sys; print(len(json.load(sys.stdin)["items"]))')" "people in GET /api/people (the placeholder is left out)"
  expect "Thomas" "$(curl -s -b "$jar2" "${base}/api/people?q=tom%20hale" | python3 -c 'import json,sys; print(" ".join(p["givenName"] for p in json.load(sys.stdin)["items"]))')" "search by nickname"
  expect "Margaret" "$(curl -s -b "$jar2" "${base}/api/people?q=margaret%20hale" | python3 -c 'import json,sys; print(" ".join(p["givenName"] for p in json.load(sys.stdin)["items"]))')" "search by married surname"
  expect "$seed_photo_id" "$(curl -s -b "$jar2" "${base}/api/people/${marcus}" | json "['person']['photoMediaId']")" "photoMediaId in GET /api/people/:id"
  code="$(curl -s -o "$work/seed-avatar" -w '%{http_code}' -b "$jar2" "${base}/api/media/${seed_photo_id}/avatar")"
  expect 200 "$code" "the seed photo's avatar after the upgrade"
  expect "$seed_avatar_sum" "$(openssl dgst -sha256 "$work/seed-avatar" | awk '{print $NF}')" "the seed photo's avatar bytes after the upgrade"
  expect 200 "$(curl -s -o /dev/null -w '%{http_code}' -b "$jar2" "${base}/api/media/${seed_photo_id}/full")" "the seed photo's full size after the upgrade"
  expect "$seed_photo_id" "$(curl -s -b "$jar2" "${base}/api/media" | python3 -c 'import json,sys; print(" ".join(m["id"] for m in json.load(sys.stdin)["items"] if m["id"] == sys.argv[1]))' "$seed_photo_id")" "the seed photo on the Media page"
  expect 200 "$(curl -s -o /dev/null -w '%{http_code}' -b "$jar2" "${base}/api/avatars/${seed_crop_id}")" "the crop after the upgrade"
  expect "$seed_crop_sum" "$(curl -s -b "$jar2" "${base}/api/avatars/${seed_crop_id}" | openssl dgst -sha256 | awk '{print $NF}')" "the crop's bytes after the upgrade"
  expect "1d|True|America/New_York" "$(curl -s -b "$jar2" "${base}/api/admin/notification-defaults" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["defaults"]["birthdayLead"], d["defaults"]["remembranceInApp"], d["timeZone"], sep="|")')" "the notification defaults"
  rm -f "$jar2"
}
