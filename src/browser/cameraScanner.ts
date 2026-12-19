/**
 * Camera scanning. Uses the native BarcodeDetector when present, otherwise a
 * lazily-imported ZXing decoder (optional peer dependency). Frames are decoded
 * on-device: nothing is uploaded or stored. Requires a secure context (HTTPS
 * or localhost) and user permission. The same code staying in view does not
 * fire repeatedly: it re-arms once no code has been seen for `rearmMs`, or via
 * `rearm()` (e.g. to count a second identical unit without moving it away).
 */
import type { ScanEvent } from "../contracts/barcode.js";
import type { Symbology } from "../domain/scan.js";
import { nextScanSeq } from "./hidScanner.js";

export type CameraErrorCode = "INSECURE_CONTEXT" | "NO_CAMERA_API" | "PERMISSION_DENIED" | "NO_CAMERA" | "NO_DECODER" | "CAMERA_ERROR";
export class CameraScanError extends Error {
  constructor(readonly code: CameraErrorCode, message: string) {
    super(message);
    this.name = "CameraScanError";
  }
}

export interface CameraScannerOptions {
  video: HTMLVideoElement;
  onScan: (e: ScanEvent) => void;
  onError?: (e: CameraScanError) => void;
  formats?: Array<"ean_13" | "ean_8" | "upc_a" | "upc_e" | "code_128" | "code_39" | "qr_code" | "data_matrix" | "itf">;
  facingMode?: "environment" | "user";
  deviceId?: string;
  decoder?: "auto" | "native" | "zxing";
  intervalMs?: number;
  rearmMs?: number;
}

const NATIVE_TO_SYMBOLOGY: Record<string, Symbology> = {
  ean_13: "EAN_13",
  ean_8: "EAN_8",
  upc_a: "UPC_A",
  upc_e: "UPC_E",
  code_128: "CODE_128",
  code_39: "CODE_39",
  qr_code: "QR_CODE",
  data_matrix: "DATA_MATRIX",
  itf: "ITF_14",
};

type Detect = (video: HTMLVideoElement) => Promise<Array<{ rawValue: string; format?: string }>>;

interface NativeDetectorCtor {
  new (o: { formats: string[] }): { detect(src: unknown): Promise<Array<{ rawValue: string; format: string }>> };
  getSupportedFormats?(): Promise<string[]>;
}

export function cameraSupport(): { secureContext: boolean; mediaDevices: boolean; nativeDetector: boolean } {
  const g = globalThis as unknown as { isSecureContext?: boolean; navigator?: { mediaDevices?: unknown }; BarcodeDetector?: unknown };
  return { secureContext: g.isSecureContext === true, mediaDevices: !!g.navigator?.mediaDevices, nativeDetector: typeof g.BarcodeDetector === "function" };
}

export class CameraScanner {
  private stream: MediaStream | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private lastCode: string | null = null;
  private lastSeenAt = 0;
  private readonly o: CameraScannerOptions & { intervalMs: number; rearmMs: number };

  constructor(options: CameraScannerOptions) {
    this.o = { intervalMs: 150, rearmMs: 1500, ...options };
  }

  get active(): boolean {
    return this.running;
  }

