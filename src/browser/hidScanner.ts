/**
 * USB/Bluetooth HID scanners in keyboard-wedge mode ("douchette"). The scanner
 * types the code then a suffix (Enter by default). Two strategies:
 *  - "field": a dedicated focused input receives the code (most reliable);
 *  - "global": keystrokes typed faster than a human (interKeyMs) anywhere in
 *    the page are buffered — ignored while the user types in another field.
 * Every scan is a distinct event with its own `seq`, even for an identical
 * code scanned twice (two scans = two units).
 */
import type { ScanEvent } from "../contracts/barcode.js";
import { classifyCode } from "../domain/scan.js";

export interface HidScannerOptions {
  mode?: "field" | "global";
  /** Key ending a scan (configure the scanner to send it). */
  suffix?: "Enter" | "Tab";
  /** Max delay between two scanner keystrokes in global mode. */
  interKeyMs?: number;
  minLength?: number;
  maxLength?: number;
  /** Character emitted by the scanner for GS1 FNC1/GS (often unmapped): replaced by \x1d. */
  groupSeparatorKey?: string;
  /** Optional: ignore an identical code within this window (default 0 = never). */
  duplicateWindowMs?: number;
  onScan: (e: ScanEvent) => void;
  onReject?: (reason: "TOO_SHORT" | "TOO_LONG" | "TOO_SLOW", partial: string) => void;
  now?: () => number;
}

interface KeyLike {
  key: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  target?: unknown;
  preventDefault(): void;
}
interface InputLike {
  value: string;
  addEventListener(t: "keydown", l: (e: KeyLike) => void): void;
  removeEventListener(t: "keydown", l: (e: KeyLike) => void): void;
}
interface TargetLike {
  addEventListener(t: "keydown", l: (e: KeyLike) => void, capture?: boolean): void;
  removeEventListener(t: "keydown", l: (e: KeyLike) => void, capture?: boolean): void;
}

let globalSeq = 0;
export const nextScanSeq = () => ++globalSeq;

function isEditable(t: unknown): boolean {
  const el = t as { tagName?: string; isContentEditable?: boolean; dataset?: Record<string, string> } | null;
  if (!el || typeof el !== "object") return false;
  if (el.dataset && el.dataset.scanTarget !== undefined) return false;
  return el.isContentEditable === true || el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT";
}

export class HidScanner {
  private buffer = "";
  private lastKeyAt = 0;
  private last: { code: string; at: number } | null = null;
  private detach: (() => void) | null = null;
  private readonly o: Required<Omit<HidScannerOptions, "onReject" | "groupSeparatorKey">> & Pick<HidScannerOptions, "onReject" | "groupSeparatorKey">;

  constructor(options: HidScannerOptions) {
    this.o = {
      mode: "field",
      suffix: "Enter",
      interKeyMs: 50,
      minLength: 3,
      maxLength: 512,
      duplicateWindowMs: 0,
      now: () => Date.now(),
      ...options,
    };
  }

  /** Field mode: bind to the dedicated scan input. */
  attachToField(input: InputLike): () => void {
    this.stop();
    const l = (e: KeyLike) => {
      if (e.key !== this.o.suffix) return;
      e.preventDefault(); // never submit the surrounding form
      const raw = input.value;
      input.value = "";
      this.emit(raw);
    };
    input.addEventListener("keydown", l);
    this.detach = () => input.removeEventListener("keydown", l);
    return () => this.stop();
  }

  /** Global mode: listen on document/window (capture phase). */
  attachGlobal(target: TargetLike): () => void {
    this.stop();
    const l = (e: KeyLike) => this.onKey(e);
    target.addEventListener("keydown", l, true);
    this.detach = () => target.removeEventListener("keydown", l, true);
    return () => this.stop();
  }

  /** Feeds one key (exposed for tests and custom integrations). */
  onKey(e: KeyLike): void {
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    if (isEditable(e.target)) return; // user is typing in a normal field
    const t = this.o.now();
    if (this.buffer && t - this.lastKeyAt > this.o.interKeyMs) {
      this.o.onReject?.("TOO_SLOW", this.buffer);
      this.buffer = "";
    }
    this.lastKeyAt = t;
    if (e.key === this.o.suffix) {
      if (this.buffer) {
        e.preventDefault();
        const raw = this.buffer;
        this.buffer = "";
        this.emit(raw);
      }
      return;
    }
    if (this.o.groupSeparatorKey && e.key === this.o.groupSeparatorKey) this.buffer += "\u001d";
    else if (e.key.length === 1) this.buffer += e.key;
    if (this.buffer.length > this.o.maxLength) {
      this.o.onReject?.("TOO_LONG", this.buffer.slice(0, 32));
      this.buffer = "";
    }
  }

  private emit(raw: string): void {
    const text = raw.replace(/[\r\n]+$/, "");
    if (text.trim().length < this.o.minLength) return void this.o.onReject?.("TOO_SHORT", text);
    if (text.length > this.o.maxLength) return void this.o.onReject?.("TOO_LONG", text.slice(0, 32));
    const at = this.o.now();
    if (this.o.duplicateWindowMs > 0 && this.last && this.last.code === text && at - this.last.at < this.o.duplicateWindowMs) return;
    this.last = { code: text, at };
    let symbology: ScanEvent["symbology"];
    try {
      symbology = classifyCode(text).symbology;
    } catch {
      symbology = undefined;
    }
    this.o.onScan({ raw: text, source: "hid_or_keyboard", at, seq: nextScanSeq(), ...(symbology ? { symbology } : {}) });
  }

  stop(): void {
    this.detach?.();
    this.detach = null;
    this.buffer = "";
  }
}
