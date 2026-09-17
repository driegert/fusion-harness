/**
 * memo-component.ts — width-keyed render memo for the harness's layout primitives.
 *
 * Lives apart from tui.ts so it can be unit-tested without pi's packages (the tests
 * never import tui.ts for that reason).
 */

/**
 * Width-keyed render memo shared by every layout primitive below.
 *
 * pi-tui calls render() on EVERY transcript child on EVERY frame — and a frame is every
 * keystroke. pi's own Markdown component caches by width, but a grid that rebuilds its
 * columns (re-parsing 3 × 30 KB of markdown) on each call costs ~100 ms per panel per
 * keypress; a few of those in one session is the "typing lags" symptom. Transcript panels
 * are immutable and live widgets are rebuilt every tick, so a per-instance memo is safe.
 */
export abstract class MemoComponent {
	private memo?: { width: number; lines: string[] };
	render(width: number): string[] {
		if (this.memo?.width === width) return this.memo.lines;
		const lines = this.layout(width);
		this.memo = { width, lines };
		return lines;
	}
	protected abstract layout(width: number): string[];
	invalidate() {
		this.memo = undefined;
	}
}