  async start(): Promise<void> {
    if (this.running) return;
    const sup = cameraSupport();
    if (!sup.secureContext) throw this.fail("INSECURE_CONTEXT", "La caméra nécessite HTTPS (ou localhost).");
    if (!sup.mediaDevices) throw this.fail("NO_CAMERA_API", "API caméra indisponible sur ce navigateur.");
    const detect = await this.decoder();
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: this.o.deviceId ? { deviceId: { exact: this.o.deviceId } } : { facingMode: { ideal: this.o.facingMode ?? "environment" } },
      });
    } catch (e) {
      const name = (e as { name?: string }).name;
      if (name === "NotAllowedError" || name === "SecurityError") throw this.fail("PERMISSION_DENIED", "Accès caméra refusé.");
      if (name === "NotFoundError" || name === "OverconstrainedError") throw this.fail("NO_CAMERA", "Aucune caméra disponible.");
      throw this.fail("CAMERA_ERROR", String((e as Error).message ?? e));
    }
    const v = this.o.video;
    v.srcObject = this.stream;
    v.setAttribute("playsinline", "true");
    v.muted = true;
    await v.play().catch(() => undefined);
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      try {
        if (v.readyState >= 2) {
          const found = await detect(v);
          const now = Date.now();
          const hit = found[0];
          if (hit) {
            // A code held in view fires once; it fires again only after re-arming.
            if (hit.rawValue !== this.lastCode) {
              const sym = hit.format ? NATIVE_TO_SYMBOLOGY[hit.format] : undefined;
              this.o.onScan({ raw: hit.rawValue, source: "camera", at: now, seq: nextScanSeq(), ...(sym ? { symbology: sym } : {}) });
            }
            this.lastCode = hit.rawValue;
            this.lastSeenAt = now;
          } else if (this.lastCode !== null && now - this.lastSeenAt >= this.o.rearmMs) {
            this.lastCode = null; // the code left the field of view long enough: re-armed
          }
        }
      } catch {
        /* a frame failing to decode is normal */
      }
      if (this.running) this.timer = setTimeout(loop, this.o.intervalMs);
    };
    void loop();
  }

  /** Accept the same code again immediately. */
  rearm(): void {
    this.lastCode = null;
  }

  /** Stops decoding and releases the camera (all tracks). */
  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    if (this.o.video) this.o.video.srcObject = null;
  }

  private fail(code: CameraErrorCode, msg: string): CameraScanError {
    const e = new CameraScanError(code, msg);
    this.o.onError?.(e);
    return e;
  }

  private async decoder(): Promise<Detect> {
    const pref = this.o.decoder ?? "auto";
    const formats = this.o.formats ?? ["ean_13", "ean_8", "upc_a", "upc_e", "code_128"];
    const Native = (globalThis as unknown as { BarcodeDetector?: NativeDetectorCtor }).BarcodeDetector;
    if (pref !== "zxing" && Native) {
      const supported = Native.getSupportedFormats ? await Native.getSupportedFormats() : formats;
      const use = formats.filter((f) => supported.includes(f));
      if (use.length) {
        const det = new Native({ formats: use });
        return (v) => det.detect(v);
      }
    }
    if (pref === "native") throw this.fail("NO_DECODER", "BarcodeDetector indisponible.");
    try {
      const zx = await import("@zxing/library");
      const map: Record<string, unknown> = {
        ean_13: zx.BarcodeFormat.EAN_13,
        ean_8: zx.BarcodeFormat.EAN_8,
        upc_a: zx.BarcodeFormat.UPC_A,
        upc_e: zx.BarcodeFormat.UPC_E,
        code_128: zx.BarcodeFormat.CODE_128,
        code_39: zx.BarcodeFormat.CODE_39,
        qr_code: zx.BarcodeFormat.QR_CODE,
        data_matrix: zx.BarcodeFormat.DATA_MATRIX,
        itf: zx.BarcodeFormat.ITF,
      };
      const reverse = new Map(Object.entries(map).map(([k, v]) => [v, k]));
      const hints = new Map();
      hints.set(zx.DecodeHintType.POSSIBLE_FORMATS, formats.map((f) => map[f]));
      hints.set(zx.DecodeHintType.TRY_HARDER, true);
      const reader = new zx.MultiFormatReader();
      reader.setHints(hints);
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) throw new Error("no 2d context");
      return async (v) => {
        canvas.width = v.videoWidth;
        canvas.height = v.videoHeight;
        if (!canvas.width) return [];
        ctx.drawImage(v, 0, 0);
        try {
          const lum = new zx.HTMLCanvasElementLuminanceSource(canvas);
          const r = reader.decode(new zx.BinaryBitmap(new zx.HybridBinarizer(lum)));
          return [{ rawValue: r.getText(), format: reverse.get(r.getBarcodeFormat()) as string }];
        } catch {
          return [];
        }
      };
    } catch {
      throw this.fail("NO_DECODER", "Aucun décodeur: navigateur sans BarcodeDetector et @zxing/library non installé.");
    }
  }
}
