// Phase 5: reading bank statement CSV files.
// Pure functions only (no Firebase), so they can be tested. Nothing here keeps sort codes or account numbers:
// only the date, a cleaned shop name and the amount become entries.
import { shopKey, categoryById, monthOf, isDebt, billKey, spendGroups, visibleSubs } from './data.js';

// ---------- CSV ----------
export function parseCSV(text) {
  const src = String(text || '').replace(/^﻿/, '');
  const first = src.split(/\r?\n/).find((l) => l.trim()) || '';
  const count = (ch) => first.split(ch).length - 1;
  const delim = count('\t') > count(',') && count('\t') > count(';') ? '\t' : count(';') > count(',') ? ';' : ',';
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === delim) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.map((r) => r.map((x) => x.trim())).filter((r) => r.some((x) => x !== ''));
}

// ---------- dates and amounts ----------
const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const p2 = (n) => String(n).padStart(2, '0');
const fullYear = (y) => (y < 100 ? 2000 + y : y);
function validISO(y, m, d) {
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31 && y >= 1990 && y <= 2100)) return null;
  const dt = new Date(y, m - 1, d);
  return dt.getMonth() === m - 1 ? `${y}-${p2(m)}-${p2(d)}` : null;
}

// UK order (day first) unless told 'mdy'. Accepts 02/11/2026, 2/11/26, 2026-11-02, 02 Nov 2026, 2-Nov-26, with a time after.
export function parseDate(s, order = 'dmy') {
  const t = String(s || '').trim().replace(/[T ]\d{1,2}:\d{2}(:\d{2})?(\.\d+)?Z?$/, '').trim();
  let m = t.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (m) return validISO(+m[1], +m[2], +m[3]);
  m = t.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (m) return order === 'mdy' ? validISO(fullYear(+m[3]), +m[1], +m[2]) : validISO(fullYear(+m[3]), +m[2], +m[1]);
  m = t.match(/^(\d{1,2})[-\s/]([A-Za-z]{3,9})[-\s/,]*(\d{2,4})$/);
  const mon = m && (MON[m[2].toLowerCase()] || MON[m[2].toLowerCase().slice(0, 3)]);
  return mon ? validISO(fullYear(+m[3]), mon, +m[1]) : null;
}

// Guess day-first or month-first from the values themselves (a first part over 12 means day-first).
export function dateOrder(values) {
  let dmy = 0;
  let mdy = 0;
  for (const v of values) {
    const m = String(v || '').trim().match(/^(\d{1,2})[-/.](\d{1,2})[-/.]\d{2,4}/);
    if (!m) continue;
    if (+m[1] > 12) dmy++;
    if (+m[2] > 12) mdy++;
  }
  return mdy > dmy ? 'mdy' : 'dmy';
}

// Signed pence: "£1,234.56", "-12.30", "(12.30)", "12.30 DR", "12.30CR", "−5". Empty → null.
export function parseAmount(s) {
  let t = String(s ?? '').trim();
  if (!t) return null;
  let sign = 1;
  if (/\bDR\b|DR$/i.test(t)) { sign = -1; t = t.replace(/DR/i, ''); }
  t = t.replace(/CR/i, '');
  if (/^\(.*\)$/.test(t)) { sign = -sign; t = t.slice(1, -1); }
  t = t.replace(/[£$€\s,]|GBP/gi, '').replace(/[−–]/g, '-');
  if (t.endsWith('-')) { sign = -sign; t = t.slice(0, -1); }
  if (t.startsWith('+')) t = t.slice(1);
  if (!/^-?\d*\.?\d+$/.test(t)) return null;
  return sign * Math.round(parseFloat(t) * 100);
}

// ---------- columns ----------
const norm = (h) => String(h || '').toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
const NEVER = /balance|sort code|account number|account no|card number|iban|bic|local amount|local currency|exchange|fee|time|category|emoji|address|receipt|currency|status|state|type|tags|notes/;
const DATE_RANK = ['completed date', 'transaction date', 'date', 'posting date', 'value date', 'started date'];
const DESC_RANK = ['name', 'counter party', 'merchant', 'payee', 'description', 'transaction description', 'details', 'narrative', 'memo', 'reference', 'transaction details'];
const OUT_RE = /^(paid out|money out|debit|debit amount|debits|withdrawals?|out|spent|amount out)$/;
const IN_RE = /^(paid in|money in|credit|credit amount|credits|deposits?|in|received|amount in)$/;
const AMT_RE = /^(amount|amount gbp|value|transaction amount|amount in gbp|money|billing amount)$/;
const EXTRA_RE = /^(note|notes|memo|details|reference|subcategory|transaction type|type)$/;

