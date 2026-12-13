import { esc } from './tg.js';

// Match the whole request. Buying a filter, cleaning it and replacing it
// are different jobs. Leave anything ambiguous in the household's own words.
const TASKS = [
  [/^(?:clear|scoop)(?: the)? (?:cat )?poop$/, 'scoop the poop', 'A clean litter box, please!'],
  [/^shake (?:the )?neakasa$/, 'give the Neakasa a shake', 'A quick shake for the Neakasa, please!'],
  [/^wash (?:the )?neakasa$/, 'wash the Neakasa', 'Time to wash the Neakasa!'],
  [/^(?:add|top up) (?:the )?litter$/, 'top up the litter', 'A little more litter, please!'],
  [/^brush (?:the )?(?:cats?|cattos?)['’]? teeth$/, 'brush the cats’ teeth', 'Time for the tiny toothbrushes!'],
  [/^clean (?:the )?(?:cats?|cattos?)['’]? ears$/, 'clean the cats’ ears', 'Ear cleaning time!'],
  [/^(?:cut|trim) (?:the )?(?:cats?|cattos?)['’]? nails$/, 'trim the cats’ nails', 'Time for a pawdicure!'],
  [/^(?:change|replace) (?:the )?(?:cat )?water filter$/, 'replace the water filter', 'Time for a fresh water filter.'],
  [/^(?:wash|clean) (?:the )?cat fountain$/, 'clean the cat fountain', 'Fountain cleaning time!'],
  [/^(?:change|replace) (?:the )?toothbrush head$/, 'change the toothbrush head', 'Time for a fresh toothbrush head.'],
  [/^clean (?:the )?(?:robo ?vac|robot vacuum)$/, 'clean the robovac', 'Time to clean the robovac!'],
  [/^vacuum$/, 'do the vacuuming', 'Time for a fur patrol with the vacuum!'],
  [/^change (?:the )?bed ?sheets$/, 'change the sheets', 'Fresh sheets, please!'],
  [/^service (?:the )?aircons$/, 'service the aircons', 'Aircon service time!'],
  [/^(?:(?:turn|switch) )?on all (?:the )?aircons$/, 'turn on all the aircons', 'All aircons on, please!'],
  [/^pay (?:the )?town council bill$/, 'pay the Town Council bill', 'Time to pay the Town Council bill.'],
  [/^wash (?:the )?plates$/, 'wash the plates', 'Time to wash the plates!'],
  [/^(?:clear(?:ing)?|empty|unload) (?:the )?dishwasher$/, 'unload the dishwasher', 'Time to empty the dishwasher!'],
  [/^log ?in(?: to)? healthy ?365$/, 'log in to Healthy 365', 'Healthy 365 login time!'],
];

const VOICES = {
  latte: {
    cat: 'Latte',
    open: [
      'Latte here. I’m in charge today. Time to {action}!',
      'Quick, before my next lap! Can you {action}? 🐾 Latte',
      'Latte picked the next job — “{name}”. You’re it!',
      'Latte reporting for supervision duty. Time to {action}.',
      'Race you! Can you {action} before I get back? — Latte',
      'Latte calling dibs on the Done button. Can you {action}?',
    ],
    checks: [
      'Latte here. Can I pounce on Done for “{name}” yet?',
      '“{name}” still open? Latte is back for another lap.',
      'Latte checking on “{name}”. I can supervise very closely. 👀',
    ],
  },
  mocha: {
    cat: 'Mocha',
    open: [
      'MEEEOOW! Oh. Hi. Could you {action}? — Mocha',
      'Mocha here, just peeking in. Time to {action}.',
      'A very loud reminder from a very shy Mocha 🐾 “{name}”.',
      'Mocha from behind the door. Could you {action}, please?',
      'Um… “{name}”? Did you hear me? MROWW! — Mocha',
      'Mocha here. I’ll ask from over here. Can you {action}?',
    ],
    checks: [
      'Mocha peeking round the corner. How’s “{name}” going?',
      '“{name}” done yet? I can ask louder. MEEOW! — Mocha',
      'A small head pokes out. A big MROW. Any news on “{name}”? — Mocha',
    ],
  },
  both: {
    cat: 'Latte &amp; Mocha',
    open: [
      'Latte picked the job. Mocha made the announcement. MROW! Time to {action}.',
      'Latte up front, Mocha peeking out behind. Can you {action}?',
      'Next up — “{name}”. 🐾 Latte &amp; Mocha',
      'Latte &amp; Mocha checking in. Got a moment to {action}?',
      'Latte has a plan. Mocha has the volume. Let’s {action}!',
      'Two paws on the list, one loud meow. “{name}” — Latte &amp; Mocha',
    ],
    checks: [
      'Latte’s back. You probably heard Mocha first. How’s “{name}” going?',
      '“{name}” all done? Latte’s ready to tap. Mocha’s ready to yell.',
      'Latte &amp; Mocha have one question. Can we tick off “{name}”?',
    ],
  },
};

// Only bring up a household habit when the whole task fits it. In particular,
// grooming Latte alone shouldn't send Mocha into hiding.
const SCENES = [
  [/^feed (?:the )?(?:cats?|cattos?|mocha|latte (?:and|&) mocha|mocha (?:and|&) latte)$/, 'feed', {
    latte: ['I’ll just check Mocha’s bowl for quality. — Latte', 'Mocha’s portion looks suspiciously tastier. — Latte', 'That second bowl is for me too, right? — Latte'],
    mocha: ['MROW! Please guard my bowl from Latte. — Mocha', 'Mocha here. Can you keep Latte away from my food?', 'I’m shy until Latte tries to steal my food. MEEOW! — Mocha'],
    both: ['Latte, paws off Mocha’s dinner!', 'Two bowls, Latte. One of them belongs to Mocha.', 'Mocha would like to finish dinner before Latte steals it.'],
  }],
  [/^(?:brush(?:ing)? (?:the )?(?:(?:cats?|cattos?|mocha)(?:[’']s?)? )?teeth|teeth brushing)$/, 'teeth', {
    latte: ['Latte here. The toothbrush came out and Mocha vanished.', 'I’ll find Mocha. You get the toothbrush. — Latte', 'Latte’s on lookout. Mocha spotted the brush first.'],
    mocha: ['You can hear me, but you can’t see me. Is that toothbrush still out? — Mocha', 'Mocha here. Is the toothbrush gone yet? I’m still hiding.', 'MROWW! That’s my toothbrush protest from under the bed. — Mocha'],
    both: ['Latte’s on lookout. Mocha’s hiding from the toothbrush.', 'Latte found the toothbrush. Mocha found a hiding spot.', 'Latte can hear Mocha under the bed. Must be toothbrush time.'],
  }],
  [/^(?:(?:cut|trim|clip|cutting|trimming) (?:the )?(?:(?:cats?|cattos?|mocha)(?:[’']s?)? )?nails|nail (?:cutting|trimming))$/, 'nails', {
    latte: ['I found the clippers. Now to find Mocha. — Latte', 'Latte here. Mocha saw the clippers and disappeared.', 'Latte’s on the case. Mocha’s hiding all four paws.'],
    mocha: ['Mocha here. All four paws are in hiding.', 'MEEOW! You found my hiding spot. Please be gentle. — Mocha', 'I saw those clippers. I’m staying under here. — Mocha'],
    both: ['Latte found the clippers. Mocha found cover.', 'Latte’s counting paws. Mocha’s hiding all four.', 'Latte can hear Mocha meowing from the hiding spot.'],
  }],
  [/^play with (?:the )?(?:cats|cattos|latte (?:and|&) mocha|mocha (?:and|&) latte)$/, 'play', {
    latte: ['I call first pounce! — Latte', 'You wiggle the toy. I’ll lead the chase. — Latte', 'Ready, set… I already started. — Latte'],
    mocha: ['Save me a turn after Latte! — Mocha', 'I’ll pounce from my hiding spot. — Mocha', 'MROW! My turn to chase it, please! — Mocha'],
    both: ['Latte calls first pounce. Mocha wants the next one!', 'Latte leads the chase. Mocha loves an ambush.', 'Latte’s quick, but Mocha’s loud. Both want a turn!'],
  }],
];

// Alternate requests and check-ins so similar questions don't bunch up.
const REQUESTS = [
  '{cat} here again. Any chance to {action}?',
  'Did you get a chance to {action}? 🐾 {cat}',
  'Can you {action} now? — {cat}',
  '{cat} with a quick reminder to {action}.',
  'When you have a minute, could you {action}? 🐾 {cat}',
  'A gentle reminder from {cat} 🐾 Please {action}.',
];

const CHECK_INS = [
  'Still on the list — “{name}”. 🐱 {cat}',
  '“{name}” all done? Tap Done and {cat} will stop asking.',
  '“{name}” — can we tick this one off yet? 🐾 {cat}',
];

// Keep familiar verb phrases intact instead of wrapping them in “take care of”.
const IMPERATIVE = /^(?:buy|bring|call|check|collect|book|pay|send|pick up|order|wash|clean|replace|change|return|take out|water the|feed|renew|submit|email|pack|drop off|put away|refill|turn on|turn off) .+/;

// A repeatable shuffle per firing keeps retries and button redraws stable,
// even across Workers. Advance the starting position after each full deck.
function pick(lines, seed, index) {
  const deck = [...lines];
  let state = 2166136261;
  for (const ch of seed) state = Math.imul(state ^ ch.codePointAt(0), 16777619);
  for (let i = deck.length - 1; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = Math.floor((state / 2 ** 32) * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck[(index + Math.floor(index / deck.length)) % deck.length];
}

const PHOTO_LINES = {
  lick: ['Just a taste of Mocha’s dinner? — Latte 😋', 'Latte here. I can almost taste that second helping.', 'Latte’s licking up the evidence. How much was in Mocha’s bowl?'],
  sniff: ['Mocha here. Is that my dinner I smell?', 'Sniff sniff. Is Latte near my bowl? — Mocha'],
  dinner: ['Two faces. Two bowls. Remember that, Latte. — Mocha', 'Latte has an eye on both portions. Mocha would like some backup.'],
  protest: ['MROWW! I object! — Mocha', 'Mocha would like to file a very loud complaint.', 'MEEOW! Please be gentle. — Mocha'],
  wary: ['Mocha here. Is it too late to hide?', 'Mocha’s looking for the nearest hiding spot.', 'I’m nervous. Can we go slowly? — Mocha'],
  cover: ['Mocha’s sticking close to Latte for this one.', 'Mocha is hoping Latte will go first.'],
  chase: ['Latte gets first pounce, then Mocha. Eyes up!', 'Latte and Mocha are tracking the same toy. Ready?'],
  pounce: ['Latte calls first pounce!', 'You move the toy. I’ll do the acrobatics. — Latte'],
  watch: ['Mocha’s watching. My turn after Latte, please!', 'Mocha here. A little lower… I’m ready to pounce!'],
};

const PLAIN = [
  '{cat} 🐾 Time to {action}.',
  'A reminder from {cat} to {action}.',
  'Next up — “{name}”. 🐾 {cat}',
  'Got a moment to {action}? — {cat}',
];

const WATCHING = {
  latte: ['Latte supervising. Time to {action}.', 'Latte’s got an eye on “{name}”.', 'I picked the next job. Can you {action}? — Latte'],
  mocha: ['Mocha checking in. Could you {action}?', 'Mocha here. Um… “{name}”?', 'One look from Mocha 🐾 Time to {action}.'],
  both: ['Latte &amp; Mocha on lookout. Time to {action}.', 'Two little supervisors for “{name}” 🐾 Latte &amp; Mocha', 'Latte &amp; Mocha checking in. Can you {action}?'],
};

function taskName(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().replace(/^to\s+(?=\S)/i, '') || 'this task';
}

function sceneFor(text) {
  const name = taskName(text).toLowerCase();
  return SCENES.find(([pattern]) => pattern.test(name));
}

export function nagScene(text) {
  return sceneFor(text)?.[1];
}

export function nagLine(text, nagCount = 0, cat = 'both', firingId = 0, cue) {
  const raw = taskName(text);
  const task = TASKS.find(([pattern]) => pattern.test(raw.toLowerCase()));
  const chars = Array.from(raw);
  const name = esc(chars.length > 40 ? chars.slice(0, 39).join('').trimEnd() + '…' : raw);
  const key = cat === 'latte' || cat === 'mocha' ? cat : 'both';
  const voice = VOICES[key];
  const scene = sceneFor(text)?.[2][key];
  const words = {
    cat: voice.cat,
    name,
    action: task?.[1] ?? (IMPERATIVE.test(raw) && chars.length <= 40 ? name : 'take care of “' + name + '”'),
  };
  const seed = firingId + '/' + raw;
  let line;
  if (nagCount === 0 && cue) {
    if (cue === 'watching') line = pick([...WATCHING[key], ...PLAIN], seed, 0);
    else if (cue === 'neutral') line = pick(PLAIN, seed, 0);
    else line = '“{name}” 🐾 ' + pick(PHOTO_LINES[cue], seed, 0);
  } else if (nagCount === 0) {
    const openings = scene ? scene.map(comment => '“{name}” 🐾 ' + comment)
      : task ? [...voice.open, '{cat} 🐾 ' + task[2]] : voice.open;
    line = pick(openings, seed, 0);
  } else {
    const checks = [...CHECK_INS, ...voice.checks];
    if (scene) {
      // Revisit the joke once per six check-ins, with a different punchline.
      checks[0] = '“{name}” 🐾 ' + pick(scene, seed, 1);
    }
    const index = Math.floor((nagCount - 1) / 2);
    line = nagCount % 2 ? pick(checks, seed + '1', index) : pick(REQUESTS, seed + '0', index);
  }
  return line.replace(/\{(cat|action|name)\}/g, (_, key) => words[key]);
}
