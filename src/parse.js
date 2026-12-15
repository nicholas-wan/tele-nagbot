// Parses "/remind" arguments: assignee mention, schedule, time, nag config.
// Deterministic pattern matching — no LLM, no external parser.

import { localParts, zonedEpoch, nextOccurrence, advanceOccurrence, DAY_NAMES } from './time.js';

export const DEFAULT_NAGS = [15, 30, 60];
export const MAX_CHORE_TEXT = 200;
// What one command may hand the parser: a chore's name (MAX_CHORE_TEXT) and
// its schedule words. The weekday-list and date patterns cost more than the
// text grows: a whole Telegram message, 4,096 characters, took up to ~50ms of
// a Worker's ~10ms CPU budget, and the Mini App's form had no limit at all;
// 1,000 characters take at most ~4ms.
export const MAX_REMIND_INPUT = 1000;
// A nag pace is 1 minute to a day, the range the editor offers.
export const MAX_NAG_MIN = 1440;
export const clampNag = (n) => Math.min(MAX_NAG_MIN, Math.max(1, n));

const DAY_INDEX = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const DAY_WORD =
  '(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)';

// "tmr" is how people type tomorrow, and so are its usual slips: a typo'd
// "tomorow" used to stay in the chore's name while the chore landed today.
const TOMORROW = '(?:tomorrow|tmr|tmrw|tmw|tmro|tmrow|tomorow|tommorow|tommorrow|tomorrw|tomoro|tomorro|2moro|2morrow|2mrw)';

// A list of weekdays as people write it: "tue,fri", "tue and fri", "tue & fri",
// "tue/fri", "mon wed fri", "mon, wed and fri". A plural ("tuesdays") counts
// as its day.
const DAY_SEP = '(?:\\s*[,&/+]\\s*(?:and\\s+)?|\\s+and\\s+|\\s+)';
const DAY_ITEM = `${DAY_WORD}s?`;
const daysIn = (list) => [...new Set(list.split(/[^a-z]+/i)
  .filter((w) => w && w.toLowerCase() !== 'and')
  .map((w) => DAY_INDEX[w.slice(0, 3).toLowerCase()]))].sort();

// Two or more days in a list. Without "every" it repeats only when it closes
// the message, before an optional time ("bins tue and fri 8pm"); days inside
// the text ("pack for mon and tue trip") are a one-off's words.
const DAY_LIST = `(?:on\\s+)?(${DAY_ITEM}(?:${DAY_SEP}${DAY_ITEM})+)\\b`;
const CLOSING = '(?=\\s*(?:(?:at\\s+)?(?:\\d{1,2}(?:[:.]?\\d{2})?\\s*(?:am|pm)?|noon|midday|midnight)'
  + '|(?:this\\s+)?(?:morning|afternoon|evening|tonight|night))?'
  + '\\s*(?:please|pls|plz|thanks|thank\\s+you)?[.!]*\\s*$)';

// "every three days": the counts people spell out.
const NUMBER_WORDS = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12 };

export class ParseError extends Error {}

// A refusal as the chat shows it: escaped, and led by a cat like every other
// line the bot sends. Most refusals were bare text ("Which chore? …", "No
// chore 4 here"), which read as a different bot from the 😿 lines beside them.
// A refusal that needs markup (a command to tap-copy) carries it as `html`.
export function refusalHtml(err) {
  if (err && err.html) return err.html;
  const message = err instanceof Error ? err.message : err;
  const text = String(message).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return /^\p{Extended_Pictographic}/u.test(text) ? text : `😿 ${text}`;
}

