/**
 * Decodes an encoded symbol by rasterizing its modules into a luminance bitmap
 * and running ZXing (an independent decoder). This is a software round-trip,
 * NOT a substitute for printing on a label printer and scanning with hardware.
 */
import {
  BarcodeFormat,
  BinaryBitmap,
  DecodeHintType,
  HybridBinarizer,
  MultiFormatReader,
  RGBLuminanceSource,
} from "@zxing/library";
import type { EncodedSymbol } from "../../src/domain/symbology.js";

export function decodeModules(symbol: EncodedSymbol, px = 3, height = 60): { text: string; format: string } {
  const modules = "0".repeat(symbol.quietZone.left + 4) + symbol.modules + "0".repeat(symbol.quietZone.right + 4);
  const width = modules.length * px;
  const lum = new Uint8ClampedArray(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) lum[y * width + x] = modules[Math.floor(x / px)] === "1" ? 0 : 255;
  }
  const source = new RGBLuminanceSource(lum, width, height);
  const bitmap = new BinaryBitmap(new HybridBinarizer(source));
  const reader = new MultiFormatReader();
  const hints = new Map();
  hints.set(DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.CODE_128, BarcodeFormat.EAN_13, BarcodeFormat.EAN_8, BarcodeFormat.UPC_A]);
  hints.set(DecodeHintType.TRY_HARDER, true);
  reader.setHints(hints);
  const result = reader.decode(bitmap);
  return { text: result.getText(), format: BarcodeFormat[result.getBarcodeFormat()] ?? String(result.getBarcodeFormat()) };
}
