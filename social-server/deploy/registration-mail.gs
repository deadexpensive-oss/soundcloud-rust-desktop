// soundwave. Only fixed registration and password recovery messages may be sent.
function doPost(event) {
  function reply(status) {
    return ContentService.createTextOutput(JSON.stringify({status: status}))
      .setMimeType(ContentService.MimeType.JSON);
  }
  try {
    const body = event && event.postData;
    if (!body || body.length > 1500 || !/^application\/json\b/i.test(body.type)) return reply('denied');
    const data = JSON.parse(body.contents);
    if (!data || typeof data.key !== 'string' || !/^[\w-]{43}$/.test(data.key)) return reply('denied');
    const fingerprint = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, data.key)
      .map(function (v) { return ('0' + (v & 255).toString(16)).slice(-2); }).join('');
    if (fingerprint !== 'REPLACE_WITH_SERVER_VERIFIER') return reply('denied');
    const recovery = data.purpose === 'recovery';
    if (data.purpose !== undefined && data.purpose !== 'register' && !recovery) return reply('denied');
    if (data.probe === true) return reply(MailApp.getRemainingDailyQuota() > 0 ? (recovery ? 'ready-recovery' : 'ready') : 'limited');
    if (typeof data.to !== 'string' || data.to.length > 254 ||
        !/^[a-z0-9_+.'-]+@[a-z0-9.-]+\.[a-z0-9-]+$/.test(data.to) ||
        typeof data.code !== 'string' || !/^\d{6}$/.test(data.code) ||
        typeof data.challenge !== 'string' || !/^[\w-]{32}$/.test(data.challenge) ||
        !Number.isSafeInteger(data.time) || Math.abs(Date.now() - data.time) > 120000) return reply('denied');
    const lock = LockService.getScriptLock();
    if (!lock.tryLock(2500)) return reply('busy');
    try {
      const cache = CacheService.getScriptCache();
      if (cache.get(data.challenge)) return reply('duplicate');
      if (MailApp.getRemainingDailyQuota() < 1) return reply('limited');
      cache.put(data.challenge, '1', 600);
    } finally { lock.releaseLock(); }
    const heading = recovery ? 'Восстановление пароля' : 'Код регистрации';
    const intro = recovery ? 'Код для смены пароля soundwave' : 'Код регистрации в soundwave';
    const note = 'Код действует 10 минут. Введи его только в приложении soundwave. Никому его не сообщай.';
    const help = recovery
      ? 'Если ты не просил сменить пароль, проигнорируй это письмо. Твой пароль останется прежним.'
      : 'Если ты не начинал регистрацию, просто проигнорируй это письмо.';
    MailApp.sendEmail({
      to: data.to, name: 'soundwave', subject: intro,
      body: intro + '\n\n' + data.code + '\n\n' + note + '\n\n' + help,
      htmlBody: '<div style="max-width:440px;margin:auto;padding:28px;background:#101012;color:#f6f6f8;border-radius:20px;font:15px/1.5 Arial,sans-serif">' +
        '<strong style="font-size:23px;color:#b5a9ff">soundwave</strong><h2 style="font-size:20px">' + heading + '</h2>' +
        '<div style="background:#24232d;padding:15px;border-radius:12px;font:bold 34px monospace;letter-spacing:7px;text-align:center">' +
        data.code + '</div><p>' + note + '</p><p style="font-size:13px;color:#b8b8c0">' + help + '</p></div>'
    });
    return reply('sent');
  } catch (ignore) { return reply('failed'); }
}
