import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {exactFields, fail} from './common.mjs';

const priceRub = 199, days = 30, day = 86_400_000;
const amount = priceRub.toFixed(2);
const description = 'Подписка «вейп» в soundwave — оформление на 30 дней';
// Receipt is URL encoded once for signing, then encoded as a query parameter.
const receipt = encodeURIComponent(JSON.stringify({items: [{
  name: 'Подписка «вейп» в soundwave — значок и темы на 30 дней',
  quantity: 1, sum: priceRub, payment_method: 'full_payment', payment_object: 'service', tax: 'none',
}]}));
const digest = value => createHash('sha256').update(value, 'utf8').digest();

// Static returns are deliberately independent of the browser's query string,
// the invoice ledger and the account session. Only ResultURL can grant access.
const returnCss = `
*{box-sizing:border-box}
body{margin:0;min-height:100vh;min-height:100svh;display:grid;place-items:center;padding:24px;background:#09090b;color:#f6f6f8;font:16px/1.55 system-ui,sans-serif}
main{width:min(100%,460px);border-radius:25px;padding:clamp(24px,6vw,42px);background:#141417;border:1px solid #27272c}
header{display:flex;align-items:center;gap:10px;font-weight:740;font-size:20px;letter-spacing:-.05em}
svg{width:29px;height:29px;color:#b49bff}
h1{font-size:clamp(25px,5vw,31px);line-height:1.13;letter-spacing:-.04em;margin:36px 0 14px}
p{color:#bebdc7;margin:0}
strong{color:#f6f6f8;font-weight:620}
footer{border-top:1px solid #303036;margin-top:24px;padding-top:18px;color:#a4a3ad;font-size:14px}
aside{margin-top:22px;background:#292337;color:#dfd4ff;border-radius:12px;padding:11px 14px;font-size:14px}`;
const returnPolicy = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; style-src 'sha256-"
  + digest(returnCss).toString('base64') + "'";

export function checkoutReturn(res, success, test) {
  const title = success ? 'Вернись в soundwave' : 'Платёж не завершён';
  const message = success
    ? 'После подтверждения от Robokassa подписка обновится автоматически. Если деньги уже списаны, повторно платить не нужно.'
    : 'Если ты отменил оплату, можешь закрыть эту страницу. Перед повторной попыткой проверь статус подписки в приложении.';
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Security-Policy', returnPolicy);
  res.end(`<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
<title>${title} · soundwave</title><style>${returnCss}</style></head>
<body><main><header><svg viewBox="0 0 32 32" aria-hidden="true">
<path d="M3 14v4m6-10v16m7-21v26m7-19v12m6-8v4" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"/></svg>soundwave</header>
<h1>${title}</h1><p>${test ? 'Проверь результат в приложении или в тестовом журнале магазина.' : message}</p>
${test ? '<aside>Тестовая оплата · деньги не списываются</aside>' : ''}
<footer><strong>«вейп»</strong> · ${priceRub} ₽ за ${days} дней · без автопродления</footer></main></body></html>`);
}

export function configuredShop(env) {
  if (env.SOUNDWAVE_ROBOKASSA_FILE === undefined) return null;
  // Never include file contents, a JSON parser excerpt or a password in an error.
  try {
    const shop = JSON.parse(readFileSync(env.SOUNDWAVE_ROBOKASSA_FILE, 'utf8'));
    const {mode, merchantLogin, password1, password2, testUserId} = shop;
    exactFields(shop, 'mode', 'merchantLogin', 'password1', 'password2', ...(mode === 'test' ? ['testUserId'] : []));
    if ((mode === 'live' || (mode === 'test' && typeof testUserId === 'string'
        && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(testUserId)))
        && typeof merchantLogin === 'string' && /^[a-zA-Z0-9_.-]{1,100}$/.test(merchantLogin)
        && password1 !== password2
        && [password1, password2].every(p => typeof p === 'string' && /^[!-~]{8,128}$/.test(p))) {
      return Object.freeze(shop);
    }
  } catch { /* fail closed */ }
  throw new Error('Invalid Robokassa configuration');
}

function paymentUrl(shop, order) {
  const {merchantLogin, password1, mode} = shop;
  const signature = digest([merchantLogin, amount, order.invoice, receipt, password1,
    'Shp_order=' + order.nonce].join(':')).toString('hex');
  const fields = new URLSearchParams({
    MerchantLogin: merchantLogin, OutSum: amount, InvId: String(order.invoice),
    Description: description, Receipt: receipt, Shp_order: order.nonce,
    Encoding: 'utf-8', Culture: 'ru', SignatureValue: signature,
  });
  if (mode === 'test') fields.set('IsTest', '1');
  return 'https://auth.robokassa.ru/Merchant/Index.aspx?' + fields.toString();
}