const share = (rows, col, fn) => {
  const vals = rows.map((r) => r[col]).filter((v) => v !== undefined && v !== '');
  return vals.length ? vals.filter(fn).length / vals.length : 0;
};

// Find the header row (banks like Nationwide put a few lines of account details first).
export function findHeader(rows) {
  for (let i = 0; i < Math.min(rows.length, 15); i++) {
    const h = rows[i].map(norm);
    const hasDate = h.some((x) => x.includes('date'));
    const hasMoney = h.some((x) => AMT_RE.test(x) || OUT_RE.test(x) || IN_RE.test(x) || x.startsWith('amount'));
    if (hasDate && hasMoney) return i;
  }
  return -1;
}

// Work out which column is which. Returns { headerIndex, header, date, desc, amount, out, in, order }.
export function detectColumns(rows) {
  const hi = findHeader(rows);
  const body = rows.slice(hi + 1, hi + 41);
  const width = Math.max(...rows.slice(Math.max(0, hi), hi + 41).map((r) => r.length), 0);
  const header = hi >= 0 ? rows[hi] : Array.from({ length: width }, (_, i) => `Column ${i + 1}`);
  const h = header.map(norm);
  const map = { headerIndex: hi, header, date: -1, desc: -1, amount: -1, out: -1, in: -1, extra: -1 };
  if (hi >= 0) {
    for (const want of DATE_RANK) { const i = h.indexOf(want); if (i >= 0) { map.date = i; break; } }
    if (map.date < 0) map.date = h.findIndex((x) => x.includes('date'));
    for (const want of DESC_RANK) {
      const i = h.indexOf(want);
      if (i >= 0 && share(body, i, (v) => /[a-z]/i.test(v)) > 0.5) { map.desc = i; break; }
    }
    // A second text column (e.g. Aqua's "Note" with the town and country) helps guess the category; it isn't saved.
    map.extra = h.findIndex((x, i) => i !== map.desc && EXTRA_RE.test(x));
    map.out = h.findIndex((x) => OUT_RE.test(x));
    map.in = h.findIndex((x) => IN_RE.test(x));
    map.amount = h.findIndex((x) => AMT_RE.test(x));
    if (map.amount < 0) map.amount = h.findIndex((x) => x.startsWith('amount') && !NEVER.test(x));
    if (map.out >= 0 && map.in >= 0) map.amount = -1;
  }
  // No header (HSBC and some others): guess from the values.
  if (map.date < 0) map.date = [...Array(width).keys()].find((i) => share(body, i, (v) => !!parseDate(v)) > 0.8) ?? -1;
  if (map.desc < 0) {
    let best = -1;
    let bestLen = 0;
    for (let i = 0; i < width; i++) {
      if (i === map.date || (hi >= 0 && NEVER.test(h[i]))) continue;
      if (share(body, i, (v) => /[a-z]{2}/i.test(v)) < 0.6) continue;
      const len = body.reduce((n, r) => n + String(r[i] || '').length, 0);
      if (len > bestLen) { best = i; bestLen = len; }
    }
    map.desc = best;
  }
  if (map.amount < 0 && (map.out < 0 || map.in < 0)) {
    const money = [...Array(width).keys()].filter((i) => i !== map.date && i !== map.desc && (hi < 0 || !NEVER.test(h[i])) && share(body, i, (v) => parseAmount(v) !== null) > 0.8);
    map.amount = money.length ? money[0] : -1;
  }
  map.order = map.date >= 0 ? dateOrder(body.map((r) => r[map.date])) : 'dmy';
  return map;
}

// Rows → [{ line, date, desc, flow }] where flow is pence into the account (+) or out of it (−).
// spendSign: 'minus' when money out shows as negative (most banks), 'plus' when spending shows as positive (most card statements).
export function readRows(rows, map, spendSign = 'minus') {
  const out = [];
  const problems = [];
  rows.slice(map.headerIndex + 1).forEach((r, i) => {
    const line = map.headerIndex + 2 + i;
    const date = parseDate(r[map.date], map.order);
    const desc = map.desc >= 0 ? String(r[map.desc] || '').trim() : '';
    const extra = map.extra >= 0 ? String(r[map.extra] || '').trim() : '';
    let flow = null;
    if (map.amount >= 0) {
      const v = parseAmount(r[map.amount]);
      if (v !== null) flow = spendSign === 'plus' ? -v : v;
    } else if (map.out >= 0 || map.in >= 0) {
      const o = map.out >= 0 ? parseAmount(r[map.out]) : null;
      const n = map.in >= 0 ? parseAmount(r[map.in]) : null;
      if (o !== null || n !== null) flow = Math.abs(n || 0) - Math.abs(o || 0);
    }
    if (!date || flow === null) { if (r.some((x) => x)) problems.push(line); return; }
    if (flow === 0) return;
    out.push({ line, date, desc, extra, flow });
  });
  return { rows: out, problems };
}

