/**
 * Input as a person gives it: how the mouse moves, when keys go down and up,
 * and how a wheel turns. Calculations only: each project sends the events in
 * its own way.
 *
 * Made in the human-input repo and copied from there, byte for byte, by its
 * sync.sh. Change it there, not in a copy.
 */

const uniform = (min: number, max: number) => min + Math.random() * (max - min);

/** A normally distributed number, never further than 2.5 deviations out. */
function normal(mean: number, deviation: number): number {
	for (;;) {
		const n = Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
		if (Math.abs(n) <= 2.5) return mean + n * deviation;
	}
}

// The mouse
//
// A fast first move that lands near the target, and one or two small
// corrections that start before it ends. The time grows with the distance
// (Fitts's law). The constants for the time are from
// https://sylvestre.dev/blog/human-mouse-movement, fitted there on recorded
// movements; the others were tuned towards its figures for them.

export interface PathPoint {
	x: number;
	y: number;
	/** When the mouse is here, in ms since the move began. */
	at: number;
}

/** One stroke of the hand: along and across the line to the target, in pixels. */
interface Stroke {
	along: number;
	across: number;
	start: number;
	ms: number;
}

/** The time between two reports of the mouse. */
const TICK_MS = 1000 / 60;
/** The target's assumed width: only its order of size matters for the time. */
const TARGET_PX = 40;

/** How far a stroke is at `u` of its time, both 0 to 1: minimum jerk, still at both ends. */
function progress(u: number): number {
	const t = Math.min(1, Math.max(0, u));
	return t * t * t * (10 - 15 * t + 6 * t * t);
}

/** The strokes that together cover `dist` pixels in `total` ms. */
function strokes(dist: number, total: number): Stroke[] {
	const first: Stroke = {
		along: dist * normal(0.94, 0.04),
		across: dist * normal(0, 0.04),
		start: 0,
		ms: total * uniform(0.45, 0.65)
	};
	const list = [first];
	let along = dist - first.along;
	let across = -first.across;
	let start = first.ms * uniform(0.75, 0.95);
	// A long way is more often corrected twice.
	if (Math.random() < Math.min(0.7, dist / 600)) {
		const share = uniform(0.55, 0.9);
		const second = { along: along * share, across: across * share, start, ms: (total - start) * uniform(0.5, 0.7) };
		list.push(second);
		along -= second.along;
		across -= second.across;
		start += second.ms * uniform(0.75, 0.95);
	}
	list.push({ along, across, start, ms: total - start });
	return list;
}

/**
 * A human-like mouse path from (fromX,fromY) to (toX,toY): where the mouse is
 * and when. In whole pixels, as a mouse reports them, except that the last
 * point is the target exactly as given.
 */
export function mousePath(fromX: number, fromY: number, toX: number, toY: number): PathPoint[] {
	const dx = toX - fromX;
	const dy = toY - fromY;
	const dist = Math.hypot(dx, dy);
	if (dist < 5) return [{ x: toX, y: toY, at: 0 }];

	const total = (309 + 112 * Math.log2(dist / TARGET_PX + 1)) * Math.exp(normal(0, 0.25));
	const parts = strokes(dist, total);
	const firstMs = parts[0]!.ms;
	const bow = dist * normal(0, 0.08);

	const points: PathPoint[] = [];
	let last = { x: Math.round(fromX), y: Math.round(fromY) };
	let before = 0;
	let drift = 0;
	for (let at = TICK_MS; at < total; at += TICK_MS + normal(0, 0.6)) {
		let along = 0;
		let across = 0;
		for (const part of parts) {
			const done = progress((at - part.start) / part.ms);
			along += part.along * done;
			across += part.across * done;
		}
		across += bow * Math.sin(Math.PI * progress(at / firstMs));
		// The hand's own unsteadiness: it wanders, more so at speed, and is gone at the target.
		drift = 0.8 * drift + normal(0, 0.02) * Math.abs(along - before);
		before = along;
		across += drift * (1 - progress(at / total));

		// No further out than the page's top and left edges.
		const x = Math.max(0, Math.round(fromX + (dx * along - dy * across) / dist));
		const y = Math.max(0, Math.round(fromY + (dy * along + dx * across) / dist));
		if (x === last.x && y === last.y) continue; // a mouse at rest reports nothing
		last = { x, y };
		points.push({ x, y, at });
	}
	if (last.x !== toX || last.y !== toY) points.push({ x: toX, y: toY, at: total });
	return points;
}

// The keys
//
// The next key often goes down before the last one is up, a capital or a
// symbol has Shift held around it, over several of them when they follow each
// other, and there is a little more time after a word.

export interface KeyStroke {
	/** `type` is for a character that has no key on a US keyboard: it is put in as it is. */
	do: 'down' | 'up' | 'type';
	/** The key's code, or for `type` the character. */
	key: string;
	/** In ms since the typing began. Strokes come in order. */
	at: number;
}

/**
 * The keys of a US keyboard beside the letters: what each gives without and
 * with Shift. By their codes, since patchright looks at Shift only for a key
 * it is given by its code: `h` stays an h with Shift down, `KeyH` does not.
 */