function verify(shop, fields) {
  const read = key => fields.getAll(key).length === 1 ? fields.get(key) : '';
  const amountText = read('OutSum'), invoice = read('InvId'), nonce = read('Shp_order');
  const signature = read('SignatureValue');
  if (!shop || !/^[1-9]\d{0,14}$/.test(invoice) || !/^[a-f0-9]{32}$/.test(nonce)
      || !/^[a-f0-9]{64}$/i.test(signature) || !/^\d{1,8}(?:\.0{1,6})?$/.test(amountText)
      || Number(amountText) !== priceRub
      || [...fields.keys()].some(k => /^shp_/i.test(k) && k !== 'Shp_order')
      || (fields.has('IsTest') && read('IsTest') !== (shop.mode === 'test' ? '1' : '0'))) {
    fail(400, 'invalid_payment');
  }
  // ResultURL uses password #2 and the unmodified decimal representation.
  const expected = digest([amountText, invoice, shop.password2, 'Shp_order=' + nonce].join(':'));
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) fail(400, 'invalid_payment');
  return {invoice: Number(invoice), nonce};
}

export function createSubscriptions(db, now, shop) {
  // An account-only server has no shop and never creates a ledger.
  if (!shop && !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='vape_orders'").get()) {
    return {
      plan: () => ({mode:'off', until:0, serverTime:now(), priceRub, days}),
      checkout: () => fail(503,'payments_off'),
      confirm: () => fail(400,'invalid_payment'),
    };
  }
  // Test grants cannot become paid grants. Deleting a profile must never transfer
  // a purchase to a new account with the same nickname or mailbox.
  db.exec([
    'CREATE TABLE IF NOT EXISTS vape_orders (',
    ' invoice INTEGER PRIMARY KEY, nonce TEXT NOT NULL UNIQUE,',
    ' owner TEXT REFERENCES users(id) ON DELETE SET NULL,',
    ' mode TEXT NOT NULL, merchant TEXT NOT NULL, amount INTEGER NOT NULL,',
    ' created INTEGER NOT NULL, paid INTEGER, valid_until INTEGER);',
    'CREATE INDEX IF NOT EXISTS vape_owner ON vape_orders(owner,mode,valid_until DESC);',
    'CREATE INDEX IF NOT EXISTS vape_pending ON vape_orders(owner,mode,created DESC) WHERE paid IS NULL;',
  ].join(' '));
  const latest = db.prepare('SELECT valid_until FROM vape_orders WHERE owner=? AND mode=? AND valid_until>? ORDER BY valid_until DESC LIMIT 1');
  const pending = db.prepare('SELECT invoice,nonce FROM vape_orders WHERE owner=? AND mode=? AND merchant=? AND amount=? AND paid IS NULL AND created>? ORDER BY created DESC LIMIT 1');
  const insert = db.prepare('INSERT INTO vape_orders(invoice,nonce,owner,mode,merchant,amount,created) VALUES(?,?,?,?,?,?,?)');
  const find = db.prepare('SELECT owner,paid FROM vape_orders WHERE invoice=? AND nonce=? AND mode=? AND merchant=? AND amount=?');
  const record = db.prepare('UPDATE vape_orders SET paid=?,valid_until=? WHERE invoice=? AND paid IS NULL');

  function plan(id) {
    const time = now();
    const paid = latest.get(id, 'live', time)?.valid_until || 0;
    const testing = !paid && shop?.mode === 'test' && id === shop.testUserId;
    const mode = testing ? 'test' : shop?.mode === 'live' ? 'live' : 'off';
    const until = testing ? latest.get(id, 'test', time)?.valid_until || 0 : paid;
    return {mode, until, serverTime:time, priceRub, days};
  }

  function checkout(id, input) {
    exactFields(input, 'mode', 'until', 'priceRub', 'days');
    const offer = plan(id);
    if (offer.mode === 'off') fail(503, 'payments_off');
    // A stale window may neither open a live order after test mode nor start
    // a second purchase when a previously pending payment just arrived.
    if (Object.keys(input).some(k => input[k] !== offer[k])) fail(409, 'offer_changed');
    const {mode, merchantLogin} = shop;
    const time = now();
    let order = pending.get(id, mode, merchantLogin, priceRub, time - 30 * 60_000);
    if (!order) {
      order = {invoice:randomBytes(6).readUIntBE(0, 6) + 1, nonce:randomBytes(16).toString('hex')};
      insert.run(order.invoice, order.nonce, id, mode, merchantLogin, priceRub, time);
    }
    return {checkout:paymentUrl(shop, order)};
  }

  function confirm(fields) {
    const {invoice, nonce} = verify(shop, fields);
    db.exec('BEGIN IMMEDIATE');
    try {
      const order = find.get(invoice, nonce, shop.mode, shop.merchantLogin, priceRub);
      if (!order || (shop.mode === 'test' && order.owner && order.owner !== shop.testUserId)) fail(400, 'invalid_payment');
      let until = 0;
      if (order.paid === null) {
        const time = now();
        const prior = order.owner && latest.get(order.owner, shop.mode, time)?.valid_until;
        until = Math.max(prior || 0, time) + days * day;
        record.run(time, until, invoice);
      }
      db.exec('COMMIT');
      return {invoice, owner:order.owner, until};
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return {plan, checkout, confirm};
}