// Card statements usually show spending as positive. Guess from the rows: payments to the card read like
// "payment received / thank you"; if those are negative, spending is positive.
export function guessSpendSign(rows, map, account) {
  if (!account || !isDebt(account) || map.amount < 0) return 'minus';
  const body = rows.slice(map.headerIndex + 1);
  let payNeg = 0;
  let payPos = 0;
  let pos = 0;
  let total = 0;
  for (const r of body) {
    const v = parseAmount(r[map.amount]);
    if (v === null) continue;
    total++;
    if (v > 0) pos++;
    if (/payment|thank you|direct debit|received/i.test(r[map.desc] || '')) { if (v < 0) payNeg++; else payPos++; }
  }
  if (payNeg || payPos) return payNeg >= payPos ? 'plus' : 'minus';
  return total && pos / total > 0.7 ? 'plus' : 'minus';
}

// ---------- shop names ----------
const SMALL = new Set(['and', 'of', 'the', 'to', 'at', 'on', 'in', 'for']);
const KEEP_UPPER = new Set(['bp', 'ee', 'bt', 'o2', 'tfl', 'kfc', 'dvla', 'hmrc', 'tv', 'uk', 'nhs', 'ikea', 'asda', 'ovo', 'sse', 'edf', 'ncp', 'lv', 'mot', 'atm']);
// Turn "CARD PAYMENT TO TESCO STORES 3245 ON 02 NOV" into "Tesco Stores". Long digit runs (card, account and
// reference numbers) and sort codes are removed so they never reach the database.
export function cleanShop(desc) {
  let t = String(desc || '');
  t = t.replace(/\b\d{2}-\d{2}-\d{2}\b/g, ' ') // sort codes
    .replace(/\d[\d\s-]{5,}\d/g, ' ') // long numbers (6+ digits, with spaces or dashes)
    .replace(/\*+\d+/g, ' ')
    .replace(/\*\s*(?=[a-z0-9]*\d)[a-z0-9]{4,}/gi, ' ')
    .replace(/^(card payment to|card payment|card purchase|contactless payment|contactless|purchase|pos|visa|debit card purchase|dd|d\/d|direct debit( to)?|s\/o|standing order( to)?|bgc|bill payment( to)?|faster payment( to)?|fpo|fpi|cd \d+)(?=[\s:-]|$)[\s:-]*/i, ' ')
    .replace(/\b(on|via)\s+\d{1,2}[\s/-]?[a-z]{3}\b.*$/i, ' ')
    .replace(/\b\d{1,2}\s?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b(\s?\d{2,4})?/ig, ' ')
    .replace(/\b(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{7,}\b/gi, ' ') // reference codes like 9IA3VVAWXC or 04AFLM6567
    .replace(/\b(gbr|gb|ltd|limited|plc)\b\.?/ig, ' ')
    .replace(/\b\d{3,}\b/g, ' ')
    .replace(/[*#|_]+/g, ' ')
    .replace(/[/-](?=\s|$)/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .replace(/(?<=\S)\s+(dd|ddr|ft|bgc|obp|bp|vis|cr|dr|fir|first|bbp|bcc|clp|so|tfr)$/i, '') // bank's payment-type code
    .replace(/(?<=\S)\s+(dd|ddr|ft|bgc|obp|bp|vis|cr|dr|fir|first|bbp|bcc|clp|so|tfr)$/i, '')
    .replace(/^[-,.\s]+|[-,.\s]+$/g, '');
  if (!t) return '';
  const lettersUpper = t === t.toUpperCase();
  if (!lettersUpper) return t.slice(0, 40);
  return t.toLowerCase().split(' ').map((w, i) => {
    if (KEEP_UPPER.has(w.replace(/[^a-z0-9]/g, '')) || w.includes('&')) return w.toUpperCase();
    if (i > 0 && SMALL.has(w)) return w;
    return w.charAt(0).toUpperCase() + w.slice(1);
  }).join(' ').slice(0, 40);
}

// One name "matches" another when one starts the other at a word boundary ("tesco" ~ "tesco stores").
export function nameMatches(a, b) {
  const x = shopKey(a);
  const y = shopKey(b);
  if (!x || !y || Math.min(x.length, y.length) < 3) return false;
  return x === y || x.startsWith(`${y} `) || y.startsWith(`${x} `) || x.replace(/ /g, '') === y.replace(/ /g, '');
}

// ---------- category hints ----------
// Common UK shops and billers → default category ids. Short names only match as whole words.
// Order matters: the first match wins, so specific names come before general words.
export const CATEGORY_HINTS = [
  // fees and money matters
  [/\b(non-sterling|foreign exchange|conversion charge|fx fee|transaction fee|foreign (?:usage|transaction))\b/i, 'travel.fees'],
  [/\b(notemachine|cash withdrawal|cashpoint|cash machine|atm|link atm)\b|\bcash bnkm\b/i, 'other.cash'],
  [/\b(remitly|western union|moneygram|worldremit|xoom|ria money|taptap ?send|lebara money)\b/i, 'giving.family'],
  [/\b(interest|overdraft fee|late fee|charge for|annual fee)\b/i, 'bills.interest'],
  [/\b(klarna|clearpay|paypal credit|v12|retail finance|laybuy|zilch)\b(?!.*\bbooking)/i, 'bills.finance'],
  // car
  [/\b(rent[- ]?a[- ]?car|enterprise rent|europcar|hertz|sixt|avis budget|zipcar)\b/i, 'car.hire'],
  [/\b(dvla|dvsa|vehicle tax|driving licen[cs]e)\b/i, 'car.tax'],
  [/\b(auto ?trader|hpi check|car ?check|carwow|cinch|westdrayton|mazda|motors|car sales|cazoo)\b/i, 'car.buying'],
  [/\b(goskippy|skippy|admiral|hastings direct|churchill|by miles|marmalade|veygo|\brac\b|\baa\b breakdown|green flag)\b/i, 'car.insurance'],
  [/\b(ringgo|paybyphone|ncp|parking|justpark|apcoa|saba|citipark|car ?park|carpark|anpr|q-?park|euro car parks|indigo park)\b/i, 'car.parking'],
  [/\b(dart charge|dartford crossing|pay-dartfor|tfl congestion|congestion charge|ulez|m6 toll|toll|tunnel)\b/i, 'car.roadcharges'],
  [/\b(shell|bp|esso|texaco|jet|gulf|murco|petrol|fuel|applegreen|rontec|mfg|motor fuel|harvest energy|certas)\b/i, 'car.fuel'],
  [/\b(kwik ?fit|halfords|mot|garage|tyres?|wheels?|autocentres?|auto centre|body ?repai\w*|car breake\w*|breakers|clutch|exhaust|car wash|valet|repairs?)\b/i, 'car.servicing'],
  // travel
  [/\b(ryanair|easyjet|british airways|jet2|wizz|emirates|qatar airways|air ?india|air-india|airasia|virgin atlantic|etihad|lufthansa|klm|turkish airlines|indigo)\b/i, 'travel.flights'],
  [/\b(booking\.com|airbnb|premier inn|travelodge|hotels?\.com|expedia|hilton|marriott|ibis|holiday inn|agoda|hostel)\b/i, 'travel.hotels'],
  [/\b(trip\.com|getyourguide|klook|airalo|travelzoo|viator|duty free|wdf|world duty free|heathrow|gatwick|stansted|lhr|lgw|evisa|e-visa|visa ?fee|globaltix|lastminute|tui|jet2holidays|loveholidays)\b/i, 'travel.holiday'],
  [/\b(uber ?one|one membership)\b/i, 'bills.subs'],
  [/\b(uber\W*eats|deliveroo|just eat|dominos|domino's|papa john'?s|zomato|swiggy|takeaway)\b/i, 'food.takeaway'],
  [/\b(trainline|southeastern|southern rail|national rail|thameslink|stagecoach|arriva|uber|bolt|addison lee|megabus|national express|taxi|cabs?|tfl|grab|lime|railway station|first bus|go-ahead)\b/i, 'travel.transport'],
  // bills
  [/\b(netflix|spotify|disney|amazon prime|prime video|apple\.com|apple music|icloud|youtube|google storage|google one|now tv|audible|chatgpt|openai|claude|anthropic|microsoft|office 365|p\.?skool|skool|imagen|midjourney|canva|adobe|dropbox|patreon|blue ?light ?card|mandy\.com|backstage|subscri\w*)\b/i, 'bills.subs'],
  [/\b(octopus|british gas|edf|e\.?on|ovo|sse|scottish power|so energy|utility warehouse)\b/i, 'bills.energy'],
  [/\b(southern water|south east water|thames water|affinity water|water)\b/i, 'bills.water'],
  [/\b(council|borough|county council|council tax)\b/i, 'bills.council'],
  [/\b(bt|sky|virgin media|talktalk|plusnet|hyperoptic|community fibre|vodafone broadband|broadband|trooli|fibre)\b/i, 'bills.broadband'],
  [/\b(ee|vodafone|o2|three|giffgaff|lebara|lyca|lycamobile|voxi|id mobile|smarty|tesco mobile)\b/i, 'bills.phones'],
  [/\b(applecare|aviva|direct line|lv|axa|acorn|insurance|ins)\b/i, 'bills.insurance'],
  [/\b(rent|landlord|letting|lettings)\b/i, 'bills.rent'],
  // giving and fun
  [/\b(hospices?|barnardo'?s|british heart|heart foundation|oxfam|age uk|children'?s trust|demelza|charity|st francis|pilgrims|cancer research|red cross|mind charity|sue ryder|cats protection|rspca|raffle|donation|justgiving|making a difference)\b/i, 'giving.charity'],
  [/\b(kairali|malayal\w*|church|temple|mosque|gurdwara|parish)\b/i, 'giving.community'],
  [/\b(odeon|showcase|cineworld|vue|cinema|everyman|picturehouse|theatre|imax)\b/i, 'fun.cinema'],
  [/\b(tickets?|festival|shambala|ticketmaster|eventbrite|see tickets|concert|gig|stadium)\b/i, 'fun.events'],
  [/\b(upz and downz|trampoline|chairoplanes|wonderla|zoo|museum|bowling|go ape|theme park|soft play|escape room|mini golf|crazy golf|legoland|thorpe park|chessington|aquarium)\b/i, 'fun.daysout'],
  // work
  [/\b(companies ?house|ionos|godaddy|squarespace|wix|namecheap|gulmora|investment|hmrc|accountant|vistaprint)\b/i, 'work.business'],
  // food
  [/\b(costa|starbucks|pret|caffe nero|mcdonald'?s|kfc|nando'?s|greggs|wagamama|pizza express|subway|burger king|five guys|toby carvery|harvester|restaurant|restau\w*|cafe|caffe|coffee|kitchen|wetherspoon|bar|pub|brewed|brewery|grill|diner|curry|tandoori|biryani|pizza|bakery|patisserie|brioche|juice|sweets?|moto|roadchef|welcome break|dessert|dines|navaruchi|vanchi|roti|peri ?peri|munchies|taj|kathmandu|mallus|saltwater|ice cream|boost)\b/i, 'food.eatingout'],
  [/\b(tesco|sainsbury'?s?|asda|morrisons|morr|aldi|lidl|waitrose|co-?op|co-?operative|iceland|ocado|m&s food|m&s simply food|simply food|marks ?& ?spencer|farmfoods|spar|budgens|costcutter|one stop|costco|longdan|maymana|asian and african|daily mart|mini ?mart|mart|grocery|groceries|foods|super\.?mkt|supermarket|heath stores|village market|dairy dairy|7 ?eleven|circle k|food store|lidl gb|whole foods|booker)\b/i, 'food.groceries'],
  // shopping
  [/\b(currys|apple store|insta ?360|gopro|camera|cex|argos tech|samsung)\b/i, 'shopping.tech'],
  [/\b(amazon|amzn\w*|ebay|aliexpress|temu|etsy|wish\.com|zamarut|onbuy)\b/i, 'shopping.online'],
  [/\b(shein|vinted|tk ?maxx|tkmaxx|frasers|sports ?direct|cut label|worn again|primark|next|h&m|zara|matalan|uniqlo|new look|river island|jd sports|clothing|asos|boohoo|deichmann|footlocker|schuh|clarks)\b/i, 'shopping.clothes'],
  [/\b(argos|ikea|b ?& ?q|wilko|the range|dunelm|home bargains|b ?& ?m|poundland|poundstretcher|bargain|currys|screwfix|homebase|hoover|chair|furniture|toolstation|robert dyas|hobbycraft)\b/i, 'shopping.household'],
  [/\b(moonpig|card factory|interflora|clintons|jewel\w*|jewellers?|pandora|gift)\b/i, 'shopping.gifts'],
  [/\b(savers)\b/i, 'shopping.personal'],
  [/\b(royal ?mail|post office|fee2pay\w*|parcel ?force|evri|dpd|whsmith|wh smith|newsagents?|relay)\b/i, 'other.general'],
];

// Card spending abroad: the line ends with the country, e.g. "7ELEVEN_1176      HO CHI MINH   VN" or Aqua's
// note "Angamally     IND". Only countries listed here count (the UK and countries that online services bill
// from, like the US, Ireland, Canada, Germany and the Netherlands, don't), so "PUREGYM LTD" isn't a country.
const ABROAD = new Set(('IN IND VN VNM MY MYS QA QAT TH THA LK LKA AE ARE SG SGP ID IDN NP NPL BD BGD PK PAK PH PHL KH KHM LA LAO ' +
  'JP JPN KR KOR CN CHN HK HKG TW TWN AU AUS NZ NZL MV MDV OM OMN SA SAU BH BHR KW KWT EG EGY MA MAR TR TUR GR GRC CY CYP ' +
  'FR FRA ES ESP IT ITA PT PRT CH CHE AT AUT BE BEL DK DNK SE SWE NO NOR FI FIN PL POL CZ CZE HU HUN HR HRV MT MLT IS ISL ' +
  'MX MEX BR BRA ZA ZAF KE KEN TZ TZA MU MUS LV LVA LT LTU EE EST RO ROU BG BGR').split(' '));
export function countryOf(text) {
  const m = String(text || '').match(/\s([A-Z]{2,3}|\d{3})\s*$/);
  return m && (ABROAD.has(m[1]) || /^\d{3}$/.test(m[1])) ? m[1] : null;
}
export const isAbroad = (...texts) => texts.some((t) => !!countryOf(t));

// Health, beauty and fitness go into whichever of your own categories fits, found by its name
// (e.g. a "Pharmacy" or "Hair and beauty" subcategory you made). `words` runs from most to least specific.
const FAMILIES = [
  { shops: /\b(dental|dentists?|orthodont\w*|opticians?|specsavers|vision express|optical|eye care)\b/i,
    words: [/\b(dent\w*|optic\w*|eyes?)\b/i, /\b(health\w*|medic\w*)\b/i] },
  { shops: /\b(pharmacy|pharmacies|chemists?|prescriptions?|boots|superdrug|lloyds ?pharmacy|well pharmacy|day lewis|rowlands|holland (?:&|and) barrett|voy)\b/i,
    words: [/\b(pharm\w*|medic\w*|chemists?)\b/i, /\b(health\w*)\b/i, /\b(toiletr\w*|personal care)\b/i], fallback: 'shopping.personal' },
  { shops: /\b(salons?|hair\w*|barbers?|nails?|beauty|spa|lush|sephora|the body shop|space nk|lookfantastic|cult beauty|cosmetics?|lash\w*|brows?|savers health)\b/i,
    words: [/\b(beauty|hair\w*|salons?|cosmetic\w*|make ?up|nails?)\b/i, /\b(skin\w*|grooming|toiletr\w*|personal care)\b/i], fallback: 'shopping.personal' },
  { shops: /\b(pure ?gym|the gym|gym ?group|david lloyd|nuffield|anytime fitness|everyone active|virgin active|better leisure|fusion lifestyle|ymca|fitness|gym|leisure cent(?:re|er)|yoga|pilates|swimming)\b/i,
    words: [/\b(gym|fitness|exercise|yoga)\b/i, /\b(sports?|wellbeing|health\w*)\b/i] },
];
const isDefaultId = (id) => /^[a-z]+\.[a-z]+$/.test(id);
const STOP = new Set(['and', 'the', 'for', 'other', 'general', 'stuff', 'things', 'shop', 'shops', 'shopping', 'bills', 'misc']);
const visibleId = (id) => { const c = categoryById(id); return c && !c.hidden ? id : null; };

// Your visible subcategories, the ones you made first.
function ownSubs() {
  const all = spendGroups().flatMap((g) => visibleSubs(g).map((s) => ({ ...s, groupName: g.name })));
  return [...all.filter((s) => !isDefaultId(s.id)), ...all.filter((s) => isDefaultId(s.id))];
}

// Best guess at a category from the shop name and any other text on the line (town, country, payment type).
// `more` is extra text that helps but isn't the shop itself, e.g. Aqua's note column.
export function hintCategory(name, more = '') {
  const strip = (t) => String(t || '').replace(/\s+(dd|ddr|ft|bgc|obp|bp|vis|cr|dr|fir|first|bbp|bcc|clp|so|tfr)\s*$/i, '');
  const text = `${strip(name)} ${String(more || '')}`.replace(/[_*]/g, ' ').replace(/\s+/g, ' ');
  if (/\b(non-sterling|foreign exchange|conversion charge|fx fee)\b/i.test(text)) return visibleId('travel.fees');
  // Card spending in another country (shown at the end of the line) is holiday spending.
  if (isAbroad(name, more) && !/\b(remitly|western union|moneygram|worldremit|wise)\b/i.test(text)) { const h = visibleId('travel.holiday'); if (h) return h; }
  const subs = ownSubs();
  for (const f of FAMILIES) {
    if (!f.shops.test(text)) continue;
    for (const w of f.words) { const s = subs.find((x) => w.test(x.name)); if (s) return s.id; }
    for (const w of f.words) { const s = subs.find((x) => w.test(x.groupName)); if (s) return s.id; }
    return f.fallback ? visibleId(f.fallback) : null;
  }
  // A word from the name of a subcategory you made (e.g. "Church", "Nursery") appearing in the shop name.
  for (const s of subs.filter((x) => !isDefaultId(x.id))) {
    const words = String(s.name).toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 4 && !STOP.has(w));
    if (words.some((w) => new RegExp(`\\b${w}s?\\b`, 'i').test(text))) return s.id;
  }
  for (const [re, id] of CATEGORY_HINTS) if (re.test(text)) return visibleId(id) || null;
  return null;
}

const TRANSFER_RE = /\b(transfer|tfr|trf|internal|between accounts|to pot|from pot|savings|save the change|round ?up|isa|moneybox|loan capital|loan drawdown|drawdown)\b/i;
const CARD_PAYMENT_RE = /\b(payment received|thank you|payment - thank|direct debit payment|dd payment|payment thank)\b/i;

const PAY_WORDS = /\b(card|credit|mastercard|visa|payment|repay\w*|loan|transfer|tfr|bbp|dd|ddr|ft|obp|bp|savings|isa)\b/;
// One of your accounts named in the line: every word of its nickname appears ("Sree Barclays", "Moneybox").
function namedAccount(desc, accounts) {
  const text = ` ${String(desc || '').toLowerCase().replace(/\bm\s*\+\s*s\b/g, 'm&s').replace(/[^a-z0-9&]+/g, ' ')} `;
  const hits = accounts.filter((a) => {
    const words = String(a.name || '').toLowerCase().replace(/[^a-z0-9&]+/g, ' ').split(' ').filter((w) => w.length >= 2);
    if (!words.length || !words.every((w) => text.includes(` ${w} `))) return false;
    // A one-word nickname ("M&S", "Moneybox") also needs a payment word, so "M&S Simply Food" stays a shop.
    return words.length > 1 || PAY_WORDS.test(text);
  });
  return hits.length === 1 ? hits[0] : null;
}


// ---------- building the import ----------
// Each row becomes an item with a suggested type and category and a status:
//   ready      — complete, ticked to import
//   needs      — a spend that still needs a category
//   duplicate  — looks like an entry already in Kudukka (not ticked)
//   transfer   — looks like money between your own accounts (not ticked; choose the other account to add it)
//   closed     — dated in a closed month (not ticked)
export function buildImport(read, ctx) {
  const { account, accounts = [], txns = [], bills = [], shopIdx = new Map(), closedMonths = [], incomeCategory = 'income.other' } = ctx;
  const others = accounts.filter((a) => !a.archived && a.id !== account.id);
  const debts = others.filter(isDebt);
  // Existing entries that touch this account, each usable once as a duplicate match.
  const pool = txns.filter((t) => t.accountId === account.id || t.toAccountId === account.id).map((t) => {
    const into = t.toAccountId === account.id && t.type === 'transfer' ? 1
      : t.accountId === account.id ? (t.type === 'income' ? 1 : t.type === 'adjust' ? Math.sign(t.amount) : -1) : 0;
    return { t, flow: into * Math.abs(t.amount || 0), used: false };
  });
  const known = [...shopIdx.values()];
  const ownName = (d) => /\bsree/i.test(d) || /\bsha\b|\bshahna/i.test(d)
    || others.some((a) => nameMatches(d, a.name) || (a.bank && nameMatches(d, a.bank)));

  return read.rows.map((r, i) => {
    // Shop name without the country code a card line ends with ("Grab Ha Noi VN" → "Grab Ha Noi").
    const country = countryOf(r.desc);
    const cleaned = cleanShop(r.desc);
    const shop = (country ? cleaned.replace(new RegExp(`\\s+${country}$`, 'i'), '') : cleaned) || (r.flow > 0 ? 'Money in' : 'Money out');
    const guess = () => hintCategory(r.desc, r.extra);
    // Reads like a payment rather than a shop: a payment word, or no shop guess at all.
    const payLine = PAY_WORDS.test(` ${String(r.desc).toLowerCase().replace(/[^a-z0-9&]+/g, ' ')} `) || !guess();
    const amount = Math.abs(r.flow);
    const item = {
      key: `r${i}`, line: r.line, date: r.date, raw: cleanShop(r.desc), shop, amount, dir: r.flow > 0 ? 'in' : 'out',
      type: r.flow > 0 ? 'income' : 'spend', categoryId: '', toAccountId: '', fromAccountId: '', billId: '', note: '',
      status: 'ready', include: true, why: '',
    };
    // 1. already in Kudukka?
    const dup = pool.find((p) => !p.used && p.flow === r.flow && Math.abs((new Date(p.t.date) - new Date(r.date)) / 864e5) <= 3);
    if (dup) { dup.used = true; return { ...item, status: 'duplicate', include: false, why: 'Already in Kudukka', dupId: dup.t.id }; }
    if (closedMonths.includes(monthOf(r.date))) return { ...item, status: 'closed', include: false, why: 'Month is closed' };

    if (item.dir === 'out') {
      // 2. a bill or repayment you've set up
      const bill = bills.find((b) => !b.archived && b.accountId === account.id && (nameMatches(shop, billKey(b)) || nameMatches(shop, b.name)));
      if (bill && bill.kind === 'repayment') return { ...item, type: 'transfer', toAccountId: bill.toAccountId, billId: bill.id, shop: '', note: bill.name, why: `Repayment: ${bill.name}` };
      if (bill) { const c = bill.categoryId || guess() || ''; return { ...item, shop: bill.shop || bill.name, categoryId: c, billId: bill.id, status: c ? 'ready' : 'needs', include: !!c, why: `Bill: ${bill.name}` }; }
      // 3. paying off one of your cards or loans
      // (a line that reads like a shop, e.g. "M&S Simply Food" with an M&S card, needs a payment word too)
      const debt = !isDebt(account) && payLine && debts.find((a) => nameMatches(shop, a.name) || (a.bank && nameMatches(shop, a.bank)));
      if (debt) return { ...item, type: 'transfer', toAccountId: debt.id, shop: '', why: `Paying ${debt.name}` };
      // 4. money to your own accounts: named in the line, or it just looks like a transfer
      const own = namedAccount(r.desc, others);
      if (own) return { ...item, type: 'transfer', toAccountId: own.id, shop: '', note: shop, why: `To ${own.name}` };
      if (TRANSFER_RE.test(r.desc) || (ownName(r.desc) && payLine)) return { ...item, type: 'transfer', shop: '', note: shop, status: 'transfer', include: false, why: 'Looks like a transfer' };
      // 5. a shop you've used before, then common shop names
      const seen = known.find((k) => k.type === 'spend' && k.categoryId && nameMatches(shop, k.shop));
      if (seen && categoryById(seen.categoryId) && !categoryById(seen.categoryId).hidden) return { ...item, shop: seen.shop, categoryId: seen.categoryId, why: 'You used this shop before' };
      const hint = guess();
      if (hint) return { ...item, categoryId: hint, why: isAbroad(r.desc, r.extra) && hint === 'travel.holiday' ? 'Spent abroad' : 'Guessed from the name' };
      return { ...item, status: 'needs', include: false, why: 'Choose a category' };
    }
    // Money in
    if (isDebt(account)) {
      if (CARD_PAYMENT_RE.test(r.desc) || TRANSFER_RE.test(r.desc)) return { ...item, type: 'transfer', shop: '', note: 'Card payment', status: 'transfer', include: false, why: 'Card payment: usually entered from the bank side' };
      return { ...item, type: 'adjust', shop: '', note: `Refund · ${shop}`, why: 'Refund' };
    }
    const from = namedAccount(r.desc, others);
    if (from) return { ...item, type: 'transfer', fromAccountId: from.id, shop: '', note: shop, why: `From ${from.name}` };
    if (TRANSFER_RE.test(r.desc) || ownName(r.desc)) return { ...item, type: 'transfer', shop: '', note: shop, status: 'transfer', include: false, why: 'Looks like a transfer' };
    return { ...item, categoryId: incomeCategory, note: shop, shop: '', why: 'Money in' };
  });
}

// Is an item complete enough to import?
export function itemReady(it) {
  if (it.status === 'skip') return false;
  if (it.type === 'spend') return !!it.categoryId;
  if (it.type === 'income') return !!it.categoryId;
  if (it.type === 'transfer') return it.dir === 'in' ? !!it.fromAccountId : !!it.toAccountId;
  return it.type === 'adjust';
}

// The entry an item becomes (without createdBy etc.).
export function itemToEntry(it, accountId) {
  const base = { date: it.date, month: monthOf(it.date), calc: null, source: 'import', shop: '', tripId: null, flag: false, flagFor: null, flagNote: '', billId: it.billId || null, note: (it.note || '').slice(0, 80) };
  if (it.type === 'transfer') {
    const into = it.dir === 'in';
    return { ...base, type: 'transfer', amount: it.amount, accountId: into ? it.fromAccountId : accountId, toAccountId: into ? accountId : it.toAccountId, categoryId: null };
  }
  if (it.type === 'adjust') return { ...base, type: 'adjust', amount: it.dir === 'in' ? it.amount : -it.amount, accountId, toAccountId: null, categoryId: null };
  if (it.type === 'income') return { ...base, type: 'income', amount: it.amount, accountId, toAccountId: null, categoryId: it.categoryId };
  return { ...base, type: 'spend', amount: it.amount, accountId, toAccountId: null, categoryId: it.categoryId, shop: (it.shop || '').slice(0, 40) };
}

// Who owns income in a given account, for the default income source.
export const incomeFor = (account) => (account && account.owner === 'sree' ? 'income.sree' : account && account.owner === 'sha' ? 'income.sha' : 'income.other');
