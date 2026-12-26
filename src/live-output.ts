import { closeSync, fstatSync, readSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";

export type LiveChunk = {
	text: string;
	startsWithContinuation: boolean;
	endsWithPartialLine: boolean;
	suppressed?: boolean;
};

type SanitizerState = "text" | "escape" | "intermediate" | "csi" | "osc" | "string";

// DCS, SOS, PM and APC end only at ST. Unlike OSC, they don't end at BEL.
const ST_ONLY_STRINGS = new Set([0x90, 0x98, 0x9e, 0x9f]);

const BATCH_MS = 2_000;
const LIVE_BATCH_BYTES = 50 * 1024;
const NEWLINE_LIMIT = 500;
const NEWLINE_WINDOW_MS = 10_000;

export class LiveOutput {
	private readonly decoder = new StringDecoder("utf8");
	private readonly emit: (chunk: LiveChunk) => void;
	private sanitizerState: SanitizerState = "text";
	private stringEscape = false;
	private pending = "";
	private pendingStartsWithContinuation = false;
	private streamEndsWithPartialLine = false;
	private newlineTimes: number[] = [];
	private rawBatchBytes = 0;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private closed = false;

	constructor(emit: (chunk: LiveChunk) => void) {
		this.emit = emit;
	}

	// Own the reader until the caller drains the last bytes. Suppression
	// stops polling without interrupting the child's separate log writer.
	static follow(file: number, emit: (chunk: LiveChunk) => void): () => LiveChunk | undefined {
		const output = new LiveOutput(emit);
		let offset = 0;
		const read = () => {
			if (output.closed) return;
			const end = fstatSync(file).size;
			if (end < offset) offset = 0;
			if (end === offset) return;
			// A single excess byte is enough to detect a flood.
			const buffer = Buffer.alloc(Math.min(end - offset, LIVE_BATCH_BYTES - output.rawBatchBytes + 1));
			const length = readSync(file, buffer, 0, buffer.length, offset);
			offset += length;
			output.append(buffer.subarray(0, length));
			if (output.closed) clearInterval(poll);
		};
		const poll = setInterval(read, 100);
		return () => {
			clearInterval(poll);
			try { read(); return output.finish(); }
			finally { closeSync(file); }
		};
	}

	append(chunk: Buffer): void {
		if (this.closed || chunk.length === 0) return;
		if (this.rawBatchBytes + chunk.length > LIVE_BATCH_BYTES) return this.suppress();

		this.rawBatchBytes += chunk.length;
		if (this.timer === undefined) this.timer = setTimeout(() => this.flush(), BATCH_MS);
		const visible = this.sanitize(this.decoder.write(chunk));
		if (visible) this.accept(visible);
	}

	finish(): LiveChunk | undefined {
		if (this.closed) return undefined;
		const visible = this.sanitize(this.decoder.end());
		if (visible) this.accept(visible);
		if (this.closed) return undefined;
		this.close();
		return {
			text: this.pending,
			startsWithContinuation: this.pending ? this.pendingStartsWithContinuation : this.streamEndsWithPartialLine,
			endsWithPartialLine: this.streamEndsWithPartialLine,
		};
	}

	private close(): void {
		clearTimeout(this.timer);
		this.closed = true;
	}

	private flush(): void {
		this.timer = undefined;
		this.rawBatchBytes = 0;
		if (this.closed || !this.pending) return;

		const chunk: LiveChunk = {
			text: this.pending,
			startsWithContinuation: this.pendingStartsWithContinuation,
			endsWithPartialLine: this.streamEndsWithPartialLine,
		};
		this.pending = "";
		this.pendingStartsWithContinuation = false;
		this.emit(chunk);
	}

	private accept(text: string): void {
		if (Buffer.byteLength(this.pending, "utf8") + Buffer.byteLength(text, "utf8") > LIVE_BATCH_BYTES) return this.suppress();
		const now = Date.now();
		this.newlineTimes = this.newlineTimes.filter((time) => now - time < NEWLINE_WINDOW_MS);
		let newlines = 0;
		for (const character of text) {
			if (character !== "\n") continue;
			if (this.newlineTimes.length + newlines >= NEWLINE_LIMIT) return this.suppress();
			newlines++;
		}

		const startsWithContinuation = this.streamEndsWithPartialLine;
		if (newlines) this.newlineTimes.push(...Array.from({ length: newlines }, () => now));
		this.streamEndsWithPartialLine = !text.endsWith("\n");
		if (!this.pending) this.pendingStartsWithContinuation = startsWithContinuation;
		this.pending += text;
	}

	private suppress(): void {
		this.close();
		this.emit({ text: "output limit exceeded", startsWithContinuation: false, endsWithPartialLine: false, suppressed: true });
	}

	private sanitize(text: string): string {
		let visible = "";
		for (const character of text) {
			const code = character.codePointAt(0)!;
			if (this.sanitizerState === "osc" || this.sanitizerState === "string") {
				const st = code === 0x9c || (this.stringEscape && code === 0x5c);
				if (st || (this.sanitizerState === "osc" && code === 0x07)) this.sanitizerState = "text";
				this.stringEscape = code === 0x1b;
				continue;
			}

			// ESC @ through ESC _ encode C1 controls only without intervening bytes.
			const c1 = this.sanitizerState === "escape" && code >= 0x40 && code <= 0x5f ? code + 0x40 : code;
			if (code === 0x1b) this.sanitizerState = "escape";
			else if (c1 === 0x9b) this.sanitizerState = "csi";
			else if (c1 === 0x9d) this.sanitizerState = "osc";
			else if (ST_ONLY_STRINGS.has(c1)) this.sanitizerState = "string";
			else if (this.sanitizerState === "escape" || this.sanitizerState === "intermediate") {
				this.sanitizerState = code >= 0x20 && code <= 0x2f ? "intermediate" : "text";
			} else if (this.sanitizerState === "csi") {
				if (code >= 0x40 && code <= 0x7e) this.sanitizerState = "text";
			} else if (code === 0x09 || code === 0x0a || (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f))) visible += character;
		}
		return visible;
	}
}