// Thrown when everything parsed except a time; .partial carries what did,
// so the bot can offer time-choice buttons instead of failing.
export class NoTimeError extends ParseError {}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// fullText/entities are the raw Telegram message + entities, used to catch
// text_mention (users without a public @username, carries their numeric id).
// nicknames maps a typed shortcut ("nic") to a roster spelling ("@nicholaswan")
// so an assignee can be named without an @-mention; see household.nicknames.
export function parseRemind(argsRaw, fullText, entities, nowMs, tz, nicknames = null) {
  if ([...argsRaw].length > MAX_REMIND_INPUT) {
    throw new ParseError(`Keep the chore description to ${MAX_CHORE_TEXT} characters or fewer.`);
  }
  let args = ` ${argsRaw.trim()} `;
  // "/remind to pay tax" and "/remind me to buy milk": the command's own
  // grammar, not the chore. Under /chore, "to do list review" is the chore.
  remindGrammar = /^\/remind\b/i.test(String(fullText || '').trim());

  // Assignee: text_mention entity first (has user id), else plain @username.
  let assigneeName = null;
  let assigneeUserId = null;
  const textMention = (entities || []).find((e) => e.type === 'text_mention');
  if (textMention) {
    const mentioned = fullText.substr(textMention.offset, textMention.length);
    if (args.includes(mentioned)) {
      assigneeName = textMention.user.first_name || mentioned;
      assigneeUserId = textMention.user.id;
      args = args.replace(mentioned, ' ');
    }
  } else {
    // Only a standalone @word is an assignee — not the domain of an email.
    const m = args.match(/(^|\s)@(\w+)/);
    if (m) {
      assigneeName = `@${m[2]}`;
      args = args.replace(`@${m[2]}`, ' ');
    }
  }
  // A configured nickname is an assignee too: "nic clear poop 9pm", "clear
  // poop for yx 9pm". Only a whole word counts (the "nic" in "picnic" is
  // text), an explicit mention still wins, and the earliest shortcut in the
  // message is the one meant. A leading "for" goes with it.
  // Two shortcuts named together ("nic and yx clean house") mean the chore is
  // everyone's, which is what no assignee already means: both names leave the
  // text, and nobody is singled out. Assigning the first used to leave "and yx
  // clean house" as the chore, nagging one person about a shared job.
  if (!assigneeName && nicknames && nicknames.size > 1) {
    const alt = [...nicknames.keys()].map(escapeRe).join('|');
    const pair = args.match(new RegExp(
      `(^|\\s)((?:for\\s+)?(?:${alt})(?:\\s*(?:,|&|\\+|\\band\\b)\\s*(?:${alt}))+)(?=\\s|$)`, 'i'));
    if (pair) {
      const named = new Set(pair[2].replace(/^for\s+/i, '').split(/\s*(?:,|&|\+|\band\b)\s*/i)
        .map((n) => nicknames.get(n.toLowerCase())).filter(Boolean));
      if (named.size > 1) {
        // Leading the message, they are who it is for. Anywhere else they are
        // what it is about ("buy gift for nic and yx") and stay in the text —
        // but still nobody is singled out.
        const at = pair.index + pair[1].length;
        // "remind nic and yx …" is the same subject with the command's word.
        const lead = args.slice(0, at);
        if (/^\s*(?:remind\s+)?$/i.test(lead)) args = ` ${args.slice(at + pair[2].length)}`;
        nicknames = null;
      }
    }
  }
  if (!assigneeName && nicknames && nicknames.size) {
    let hit = null;
    for (const [nick, spelling] of nicknames) {
      const m = args.match(new RegExp(`(^|\\s)((?:for\\s+)?${escapeRe(nick)})(?=\\s|$)`, 'i'));
      if (m && (!hit || m.index < hit.index)) {
        hit = { index: m.index + m[1].length, length: m[2].length, spelling };
      }
    }
    if (hit) {
      assigneeName = hit.spelling;
      // Splice by position: a plain replace could hit the same letters inside
      // an earlier word.
      args = `${args.slice(0, hit.index)} ${args.slice(hit.index + hit.length)}`;
    }
  }

  // Per-reminder nag interval override: "nag:10m" -> fixed 10-minute nags.
  let nagIntervals = DEFAULT_NAGS;
  const nagM = args.match(/\bnag:(\d+)\s*m?\b/i);
  if (nagM) {
    // 1 minute to a day, as the editor allows. Unbounded, "nag:99999999999999"
    // pushed the next nag past the largest Date and the chore never fired.
    const n = clampNag(+nagM[1]);
    nagIntervals = [n];
    args = args.replace(nagM[0], ' ');
  }

  // A spelled-out count after "every" or "in" is the number: "every three
  // days", "in five minutes". Elsewhere a number word is chore text.
  args = args.replace(new RegExp(`\\b(every|in)\\s+(${Object.keys(NUMBER_WORDS).join('|')})\\b(?=\\s+(?:days?|weeks?|months?|years?|hours?|hrs?|minutes?|mins?)\\b)`, 'gi'),
    (all, lead, word) => `${lead} ${NUMBER_WORDS[word.toLowerCase()]}`);

  // Schedule kind.
  let kind = 'once';
  let detail = {};
  let defaultH = null; // "every morning/evening" implies a time-of-day

  // "rotate": each occurrence goes to whoever has the fewest ✅ this week.
  let rotate = false;
  const rotM = args.match(/\brotate\b/i);
  if (rotM) {
    rotate = true;
    args = args.replace(rotM[0], ' ');
  }

  // "from [this|next|the] friday" (or "starting friday"): anchors the first
  // occurrence to that day.
  let fromDay = null;
  const fromM = args.match(new RegExp(`\\b(?:from|start(?:ing)?)\\s+(?:this\\s+|next\\s+|the\\s+)?(${DAY_WORD})\\b`, 'i'));
  if (fromM) {
    fromDay = DAY_INDEX[fromM[1].slice(0, 3).toLowerCase()];
    args = args.replace(fromM[0], ' ');
  }

  // "starting [from] 29 aug" / "from aug 29" / "from 29/8": a calendar anchor
  // for the first occurrence, so a fortnightly chore can begin on a stated
  // date rather than the next matching slot.
  let fromDate = null;
  const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  // Whole month words only. Matching "mar" as a prefix turned "15 Marina Bay"
  // into 15 March — the abbreviations are the start of too many real words.
  const MON_WORD = 'january|february|march|april|august|september|october|november|december|' +
    'june|july|jan|feb|mar|apr|may|jun|jul|aug|sept|sep|oct|nov|dec';
  const startPrefix = '(?:start(?:ing)?\\s+(?:from\\s+|on\\s+)?|from\\s+|on\\s+)';
  // The word-month forms don't need the prefix — a bare "13 sep" in a chore or
  // invite is almost certainly a date, and leaving it as title text once put
  // an event on the wrong day entirely. The numeric form keeps the prefix, so
  // prose like "split 3/4 of the boxes" stays prose.
  // A typed year ("5 jan 2027", "jan 5, 2027", "5/1/2027") is part of the
  // date; it used to be left behind in the chore's name, and ignored. Only
  // last year, this year or next year count: any other number is more likely
  // a time ("13 sep 2030" for 8:30pm) or an amount ("2 jan 2050 pcs") than a
  // chore years away, and stays in the text as it always did.
  const YEAR = '(?:,?\\s+(20\\d{2})\\b)?';
  const dateM =
    args.match(new RegExp(`\\b${startPrefix}?(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MON_WORD})\\b\\.?${YEAR}`, 'i'))
    || args.match(new RegExp(`\\b${startPrefix}?(${MON_WORD})\\b\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b${YEAR}`, 'i'))
    || args.match(new RegExp(`\\b${startPrefix}(\\d{1,2})/(\\d{1,2})(?:/(20\\d{2}))?\\b`, 'i'));
  if (dateM) {
    const a = dateM[1].toLowerCase();
    const b = dateM[2].toLowerCase();
    // Either order: "29 aug" or "aug 29"; and numeric "29/8" is day/month.
    const dom = MONTHS[a.slice(0, 3)] !== undefined ? +b : +a;
    const mon = MONTHS[a.slice(0, 3)] !== undefined ? MONTHS[a.slice(0, 3)]
      : MONTHS[b.slice(0, 3)] !== undefined ? MONTHS[b.slice(0, 3)]
      : +b - 1;
    if (dom >= 1 && dom <= 31 && mon >= 0 && mon <= 11) {
      const thisYear = localParts(nowMs, tz).y;
      const typedYear = dateM[3] ? +dateM[3] : null;
      const y = typedYear != null && Math.abs(typedYear - thisYear) <= 1 ? typedYear : null;
      // "31 apr" used to roll over to 1 May, and "starting 31 jun" moved a
      // chore's whole cadence: a date that doesn't exist is refused. 29 Feb
      // without a year is checked once its year is known (startYear).
      if (dom > (y ? monthLength(y, mon) : MONTH_DAYS[mon])) {
        throw new ParseError(`There's no ${dom} ${MONTH_SHORT[mon]}${y ? ` ${y}` : ''}.`);
      }
      fromDate = y ? { dom, mon, y } : { dom, mon };
      args = args.replace(dateM[0], typedYear != null && y == null ? ` ${typedYear} ` : ' ');
    }
  }

  // "every other saturday" is a fortnightly chore anchored to that weekday —
  // the bare "every other day|week" forms have no anchor to hang it on.
  const otherDayM = args.match(new RegExp(`\\bevery\\s+other\\s+(${DAY_WORD})\\b`, 'i'));
  if (otherDayM && fromDay == null) {
    fromDay = DAY_INDEX[otherDayM[1].slice(0, 3).toLowerCase()];
  }
  const otherM = otherDayM || args.match(/\bevery\s+other\s+(day|week)\b/i);
  // The count is optional: "every month" is the way people say "every 1
  // month", and leaving it out used to drop the whole phrase into the chore
  // text — "rent every month" became a one-off named "rent every month".
  // "monthly" and "each month" say the same; "yearly" is every 12 months.
  const monthsM = args.match(/\b(?:(?:every|each)\s+(?:(\d+)\s+)?months?|monthly)\b/i);
  const yearlyM = args.match(/\b(?:(?:every|each)\s+year|yearly|annually)\b/i);
  const weekdaysM = args.match(/\b(?:every\s+|on\s+)?(weekdays?|weekends?)\b/i);
  const periodM = args.match(/\b(?:every|each)\s+(morning|afternoon|evening|night)\b/i)
    || args.match(/\b(nightly)\b/i);
  const dailyM = args.match(/\b(?:daily|every\s*day|each\s+day)\b/i);
  const intervalM = args.match(/\bevery\s+(\d+)\s+(days?|weeks?)\b/i);
  // "every week" and "weekly" are a seven-day interval: it starts at the next
  // slot (or on a day named beside it) and keeps that weekday. A fortnight is
  // fourteen.
  const weekM = args.match(/\b(?:(?:every|each)\s+week|weekly)\b/i);
  const fortnightM = args.match(/\b(?:(?:every|each)\s+fortnight|fortnightly|bi-?weekly)\b/i);
  // "every tue and fri", "every mon, wed and fri", "every tue/fri"; without
  // "every", two or more days closing the message ("bins tue and fri 8pm") or
  // a plural ("on tuesdays", or closing) still repeat (DAY_LIST says why only
  // closing). "every sat" is the strongest: "every sat weekly" is every Sat.
  const PLURAL = '((?:sun|mon|tues|wednes|thurs|fri|satur)days)';
  const everyDaysM = args.match(new RegExp(`\\bevery\\s+(${DAY_ITEM}(?:${DAY_SEP}${DAY_ITEM})*)\\b`, 'i'));
  const weeklyM = everyDaysM
    || args.match(new RegExp(`\\b${DAY_LIST}${CLOSING}`, 'i'))
    || args.match(new RegExp(`\\bon\\s+${PLURAL}\\b`, 'i'))
    || args.match(new RegExp(`\\b${PLURAL}\\b${CLOSING}`, 'i'));
  // Two or more days anywhere, for a cadence word beside them: "weekly on mon
  // and thu" is every Mon and Thu; a fortnightly one can only keep one day.
  const dayListM = args.match(new RegExp(`\\b${DAY_LIST}`, 'i'));
  const listDays = dayListM ? daysIn(dayListM[1]) : [];
  const weeksM = intervalM && /^w/i.test(intervalM[2]) ? intervalM : null;
  if (listDays.length > 1 && (fortnightM || weeksM || (otherM && !/^day$/i.test(otherM[1])))) {
    const last = DAY_NAMES[listDays[listDays.length - 1]];
    throw new ParseError(`A chore every few weeks keeps to one day — add the ${last} one as a chore of its own.`);
  }
  // "every 2nd tuesday" is a weekday of the month, which no schedule here
  // keeps; read as "monthly on the 2nd" it was silently wrong.
  // "every 1st and 15th" is two chores; reading the first used to drop the
  // second into the name without a word.
  const twoDatesM = args.match(/\b\d{1,2}(?:st|nd|rd|th)\s*(?:,|&|and)\s*(?:the\s+)?(\d{1,2}(?:st|nd|rd|th))\b/i);
  if (twoDatesM) {
    throw new ParseError(`One day of the month per chore — add the ${twoDatesM[1]} one as a chore of its own.`);
  }
  const nthWeekdayM = args.match(new RegExp(`\\bevery\\s+(\\d{1,2}(?:st|nd|rd|th)|first|second|third|fourth|last)\\s+${DAY_WORD}\\b`, 'i'));
  if (nthWeekdayM) {
    throw new ParseError(`"${nthWeekdayM[0].trim()}" isn't one I can keep yet — try "every 4 weeks on tue", or "on the 10th".`);
  }
  // Bare "on the Nth" only counts as a schedule when what follows can't be
  // prose ("on the 2nd floor" stays chore text); "monthly on the Nth" always,
  // and so do "the 1st of every month" and "every 1st".
  const monthlyM = args.match(/\bmonthly\s+on\s+the\s+(\d{1,2})(?:st|nd|rd|th)?\b/i)
    || args.match(/\b(?:on\s+)?(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+of\s+(?:every|each|the)\s+month\b/i)
    || args.match(/\bevery\s+(\d{1,2})(?:st|nd|rd|th)\b(?!\s+(?:days?|weeks?|months?)\b)/i)
    || args.match(/\bon\s+the\s+(\d{1,2})(?:st|nd|rd|th)?\b(?!\s+(?!at\b|nag:)[a-z])/i);

  // A day-of-month can qualify a month interval as well as stand on its own:
  // "every month on the 1st" is one schedule, not an interval followed by
  // title text. Validate it before cadence precedence chooses monthsM.
  const requestedDom = monthlyM ? +monthlyM[1] : null;
  if (requestedDom != null && (requestedDom < 1 || requestedDom > 31)) {
    throw new ParseError('Day of month must be 1–31.');
  }
  // The cadence phrase a bare weekday abbreviation may follow ("every 6 weeks
  // sat"), for the start-day anchor below.
  let cadenceM = null;

  if (otherM) {
    kind = 'interval';
    // Any weekday form means fortnightly; only "every other day" is 2 days.
    detail.days = otherM[1].toLowerCase() === 'day' ? 2 : 14;
    args = args.replace(otherM[0], ' ');
  } else if (monthsM || yearlyM) {
    const months = monthsM ? (monthsM[1] ? +monthsM[1] : 1) : 12;
    if (months < 1 || months > 24) throw new ParseError('Every how many months? 1–24.');
    // A monthly cadence on a named calendar day is the calendar rule itself.
    // Longer cadences remain anchored month intervals (for example, every
    // three months on the 2nd).
    if (months === 1 && requestedDom != null) {
      kind = 'monthly';
      detail.dom = requestedDom;
    } else {
      kind = 'interval';
      detail.months = months;
      if (requestedDom != null) detail.dom = requestedDom;
    }
    // The day-of-month phrase first: "monthly on the 1st" holds the cadence's
    // own word, and removing that first left the rest behind as chore text.
    if (monthlyM) args = args.replace(monthlyM[0], ' ');
    const cad = monthsM || yearlyM;
    if (args.includes(cad[0])) args = args.replace(cad[0], ' ');
  } else if (weekdaysM) {
    kind = 'weekly';
    detail.days = /weekend/i.test(weekdaysM[1]) ? [0, 6] : [1, 2, 3, 4, 5];
    args = args.replace(weekdaysM[0], ' ');
  } else if (periodM) {
    kind = 'daily';
    defaultH = { morning: 8, afternoon: 15, evening: 19, night: 21, nightly: 21 }[periodM[1].toLowerCase()];
    args = args.replace(periodM[0], ' ');
  } else if (dailyM) {
    kind = 'daily';
    args = args.replace(dailyM[0], ' ');
  } else if (intervalM) {
    const days = +intervalM[1] * (/^w/i.test(intervalM[2]) ? 7 : 1);
    if (days < 1 || days > 365) throw new ParseError('Every how many days? 1–365 (or up to 52 weeks).');
    kind = days === 1 ? 'daily' : 'interval';
    if (kind === 'interval') detail.days = days;
    args = args.replace(intervalM[0], ' ');
    cadenceM = intervalM;
  } else if (weekM && !fortnightM && (everyDaysM || listDays.length > 1)) {
    // "every sat weekly", "weekly on mon and thu": the days are the schedule,
    // the cadence word only says so again.
    kind = 'weekly';
    const daysM = everyDaysM || dayListM;
    detail.days = daysIn(daysM[1]);
    args = args.replace(weekM[0], ' ').replace(daysM[0], ' ');
  } else if (weekM || fortnightM) {
    kind = 'interval';
    detail.days = fortnightM ? 14 : 7;
    cadenceM = fortnightM || weekM;
    args = args.replace(cadenceM[0], ' ');
  } else if (weeklyM) {
    kind = 'weekly';
    detail.days = daysIn(weeklyM[1]);
    args = args.replace(weeklyM[0], ' ');
  } else if (monthlyM) {
    kind = 'monthly';
    detail.dom = requestedDom;
    args = args.replace(monthlyM[0], ' ');
  }

  // A weekday named alongside an "every N weeks|days" cadence is the day it
  // starts on, as "from saturday" already was: "neakasa every 6 weeks
  // saturday 9pm" became a chore called "neakasa saturday" whose first nag —
  // and so every one after it — fell on whatever day the next 9pm did. "on
  // sat" counts anywhere, and so does a full day name, which is not chore
  // text in practice; a bare abbreviation only right after the cadence, since
  // "sun" and "sat" are ordinary words elsewhere.
  if (kind === 'interval' && fromDay == null && !fromDate) {
    // A day names the start when it is marked ("on/every/next/this sat"),
    // spelled out, beside the cadence ("sat weekly", "weekly sat"), or closes
    // the message before its time ("weekly shop sat 10am") — the same marks a
    // one-off's weekday needs, so "buy sun hat weekly" keeps its sun.
    const anchorM = args.match(new RegExp(`\\b(?:on|every|next|this)\\s+(${DAY_WORD})s?\\b`, 'i'))
      || args.match(/\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)s?\b/i)
      || (cadenceM && cadenceM.input.slice(cadenceM.index + cadenceM[0].length)
        .match(new RegExp(`^\\s+(${DAY_WORD})\\b`, 'i')))
      || (cadenceM && cadenceM.input.slice(0, cadenceM.index)
        .match(new RegExp(`\\b(${DAY_WORD})\\s+$`, 'i')))
      || args.match(new RegExp(`\\b(${DAY_WORD})\\b${CLOSING}`, 'i'));
    if (anchorM) {
      fromDay = DAY_INDEX[anchorM[1].slice(0, 3).toLowerCase()];
      // The trailing-abbreviation form was matched on the original text; the
      // word itself is what has to leave the title.
      args = anchorM.input === args ? args.replace(anchorM[0], ' ')
        : args.replace(new RegExp(`\\b${anchorM[1]}\\b`, 'i'), ' ');
    }
  }

  // Relative one-off in words: "in an hour", "in half an hour".
  const relWordM = args.match(/\bin\s+(half\s+an?|an?)\s+hour\b/i);
  if (relWordM && kind === 'once') {
    const ms = /^half/i.test(relWordM[1]) ? 30 * 60000 : 60 * 60000;
    args = args.replace(relWordM[0], ' ');
    return finish(args, {
      kind: 'once', detail: rotate ? { rotate } : {}, firstFireAt: nowMs + ms,
      assigneeName, assigneeUserId, nagIntervals,
    });
  }

  // Relative one-off: "in 20m", "in 2 hours".
  const relM = args.match(/\bin\s+(\d+)\s*(m|min|mins|minutes|h|hr|hrs|hours)\b/i);
  if (relM && kind === 'once') {
    const n = +relM[1];
    const ms = /^m/i.test(relM[2]) ? n * 60000 : n * 3600000;
    args = args.replace(relM[0], ' ');
    return finish(args, {
      kind: 'once', detail: rotate ? { rotate } : {}, firstFireAt: nowMs + ms,
      assigneeName, assigneeUserId, nagIntervals,
    });
  }

  // Immediate one-off: "/remind feed the cats now".
  const nowKw = args.match(/\bnow\b/i);
  if (nowKw && kind === 'once') {
    args = args.replace(nowKw[0], ' ');
    return finish(args, {
      kind: 'once', detail: rotate ? { rotate } : {}, firstFireAt: nowMs,
      assigneeName, assigneeUserId, nagIntervals,
    });
  }

  // Time of day: "7pm", "9:30am", "7.30pm", "730pm", "at 19:00", "at 1930".
  let h = null, mi = 0;
  const t12 = args.match(/\b(?:at\s+)?(\d{1,2})(?:[:.]?(\d{2}))?\s*(am|pm)\b/i);
  const t24 = t12 ? null : args.match(/\b(?:at\s+)?(\d{1,2}):(\d{2})\b/)
    || args.match(/\bat\s+([01]\d|2[0-3])([0-5]\d)\b/);
  if (t12) {
    // Range-check so "30pm" (a mangled "7 30pm") errors instead of silently
    // becoming 6pm via the % 12.
    if (+t12[1] < 1 || +t12[1] > 12 || +(t12[2] || 0) > 59) {
      throw new ParseError(`"${t12[0].trim()}" is not a valid time.`);
    }
    h = +t12[1] % 12 + (t12[3].toLowerCase() === 'pm' ? 12 : 0);
    mi = +(t12[2] || 0);
    args = args.replace(t12[0], ' ');
  } else if (t24) {
    h = +t24[1];
    mi = +t24[2];
    if (h > 23 || mi > 59) throw new ParseError(`"${t24[0].trim()}" is not a valid time.`);
    args = args.replace(t24[0], ' ');
  }
  // A chore nags at one time of day. "take meds 8am and 8pm daily" used to
  // become a chore called "take meds and 8pm" at 8am; a second time is
  // refused instead, so it can be added as its own chore.
  if (h !== null) {
    const second = args.match(/\b\d{1,2}(?:[:.]?\d{2})?\s*(?:am|pm)\b/i) || args.match(/\b\d{1,2}:\d{2}\b/);
    if (second) {
      throw new ParseError(`One time per chore, please — add the ${second[0].trim()} one as a chore of its own.`);
    }
  }
  // Word times: "noon", "midnight"; then the implied hour from "every morning".
  if (h === null) {
    const wordT = args.match(/\b(?:at\s+)?(noon|midday|midnight)\b/i);
    if (wordT) {
      h = /midnight/i.test(wordT[1]) ? 0 : 12;
      args = args.replace(wordT[0], ' ');
    }
  }
  // "tomorrow morning", "sat afternoon": a part of day is a usable time.
  if (h === null) {
    const dayPart = args.match(/\b(?:this\s+)?(morning|afternoon|evening|tonight|night)\b/i);
    if (dayPart) {
      h = { morning: 9, afternoon: 15, evening: 19, tonight: 21, night: 21 }[dayPart[1].toLowerCase()];
      args = args.replace(dayPart[0], ' ');
    }
  }
  // Bare "at 3": no am/pm, so lean on how people speak — 1–7 means afternoon
  // or evening, 8–11 means morning. Only the "at N" form; a bare number
  // without "at" stays ordinary text ("buy 3 apples").
  if (h === null) {
    const bare = args.match(/\bat\s+(\d{1,2})\b(?!\s*(?:am|pm|[:./]|\d))/i);
    if (bare && +bare[1] >= 1 && +bare[1] <= 23) {
      const n = +bare[1];
      h = n <= 7 ? n + 12 : n;
      args = args.replace(bare[0], ' ');
    }
  }
  if (h === null && defaultH != null) h = defaultH;
  if (h === null) {
    // Date constraints must be extracted even when the clock time is absent.
    // Relative dates become calendar dates now, not when tomorrow's reply lands.
    let startDay = fromDay;
    let onDate = null;
    const relativeDay = args.match(new RegExp(`\\b(?:this\\s+)?(${TOMORROW}|today)\\b`, 'i'));
    if (relativeDay) {
      const p = localParts(nowMs, tz);
      const date = new Date(Date.UTC(p.y, p.mo - 1, p.d + (/today/i.test(relativeDay[1]) ? 0 : 1)));
      onDate = { y: date.getUTCFullYear(), mo: date.getUTCMonth() + 1, d: date.getUTCDate() };
      args = args.replace(relativeDay[0], ' ');
    }
    if (kind === 'once' && startDay == null && !fromDate && !onDate) {
      const weekday = args.match(new RegExp(`\\b(?:on|next|this)\\s+(${DAY_WORD})\\b`, 'i'))
        || args.match(new RegExp(`\\b(${DAY_WORD})\\s*$`, 'i'));
      if (weekday) {
        startDay = DAY_INDEX[weekday[1].slice(0, 3).toLowerCase()];
        args = args.replace(weekday[0], ' ');
      }
    }
    const text = cleanText(args);
    if (text) {
      validateText(text);
      // A months interval re-clamps from a fixed day of the month each hop. A
      // stated day rides along in the partial: "on the 31st", a start date, or
      // "tomorrow" ("rent monthly tomorrow" is tomorrow's day). With none,
      // the day is the first fire's, as for a typed time (below), and the
      // chore takes it when it is made (createFromDraft): defaulting to
      // today's here put "rent monthly" answered at noon with 8am a whole
      // month out, where "rent monthly 8am" typed at noon starts tomorrow.
      if (kind === 'interval' && detail.months && (fromDate || onDate)) {
        detail.dom ??= fromDate ? fromDate.dom : onDate.d;
      }
      // Rotation is set on the detail only once a time is found, below, so
      // "/chore rotate dishes daily" reached the wizard without it and became
      // a chore that never rotated.
      if (rotate) detail.rotate = true;
      const err = new NoTimeError('missing time');
      err.partial = { text, assigneeName, assigneeUserId, nagIntervals, kind, detail };
      // A stated date survives a missing time: "13 sep lunch" knows the day,
      // which is enough for an all-day event even though it can't nag. Its year
      // is settled now, as "tomorrow" is, not when the time arrives.
      if (fromDate) err.partial.date = { ...fromDate, y: startYear(fromDate, kind, nowMs, tz) };
      if (startDay != null) err.partial.startDay = startDay;
      if (onDate) err.partial.onDate = onDate;
      throw err;
    }
    throw new ParseError(
      'The cats couldn\'t find a time. Try:\n' +
      '/chore take out trash 7pm daily\n' +
      '/chore @jane water plants every mon,thu 8am\n' +
      '/chore pay rent on the 1st 10am\n' +
      '/chore call the plumber tomorrow 9:30am\n' +
      '/remind check the oven in 20m'
    );
  }
  detail.h = h;
  detail.mi = mi;
  if (rotate) detail.rotate = true;

  let firstFireAt;
  // A month interval re-clamps from this day each hop, so "starting 31 jan"
  // keeps meaning the 31st instead of sliding down to February's 28th and
  // staying there. The anchor's own day wins; otherwise the first fire's.
  let intendedDom = detail.months ? detail.dom ?? null : null;
  if (fromDate) {
    // A stated calendar date wins over a weekday anchor: "every other saturday
    // starting 29 aug" begins on the 29th and repeats fortnightly from there.
    intendedDom = fromDate.dom;
    firstFireAt = firstFireFromDate(fromDate, kind, detail, nowMs, tz);
  } else if (fromDay != null) {
    // Anchored start: first occurrence on the coming <weekday> at h:mi; the
    // recurring cadence (if any) continues from there.
    firstFireAt = nextOccurrence('weekly', { days: [fromDay], h, mi }, nowMs, tz);
  } else if (kind === 'once') {
    // One-off date: tomorrow / today / a weekday name / default (next slot).
    const p = localParts(nowMs, tz);
    // "tmr" is ordinary chat shorthand for tomorrow. Consume a directly
    // attached "this" too, so "train ticket this tmr" does not leave a task
    // named "train ticket this"; a meaningful "this" elsewhere is untouched.
    const tomorrowM = args.match(new RegExp(`\\b(?:this\\s+)?${TOMORROW}\\b`, 'i'));
    const todayM = args.match(/\btoday\b/i);
    // A weekday only counts as a date when marked ("on/next/this fri") or
    // left dangling at the end — "buy sun hat" keeps its sun. The marker is
    // consumed too, or "book something this saturday" kept its "this".
    const wdM = args.match(new RegExp(`\\b(?:on|next|this)\\s+(${DAY_WORD})\\b`, 'i'))
      || args.match(new RegExp(`\\b(${DAY_WORD})\\s*$`, 'i'));

    if (tomorrowM) {
      args = args.replace(tomorrowM[0], ' ');
      firstFireAt = nextOccurrence('daily', detail, zonedEpoch(p.y, p.mo, p.d, 23, 59, tz), tz);
    } else if (wdM && !todayM) {
      args = args.replace(wdM[0], ' ');
      const day = DAY_INDEX[wdM[1].slice(0, 3).toLowerCase()];
      firstFireAt = nextOccurrence('weekly', { ...detail, days: [day] }, nowMs, tz);
    } else {
      if (todayM) args = args.replace(todayM[0], ' ');
      firstFireAt = zonedEpoch(p.y, p.mo, p.d, h, mi, tz);
      if (firstFireAt <= nowMs) {
        if (todayM) throw new ParseError('That time has already passed today.');
        firstFireAt = nextOccurrence('daily', detail, nowMs, tz);
      }
    }
  } else {
    // "tomorrow 7pm daily" starts tomorrow; strip the tokens from the text.
    let after = nowMs;
    const tm = args.match(new RegExp(`\\b(?:this\\s+)?${TOMORROW}\\b`, 'i'));
    if (tm) {
      args = args.replace(tm[0], ' ');
      const p = localParts(nowMs, tz);
      after = zonedEpoch(p.y, p.mo, p.d, 23, 59, tz);
    }
    const td = args.match(/\btoday\b/i);
    if (td) args = args.replace(td[0], ' ');
    // Interval first occurrence: the next h:mi slot; the N-day gap follows.
    firstFireAt = kind === 'interval'
      ? detail.months && intendedDom != null
        // An explicit "on the Nth" determines the interval's first anchor.
        // Without one, month intervals retain their existing next-time-slot
        // behaviour and take that first fire's calendar day as the anchor.
        ? nextOccurrence('monthly', { dom: intendedDom, h, mi }, after, tz)
        : nextOccurrence('daily', { h, mi }, after, tz)
      : nextOccurrence(kind, detail, after, tz);
    // A stated "today" is a promise, not a hint: when the schedule's first
    // slot can't land today any more, say so instead of silently starting
    // tomorrow — "every 2 weeks today 6pm" sent at 6:22pm once became a
    // Sunday chore with no warning.
    if (td && !tm) {
      const f = localParts(firstFireAt, tz);
      const n = localParts(nowMs, tz);
      if (f.y !== n.y || f.mo !== n.mo || f.d !== n.d) {
        throw new ParseError('That can\'t start today — the time has already passed. Drop "today" or pick a later time.');
      }
    }
  }

  if (kind === 'interval' && detail.months && firstFireAt != null) {
    detail.dom = intendedDom ?? localParts(firstFireAt, tz).d;
  }

  return finish(args, { kind, detail, firstFireAt, assigneeName, assigneeUserId, nagIntervals });
}