const KEYS: Record<string, string> = {
	Backquote: '`~', Digit1: '1!', Digit2: '2@', Digit3: '3#', Digit4: '4$', Digit5: '5%', Digit6: '6^',
	Digit7: '7&', Digit8: '8*', Digit9: '9(', Digit0: '0)', Minus: '-_', Equal: '=+', BracketLeft: '[{',
	BracketRight: ']}', Backslash: '\\|', Semicolon: ';:', Quote: '\'"', Comma: ',<', Period: '.>', Slash: '/?'
};
const ON = new Map<string, { key: string; shift: boolean }>([[' ', { key: 'Space', shift: false }]]);
for (const [key, [plain, shifted]] of Object.entries(KEYS)) {
	ON.set(plain!, { key, shift: false });
	ON.set(shifted!, { key, shift: true });
}
for (const ch of 'abcdefghijklmnopqrstuvwxyz') {
	const key = `Key${ch.toUpperCase()}`;
	ON.set(ch, { key, shift: false });
	ON.set(ch.toUpperCase(), { key, shift: true });
}

/** From one key down to the next, in ms: mostly near 105, now and then much longer. */
const gap = () => {
	return Math.min(350, Math.max(40, 105 * Math.exp(normal(0, 0.35))));
};

export function keyStrokes(text: string): KeyStroke[] {
	const strokes: KeyStroke[] = [];
	/** Each key that went down, and its stroke up, which can still be moved forward. */
	const ups = new Map<string, KeyStroke>();
	/** When the last key went down, and when everything so far is up. */
	let last = 0;
	let allUp = 0;
	/** Shift is down since the last capital. */
	let shift = false;

	const press = (key: string, at: number) => {
		// A key that is still down cannot go down again.
		const before = ups.get(key);
		if (before && before.at > at - 15) before.at = at - 15;
		const up: KeyStroke = { do: 'up', key, at: at + uniform(60, 130) };
		strokes.push({ do: 'down', key, at }, up);
		ups.set(key, up);
		last = at;
		allUp = Math.max(allUp, up.at);
	};
	const letGoOfShift = (at: number) => {
		strokes.push({ do: 'up', key: 'ShiftLeft', at });
		shift = false;
		allUp = Math.max(allUp, at);
	};

	let next = 0;
	for (const ch of text) {
		const on = ON.get(ch);
		if (!on) {
			// Enter can send a form, and a character without a key comes from elsewhere: nothing else is down then.
			if (shift) letGoOfShift(last + uniform(20, 60));
			const at = Math.max(next, allUp + uniform(20, 60));
			if (ch === '\n' || ch === '\r') press('Enter', at);
			else {
				strokes.push({ do: 'type', key: ch, at });
				last = allUp = at;
			}
			next = Math.max(last + gap(), allUp + uniform(20, 60));
			continue;
		}
		let at = next;
		if (on.shift && !shift) {
			const lead = uniform(40, 110);
			at = Math.max(at, last + lead + 15);
			strokes.push({ do: 'down', key: 'ShiftLeft', at: at - lead });
			shift = true;
		} else if (!on.shift && shift) {
			at = Math.max(at, last + 50);
			letGoOfShift(at - uniform(10, 40));
		}
		press(on.key, at);
		next = at + gap();
		if (ch === ' ' && Math.random() < 0.3) next += uniform(100, 350);
	}
	if (shift) letGoOfShift(last + uniform(20, 60));
	// Sorting keeps the order of strokes at the same moment.
	return strokes.sort((a, b) => a.at - b.at);
}

// The wheel
//
// A wheel turns in notches, and Chrome scrolls the same distance for each.
// Whatever distance it is given over CDP, it tells the page that the wheel
// turned one notch, so any other distance is a wheel that does not exist.

export interface WheelStep {
	/** In pixels, positive is down. */
	deltaY: number;
	/** The pause after it. */
	delayMs: number;
}

/**
 * What one notch scrolls in Chrome on `platform` (as in process.platform), in
 * pixels. Linux is measured, with real wheel events in Chrome 159. Windows
 * and macOS are from https://github.com/jonclegg/stealthbox, not measured.
 */
export function notchPx(platform: string): number {
	return platform === 'win32' ? 100 : platform === 'darwin' ? 40 : 120;
}

/** About `dy` pixels in whole notches, at least one: a few in a flick, then a moment to put the finger back. */
export function wheelNotches(dy: number, notch: number): WheelStep[] {
	if (!dy) return [];
	const steps: WheelStep[] = [];
	let left = Math.max(1, Math.round(Math.abs(dy) / notch));
	while (left > 0) {
		const flick = Math.min(left, 2 + Math.floor(Math.random() * 5));
		left -= flick;
		for (let i = 1; i <= flick; i++) {
			const pause = i === flick && left > 0 ? uniform(100, 280) : 0;
			steps.push({ deltaY: dy > 0 ? notch : -notch, delayMs: Math.round(uniform(15, 70) + pause) });
		}
	}
	return steps;
}

/**
 * Steps of any size as whole notches. The pause after a step stays the one it
 * came with, so steps that are one notch already pass as they are.
 */
export function inNotches(steps: WheelStep[], notch: number): WheelStep[] {
	return steps.flatMap(({ deltaY, delayMs }) => {
		const notches = wheelNotches(deltaY, notch);
		const last = notches[notches.length - 1];
		if (last) last.delayMs = delayMs;
		return notches;
	});
}
