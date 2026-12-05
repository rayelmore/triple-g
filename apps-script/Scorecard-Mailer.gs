/**
 * Triple-G Scorecard Mailer
 * Emails each member their finished scorecard when a leader finalizes a Wednesday round.
 * Runs on Ray's Google Workspace account and sends from ray.elmore@powerflightgolf.com.
 *
 * Safety:
 *  - Only a signed-in 3G leader (role "admin" in the app) can make it send. It checks the
 *    person's app login with Google, then reads their own users/{uid} record (1 database read).
 *  - Each round date is emailed once. Re-finalizing a round does not send duplicates.
 *  - At most 40 emails per round.
 *  - It only emails a round that leaders have finalized in the database, and only to members
 *    who played that round, at the email on record for them (Admin → Members). Anything else is skipped,
 *    so a leader login can't be used to send other email from Ray's address.
 *  - The subject line is set here, and any link in the card that doesn't point at the app is removed.
 *
 * To let a round be emailed again (for example after fixing a mistake), run allowResend()
 * below after changing the date in it.
 */
const PROJECT_ID = 'triple-g-de71a';
const WEB_API_KEY = 'AIzaSyApcbnU40cR2YrDNGpZrhxqFmDkN4bfh2g'; // the app's public web key (same one in index.html)
const SENDER_NAME = 'Triple-G Golf';
const MAX_PER_ROUND = 40;
const APP_ORIGIN = 'https://triple-g.powerflightgolf.com';
const FS_BASE = 'https://firestore.googleapis.com/v1/projects/' + PROJECT_ID + '/databases/(default)/documents/';

function doPost(e) {
  try {
    const req = JSON.parse(e.postData.contents);
    const user = lookupUser_(req.idToken);
    if (!user) return reply_({ ok: false, error: 'sign-in expired, sign out and back in' });
    if (!isLeader_(user.localId, req.idToken)) return reply_({ ok: false, error: 'only leaders can send scorecards' });

    const date = String(req.date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return reply_({ ok: false, error: 'bad round date' });

    const props = PropertiesService.getScriptProperties();
    const key = 'sent_' + date;
    const lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      const prev = props.getProperty(key);
      if (prev) return reply_({ ok: true, already: true, sentAt: prev });

      // The round must be finalized in the database; only its members, at their emails on record, get a card.
      const round = readRound_(date, req.idToken);
      if (!round) return reply_({ ok: false, error: 'that round isn\u2019t finalized yet' });
      const allowed = allowedEmails_(round, req.idToken);   // email (lower case) -> true
      const seen = {}, skipped = [];
      const cards = [];
      (req.cards || []).forEach(c => {
        const to = String((c && c.to) || '').trim().toLowerCase();
        if (!to || !allowed[to] || seen[to]) { if (c) skipped.push(String(c.name || c.to || '?')); return; }
        seen[to] = true; cards.push(c);
      });
      cards.splice(MAX_PER_ROUND);
      if (!cards.length) return reply_({ ok: false, error: 'no members of that round with an email on record', skipped: skipped });
      const subject = 'Your 3G scorecard \u00b7 ' + Utilities.formatDate(new Date(date + 'T12:00:00Z'), 'America/New_York', 'MMM d') +
        (round.course ? ' \u00b7 ' + round.course.slice(0, 60) : '');
      if (MailApp.getRemainingDailyQuota() < cards.length) {
        return reply_({ ok: false, error: 'the daily email limit is used up, try Re-finalize tomorrow' });
      }
      let sent = 0; const failed = [];
      cards.forEach(c => {
        try {
          GmailApp.sendEmail(String(c.to).trim(), subject,
            String(c.text || '').slice(0, 20000), { htmlBody: cleanHtml_(c.html), name: SENDER_NAME });
          sent++;
        } catch (err) { failed.push(String(c.name || c.to)); }
      });
      props.setProperty(key, new Date().toISOString() + ' · ' + sent + ' sent · by ' + (user.email || user.localId));
      return reply_({ ok: true, sent: sent, failed: failed, skipped: skipped });
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return reply_({ ok: false, error: String(err && err.message || err) });
  }
}

/** Reads the app login (a Firebase ID token). Returns {localId, email} or null.
 *  The token's signature is checked by Firestore itself in isLeader_ (a forged or expired token
 *  can't read the users record), so no API key is needed here. Here we only check that it is
 *  for this app and not expired. */
function lookupUser_(idToken) {
  if (!idToken) return null;
  try {
    let part = String(idToken).split('.')[1] || '';
    part += '===='.slice((part.length % 4) || 4);
    const p = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(part)).getDataAsString());
    const now = Math.floor(Date.now() / 1000);
    if (p.aud !== PROJECT_ID || p.iss !== 'https://securetoken.google.com/' + PROJECT_ID) return null;
    if (!p.exp || p.exp < now) return null;
    const uid = p.user_id || p.sub;
    return uid ? { localId: uid, email: p.email || '' } : null;
  } catch (err) {
    return null;
  }
}