// Set by parseRemind for the cleanText calls it makes (it is synchronous).
let remindGrammar = false;

function cleanText(args) {
  let text = args
    .replace(/\s+at\s*$/i, ' ')      // dangling "at" left by "call mom at 7pm"
    .replace(/\s+/g, ' ')
    .trim();

  // Chatty command wrappers are not part of the task name. Peel them from the
  // edges only: "please remind me to buy milk" becomes "buy milk", while a
  // meaningful word in the middle of a title is left alone. Repeat because
  // people naturally stack wrappers ("could you please remind me to ...").
  // "remind yx to feed cats" leaves "remind to feed cats" once the shortcut
  // has gone, and "/remind to pay tax" a leading "to": neither is the chore.
  const leadingFiller = /^(?:(?:please|pls|plz|kindly)\s+|(?:can|could|would)\s+you\s+(?:please\s+)?|remind\s+(?:me\s+(?:to\s+)?|to\s+)|remember\s+to\s+|i\s+(?:need|have|want)\s+to\s+|help\s+me\s+(?:to\s+)?)/i;
  const trailingFiller = /\s+(?:please|pls|plz|thanks|thank\s+you)[.!]*$/i;
  let before;
  do {
    before = text;
    text = text.replace(leadingFiller, '').replace(trailingFiller, '').trim();
    if (remindGrammar) text = text.replace(/^(?:me\s+)?to\s+/i, '').trim();
  } while (text !== before);
  return text;
}

