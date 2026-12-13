// Visually reviewed against assets/stickers. Telegram's stable ID survives
// pack reordering. A household correction to the cat always takes priority.
const portraits = new Map([
  ['AgADvSAAAkYOwFc', 'mocha', 'worried', 'peeking', 'shy'],
  ['AgADlh0AAqbNwVc', 'latte', 'tongue-out', 'licking', 'cheeky'],
  ['AgADpCAAAq7hwVc', 'mocha', 'side-eye', 'watching', 'skeptical'],
  ['AgADSiEAArAQwFc', 'mocha', 'smiling', 'resting', 'content'],
  ['AgADQB4AAqSUwVc', 'both', 'wide-eyed', 'sitting', 'curious'],
  ['AgADLCAAAp1WwVc', 'latte', 'wide-eyed', 'watching', 'alert'],
  ['AgADuiEAAtn6wVc', 'mocha', 'wide-eyed', 'peeking', 'shy'],
  ['AgAD7ycAAgzawFc', 'both', 'eyes-up', 'tracking', 'eager'],
  ['AgADhyAAAiOcwVc', 'mocha', 'wide-eyed', 'staring', 'nervous'],
  ['AgADwiEAAnunwVc', 'mocha', 'ears-back', 'crouching', 'wary'],
  ['AgADzhsAAuiQwVc', 'latte', 'paw-up', 'grooming', 'playful'],
  ['AgADVB0AAlWAeVY', 'both', 'ears-back', 'huddling', 'shy'],
  ['AgADzDUAAvYNwVc', 'mocha', 'eyes-up', 'watching', 'curious'],
  ['AgADIB4AA1nBVw', 'latte', 'eyes-closed', 'sleeping', 'sleepy'],
  ['AgADsiUAAtl6YVc', 'both', 'wide-eyed', 'peeking', 'curious'],
  ['AgADIiYAAtVAwFc', 'latte', 'wide-eyed', 'watching', 'surprised'],
  ['AgADvx8AAvr5wFc', 'latte', 'bright-eyed', 'rolling', 'playful'],
  ['AgADJB4AAktJuVc', 'mocha', 'nose-close', 'sniffing', 'curious'],
  ['AgADsh8AAgl2wVc', 'mocha', 'mouth-open', 'calling', 'alarmed'],
  ['AgAD3yEAAvAJwVc', 'latte', 'eyes-open', 'rolling', 'playful'],
  ['AgADZyAAAuKtwVc', 'latte', 'eyes-closed', 'resting', 'sleepy'],
  ['AgADMRwAAlv4wFc', 'both', 'eyes-up', 'tracking', 'eager'],
  ['AgADSSAAAnFFwFc', 'latte', 'wide-eyed', 'peeking', 'alert'],
  ['AgADCyIAAr97wVc', 'latte', 'chin-up', 'watching', 'confident'],
  ['AgADWSQAAjNiwFc', 'mocha', 'ears-back', 'watching', 'skeptical'],
  ['AgADxB8AAhaJwFc', 'latte', 'heart-eyes', 'resting', 'affectionate'],
  ['AgADRSIAAqGDuFc', 'latte', 'mouth-open', 'yawning', 'sleepy'],
  ['AgADxR8AAt0PwVc', 'latte', 'cape', 'posing', 'bold'],
  ['AgADoiAAAmYnwFc', 'latte', 'mouth-open', 'calling', 'excited'],
  ['AgAD1xwAAhGwwFc', 'latte', 'tongue-out', 'licking', 'hungry'],
  ['AgADJiMAAou9wFc', 'both', 'eyes-closed', 'nuzzling', 'affectionate'],
  ['AgAD5iQAAl8GwFc', 'latte', 'bright-eyed', 'sitting', 'alert'],
  ['AgAD0h8AAnFXwVc', 'mocha', 'wide-eyed', 'watching', 'curious'],
  ['AgADESwAAknawVc', 'latte', 'tears', 'sitting', 'sad'],
  ['AgADpCAAAo1VwVc', 'latte', 'paws-up', 'standing', 'playful'],
  ['AgADQh8AArR8wFc', 'latte', 'tears', 'watching', 'sad'],
  ['AgADFyIAAvrsgFQ', 'mocha', 'half-closed', 'sitting', 'calm'],
].map(([uid, cat, expression, activity, mood]) => [uid, { cat, expression, activity, mood }]));

export function portrait(uid, cat) {
  const photo = portraits.get(uid);
  return photo && { ...photo, cat: cat || photo.cat };
}

// Only pair a visual joke with a pose we actually have in the pack.
function cueFor({ cat, activity, mood, expression }, scene) {
  if (scene === 'feed') {
    if (cat === 'latte' && activity === 'licking') return 'lick';
    if (cat === 'mocha' && activity === 'sniffing') return 'sniff';
    if (cat === 'both' && mood === 'curious') return 'dinner';
  }
  if (scene === 'teeth' || scene === 'nails') {
    if (cat === 'mocha' && activity === 'calling') return 'protest';
    if (cat === 'mocha' && ['shy', 'nervous', 'wary'].includes(mood)) return 'wary';
    if (cat === 'both' && activity === 'huddling') return 'cover';
  }
  if (scene === 'play') {
    if (cat === 'both' && activity === 'tracking') return 'chase';
    if (cat === 'latte' && ['standing', 'rolling'].includes(activity)) return 'pounce';
    if (cat === 'mocha' && expression === 'eyes-up') return 'watch';
  }
  return null;
}

export function pickNagSticker(stickers, cats, scene, seed) {
  const matches = [], everyday = [], tagged = [];
  for (const sticker of stickers) {
    const photo = portrait(sticker.uid, cats.get(sticker.uid));
    const cat = photo?.cat || cats.get(sticker.uid);
    if (!cat) continue;
    const candidate = { ...sticker, cat };
    tagged.push(candidate);
    if (!photo) continue;
    const cue = cueFor(photo, scene);
    if (cue) matches.push({ ...candidate, cue });
    if (['curious', 'alert', 'confident', 'skeptical', 'calm'].includes(photo.mood)) {
      everyday.push({ ...candidate, cue: 'watching' });
    }
  }
  const pool = matches.length ? matches : everyday.length ? everyday : tagged;
  if (!pool.length) return null;
  // Mix the firing ID so regularly spaced chores don't keep getting the
  // same sticker. Replaying a firing is deterministic.
  let h = Math.imul(seed ^ (seed >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  const pick = pool[((h ^ (h >>> 16)) >>> 0) % pool.length];
  return { ...pick, cue: pick.cue || 'neutral' };
}
