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
 *
 * To let a round be emailed again (for example after fixing a mistake), run allowResend()
 * below after changing the date in it.
 */
const PROJECT_ID = 'triple-g-de71a';
const WEB_API_KEY = 'AIzaSyApcbnU40cR2YrDNGpZrhxqFmDkN4bfh2g'; // the app's public web key (same one in index.html)
const SENDER_NAME = 'Triple-G Golf';
const MAX_PER_ROUND = 40;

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

      const cards = (req.cards || []).slice(0, MAX_PER_ROUND)
        .filter(c => c && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(c.to || '').trim()));
      if (MailApp.getRemainingDailyQuota() < cards.length) {
        return reply_({ ok: false, error: 'the daily email limit is used up, try Re-finalize tomorrow' });
      }
      let sent = 0; const failed = [];
      cards.forEach(c => {
        try {
          GmailApp.sendEmail(String(c.to).trim(), String(c.subject || 'Your 3G scorecard').slice(0, 200),
            String(c.text || ''), { htmlBody: String(c.html || ''), name: SENDER_NAME });
          sent++;
        } catch (err) { failed.push(String(c.name || c.to)); }
      });
      props.setProperty(key, new Date().toISOString() + ' · ' + sent + ' sent · by ' + (user.email || user.localId));
      return reply_({ ok: true, sent: sent, failed: failed });
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return reply_({ ok: false, error: String(err && err.message || err) });
  }
}

/** Confirms the app login is real and current. Returns {localId, email} or null. */
function lookupUser_(idToken) {
  if (!idToken) return null;
  const r = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + WEB_API_KEY, {
    method: 'post', contentType: 'application/json', payload: JSON.stringify({ idToken: idToken }), muteHttpExceptions: true
  });
  if (r.getResponseCode() !== 200) return null;
  const u = (JSON.parse(r.getContentText()).users || [])[0];
  return u && u.localId ? u : null;
}

/** Reads the caller's own users/{uid} record with their own login; leaders have role "admin". */
function isLeader_(uid, idToken) {
  const url = 'https://firestore.googleapis.com/v1/projects/' + PROJECT_ID + '/databases/(default)/documents/users/' + encodeURIComponent(uid);
  const r = UrlFetchApp.fetch(url, { headers: { Authorization: 'Bearer ' + idToken }, muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) return false;
  const f = JSON.parse(r.getContentText()).fields || {};
  return !!(f.role && f.role.stringValue === 'admin');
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