function finish(args, out) {
  const text = cleanText(args);
  if (!text) throw new ParseError('The chore needs some text, e.g. /chore take out trash 7pm daily');
  validateText(text);
  return { ...out, text };
}

function validateText(text) {
  if ([...text].length > MAX_CHORE_TEXT) {
    throw new ParseError(`Keep the chore description to ${MAX_CHORE_TEXT} characters or fewer.`);
  }
}

// ── Start dates ──────────────────────────────────────────────────────────────

const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLength = (y, mon) => new Date(Date.UTC(y, mon + 1, 0)).getUTCDate();
// How near a passed one-off date must be to be refused, not taken as next
// year's.
const NEAR_YEAR_MS = 92 * 86400000;
// How recently a recurring chore's start date may have passed and still be the
// one meant, not next year's.
const RECENT_START_MS = 31 * 86400000;

// The year a start date { dom, mon, y? } means. A typed year is taken as it
// is. A date without one used to be this calendar year's, always: "bins every
// 2 weeks starting 2 jan" typed on 31 Dec began the day after, and "every mon
// starting 5 jan" typed on 20 Dec began at once.
//   A recurring chore's date is the next one ahead (today's counts), unless
//   it passed within the last month, this year or last: an interval's cycle
//   began then ("every 2 weeks starting 20 dec" typed on 5 Jan keeps that
//   fortnight), and a daily, weekly or monthly chore starts now ("gym every
//   mon starting 1 dec" typed on 16 Dec does not wait a year). Older, the
//   date means the next one: "service aircon every 3 months starting 15 oct"
//   typed in January or December is October's (16 Dec 2026, Nicholas). A
//   passed date used to be this year's anchor whenever it fell, and last
//   year's for three months into January.
//   A one-off's date is the next one ahead. One that passed within the last
//   three months is refused, not taken as next year's: "call 15 dec 9am" sent
//   at 10am on the 15th quietly became a call a year away.
// h is the time the date is at, or null when it is not known yet (the wizard
// asks for it): a one-off dated today is still ahead then.
export function startYear(date, kind, nowMs, tz, h = null, mi = 0) {
  const n = localParts(nowMs, tz);
  const at = (y) => (h == null
    ? zonedEpoch(y, date.mon + 1, Math.min(date.dom, monthLength(y, date.mon)), 23, 59, tz)
    : zonedEpoch(y, date.mon + 1, Math.min(date.dom, monthLength(y, date.mon)), h, mi, tz));
  let y = date.y;
  if (!y) {
    y = n.y;
    const thisYear = at(y);
    if (kind === 'once') {
      if (thisYear <= nowMs) {
        if (n.mo === date.mon + 1 && n.d === date.dom) throw new ParseError('That time has already passed today.');
        if (nowMs - thisYear <= NEAR_YEAR_MS) {
          const day = `${date.dom} ${MONTH_SHORT[date.mon]}`;
          throw new ParseError(`${day} has passed. Add the year if you mean next year's: ${day} ${y + 1}.`);
        }
        y += 1;
      }
    } else if (zonedEpoch(y, date.mon + 1, Math.min(date.dom, monthLength(y, date.mon)), 23, 59, tz) < nowMs) {
      // This year's day is over.
      if (nowMs - thisYear > RECENT_START_MS) y += 1;
    } else if (nowMs - at(y - 1) <= RECENT_START_MS) {
      // Late December's, typed in early January.
      y -= 1;
    }
  }
  if (date.dom > monthLength(y, date.mon)) throw new ParseError(`There's no ${date.dom} ${MONTH_SHORT[date.mon]} in ${y}.`);
  return y;
}