/** Reads the caller's own users/{uid} record with their own login; leaders have role "admin". */
function isLeader_(uid, idToken) {
  const url = 'https://firestore.googleapis.com/v1/projects/' + PROJECT_ID + '/databases/(default)/documents/users/' + encodeURIComponent(uid);
  const r = UrlFetchApp.fetch(url, { headers: { Authorization: 'Bearer ' + idToken }, muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) return false;
  const f = JSON.parse(r.getContentText()).fields || {};
  return !!(f.role && f.role.stringValue === 'admin');
}

/** The finalized round from the database (read with the leader's own login), or null. */
function readRound_(date, idToken) {
  const r = UrlFetchApp.fetch(FS_BASE + 'rounds/' + date, { headers: { Authorization: 'Bearer ' + idToken }, muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) return null;
  const f = JSON.parse(r.getContentText()).fields || {};
  if (!(f.finalized && f.finalized.booleanValue === true)) return null;
  const scores = {};
  const sf = (f.scores && f.scores.mapValue && f.scores.mapValue.fields) || {};
  Object.keys(sf).forEach(id => { const v = sf[id]; if (v.integerValue !== undefined || v.doubleValue !== undefined) scores[id] = true; });
  return { scores: scores, course: (f.course && f.course.stringValue) || '' };
}

/** Emails on record (Admin → Members) for members who have a score in this round. */
function allowedEmails_(round, idToken) {
  const ok = {};
  let pageToken = '';
  for (let i = 0; i < 10; i++) {
    const r = UrlFetchApp.fetch(FS_BASE + 'roster?pageSize=300' + (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''),
      { headers: { Authorization: 'Bearer ' + idToken }, muteHttpExceptions: true });
    if (r.getResponseCode() !== 200) break;
    const body = JSON.parse(r.getContentText());
    (body.documents || []).forEach(d => {
      const f = d.fields || {};
      const id = (f.id && f.id.stringValue) || d.name.split('/').pop();
      const email = String((f.email && f.email.stringValue) || '').trim().toLowerCase();
      const guest = f.member && f.member.booleanValue === false;
      if (email && !guest && round.scores[id]) ok[email] = true;
    });
    pageToken = body.nextPageToken || '';
    if (!pageToken) break;
  }
  return ok;
}

/** The card's HTML with scripts, forms and frames removed, and any link that doesn't go to the app replaced. */
function cleanHtml_(html) {
  return String(html || '').slice(0, 100000)
    .replace(/<\/?(script|iframe|form|input|button|object|embed)[^>]*>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/href\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, (m, v) => {
      const u = v.replace(/^["']|["']$/g, '');
      return (u === APP_ORIGIN || u.indexOf(APP_ORIGIN + '/') === 0) ? m : 'href="' + APP_ORIGIN + '/"';
    })
    .replace(/<img[^>]*>/gi, '');
}

function reply_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/** Run once from the editor (Run ▶) to grant the script permission to send email. Sends you a test. */
function authorize() {
  GmailApp.sendEmail(Session.getActiveUser().getEmail(), 'Triple-G scorecard mailer is ready',
    'The scorecard mailer can now send email. Emails left today: ' + MailApp.getRemainingDailyQuota(), { name: SENDER_NAME });
  UrlFetchApp.fetch('https://www.googleapis.com/discovery/v1/apis', { muteHttpExceptions: true });
}

/** Lets one round be emailed again. Change the date, then Run ▶, then Re-finalize that round in the app. */
function allowResend() {
  PropertiesService.getScriptProperties().deleteProperty('sent_' + '2026-12-02');
}

/** Shows which rounds have been emailed (View ▸ Execution log). */
function listSent() {
  const all = PropertiesService.getScriptProperties().getProperties();
  Object.keys(all).filter(k => k.indexOf('sent_') === 0).sort().forEach(k => Logger.log(k.slice(5) + '  ' + all[k]));
}