// The first fire of a chore that names a start date, at detail's h:mi. Shared
// with the wizard, which gets the time later.
//   once: that moment, which must still be ahead.
//   interval: the date is the anchor the cadence counts from, so a passed one
//     steps forward by whole hops ("every 2 weeks starting 29 aug" typed in
//     September is the fortnight begun on the 29th). advanceOccurrence does
//     that arithmetically: walking it hop by hop cost ~31ms for a New Year's
//     anchor typed in December, three times a Worker's CPU budget.
//   daily / weekly / monthly: their own first slot on or after the date. The
//     date itself used to be the first fire even off the schedule — "every
//     mon starting 29 aug" nagged on Saturday the 29th. A passed date has
//     nothing left to contribute.
export function firstFireFromDate(date, kind, detail, nowMs, tz) {
  const mi = detail.mi || 0;
  const y = startYear(date, kind, nowMs, tz, detail.h, mi);
  const anchor = zonedEpoch(y, date.mon + 1, date.dom, detail.h, mi, tz);
  if (kind === 'once') {
    if (anchor <= nowMs) throw new ParseError('That date has already passed.');
    return anchor;
  }
  if (kind === 'interval') {
    if (anchor > nowMs) return anchor;
    const d = detail.months ? { ...detail, dom: date.dom } : detail;
    return advanceOccurrence('interval', d, anchor, nowMs, tz) ?? anchor;
  }
  const dayStart = zonedEpoch(y, date.mon + 1, date.dom, 0, 0, tz);
  return nextOccurrence(kind, detail, Math.max(nowMs, dayStart - 1), tz) ?? anchor;
}
